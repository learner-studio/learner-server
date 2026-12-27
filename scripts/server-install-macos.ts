/**
 * Install a Learner server on this Mac, for the user who runs it, from the release beside this program: the macOS half
 * of scripts/server-install.ts, with the same commands and flags (scripts/install.ts picks one by platform).
 *
 * What it owns: ~/Library/Application Support/Learner (settings and keys with mode 600, releases/<version>, the
 * `current` link, uploads, runtime state), ~/Library/Logs/Learner, the launchd agents app.learner.server.{api,worker},
 * and, unless a database URL is given, the Postgres role and database `learner`. No sudo anywhere.
 * launchd, not the Learner app, runs the server: quitting the app does not stop it.
 * Until a new version or new settings are healthy, any failure or signal puts the old ones back (applyServer).
 */
import { randomBytes } from 'node:crypto'
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { homedir, userInfo } from 'node:os'
import { dirname, join } from 'node:path'
import { createLearnerClient, RpcError, type RpcName } from '@learner/contract'
import { Client } from 'pg'
import { envFile, ETC as HOME, mergeEnv, parseEnv, portFree, SETTINGS, text, writeSecret } from './components/host.js'
import { components } from './components/index.js'
import { habitsSettings, habitsSteps } from './habits.js'
import { versionIn } from './release.js'
import { connects, healthy, migrations, type ServerFlags, settings } from './server-install.js'
import { type Mode, read, runSteps, sh, type Step, withUndo } from './steps.js'

export { approve, mintApiKey } from './server-install.js'

const DB_ENV = join(HOME, 'db.env'), KEY_FILE = join(HOME, 'agent-key.env'), SERVICE = join(HOME, 'learner-service')
const RELEASES = join(HOME, 'releases'), CURRENT = join(HOME, 'current'), LOGS = join(homedir(), 'Library/Logs/Learner')
const ROLES = ['api', 'worker'] as const
type Role = (typeof ROLES)[number]
const label = (role: Role) => `app.learner.server.${role}`
const agentPath = (role: Role) => join(homedir(), 'Library/LaunchAgents', `${label(role)}.plist`)
const MARK = 'Written by the Learner installer (scripts/server-install-macos.ts); run it again instead of editing this file.'

/** What launchd starts. launchd has no EnvironmentFile and an agent's plist is no place for a secret, so this reads the env files, each value as it stands (nothing in it is expanded). */
export const SERVICE_SCRIPT = `#!/bin/sh
# ${MARK}
cd "$(dirname "$0")" || exit 1
for file in db.env learner.env langfuse.env typesafe.env growthbook-read.env; do
  [ -f "$file" ] || continue
  while IFS= read -r line || [ -n "$line" ]; do
    key=\${line%%=*}; value=\${line#*=}
    case $line in [A-Z]*=*) ;; *) continue ;; esac
    case $key in *[!A-Z0-9_]*) continue ;; esac
    case $value in \\"*\\") value=\${value#?}; value=\${value%?} ;; \\'*\\') value=\${value#?}; value=\${value%?} ;; esac
    export "$key=$value"
  done < "$file"
done
log="$HOME/Library/Logs/Learner/$1.log"
[ "$(stat -f %z "$log" 2>/dev/null || echo 0)" -gt 52428800 ] && mv -f "$log" "$log.1"
exec ./current/learner >> "$log" 2>&1
`

const xml = (value: string) => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
/** The launchd agent of one role. Both run the one release binary; LEARNER_RUNTIME_ROLE picks the work. */
export function agentFile(role: Role, o: { port: string; version: string }): string {
  const api = role === 'api', home = homedir()
  const env: Record<string, string> = {
    PATH: [`${home}/.local/bin`, `${home}/.bun/bin`, '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin'].join(':'),
    LEARNER_RUNTIME_ROLE: api ? 'api' : 'learning-worker', HOST: '127.0.0.1', PORT: api ? o.port : '0',
    NODE_ENV: 'production', LEARNER_ENV: 'local', LEARNER_REVISION: o.version, LEARNER_BOSS_POOL_MAX: api ? '3' : '4',
    // What the server keeps in /run/learner and /var/lib/learner on Linux.
    LEARNER_RUNTIME_DIRECTORY: join(HOME, 'runtime'), LEARNING_PAUSE_FILE: join(HOME, 'learning-admission-paused'),
    LEARNER_TRANSCRIPT_UPLOAD_ROOT: join(HOME, 'transcript-uploads'), LEARNER_LLM_ATTEMPT_DIR: join(HOME, 'llm-attempts'),
    LEARNER_LANGFUSE_ENV_FILE: join(HOME, 'langfuse.env'),
    ...(api ? { LEARNER_WEB_DIST: join(CURRENT, 'web') } : {}),
  }
  // launchd ends the job's process group only; a model call runs in a session of its own (durable-cli-call.ts), so it
  // outlives a worker restart here without anything like systemd-run.
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<!-- ${MARK} -->
<plist version="1.0">
<dict>
  <key>Label</key><string>${label(role)}</string>
  <key>ProgramArguments</key><array><string>${xml(SERVICE)}</string><string>${role}</string></array>
  <key>EnvironmentVariables</key>
  <dict>
${Object.entries(env).map(([key, value]) => `    <key>${key}</key><string>${xml(value)}</string>`).join('\n')}
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
  <key>ThrottleInterval</key><integer>5</integer>
  <key>ExitTimeOut</key><integer>60</integer>
  <key>StandardErrorPath</key><string>${xml(join(LOGS, 'launchd.log'))}</string>
</dict>
</plist>
`
}

// ---------------------------------------------------------------- launchd
const DOMAIN = `gui/${process.getuid?.()}`
/** The job as launchd has it; undefined when it is not loaded. */
function job(role: Role) {
  const r = read(['launchctl', 'print', `${DOMAIN}/${label(role)}`])
  if (r.code !== 0) return undefined
  const field = (name: string) => r.out.match(new RegExp(`^\\t${name} = (.+)$`, 'm'))?.[1]
  return { pid: Number(field('pid')) || undefined, runs: Number(field('runs') ?? 0), lastExit: field('last exit code') }
}
/** When the process started, in seconds; NaN when it is gone. */
const startedAt = (pid: number | undefined) => (pid ? Date.parse(read(['ps', '-o', 'lstart=', '-p', String(pid)], { env: { LC_ALL: 'C' } }).out) / 1000 : NaN)
async function unload(role: Role) {
  read(['launchctl', 'bootout', `${DOMAIN}/${label(role)}`])
  // bootout returns before the process has ended (ExitTimeOut, then SIGKILL).
  for (const deadline = Date.now() + 75_000; job(role); await Bun.sleep(250)) if (Date.now() > deadline) throw new Error(`${label(role)} does not stop`)
}
async function load(role: Role) {
  await unload(role)
  read(['launchctl', 'enable', `${DOMAIN}/${label(role)}`])
  // Just after a bootout launchd can still refuse the same label.
  for (const deadline = Date.now() + 15_000; ; await Bun.sleep(500)) {
    const r = read(['launchctl', 'bootstrap', DOMAIN, agentPath(role)])
    if (r.code === 0) return
    if (Date.now() > deadline) throw new Error(`launchd does not take ${label(role)}: ${r.err}`)
  }
}
async function until(role: Role, probe: () => boolean | Promise<boolean>, signal?: AbortSignal, timeoutMs = 180_000) {
  const log = join(LOGS, `${role}.log`)
  for (const deadline = Date.now() + timeoutMs; !(await probe()); await Bun.sleep(500)) {
    signal?.throwIfAborted()
    const now = job(role)
    if (!now || now.runs > 4) throw new Error(`the ${role} does not start (last exit code ${now?.lastExit ?? 'unknown'}): see ${log}`)
    if (Date.now() > deadline) throw new Error(`the ${role} is not healthy after ${timeoutMs / 1000} s: see ${log}`)
  }
}
const beat = () => { try { return Date.parse(JSON.parse(readFileSync(join(HOME, 'runtime/learning-worker.json'), 'utf8')).observedAt) } catch { return 0 } }
/** Start the agents as they are on disk, the API first, and return once both are healthy. */
async function startAgents(port: string, signal?: AbortSignal) {
  await load('api')
  await until('api', () => healthy(port), signal)
  const since = Date.now()
  await load('worker')
  await until('worker', () => beat() > since, signal)
}

// ---------------------------------------------------------------- Postgres
/** Homebrew's program; an app started from the Finder does not have it on its PATH. */
const brew = () => ['/opt/homebrew/bin/brew', '/usr/local/bin/brew'].find((path) => existsSync(path))
const NO_POSTGRES = 'Learner needs Postgres 17, and there is none on this Mac. It can install one with Homebrew, but Homebrew is not here either. Install Homebrew (https://brew.sh; it asks for your password) or Postgres.app with Postgres 17 (https://postgresapp.com), then try again. Or name a database elsewhere with --database-url-file'
/** The Postgres on this Mac's port 5432, as this user: Homebrew and Postgres.app both make them its superuser. */
async function asAdmin<T>(work: (client: Client) => Promise<T>): Promise<T> {
  const client = new Client({ host: '127.0.0.1', port: 5432, user: userInfo().username, database: 'postgres', connectionTimeoutMillis: 5000 })
  try { await client.connect(); return await work(client) } finally { await client.end().catch(() => {}) }
}
const exists = async (client: Client, sql: string) => (await client.query(sql)).rowCount! > 0
const HAS_ROLE = "SELECT 1 FROM pg_roles WHERE rolname = 'learner'", HAS_DATABASE = "SELECT 1 FROM pg_database WHERE datname = 'learner'"

async function postgresProblem(): Promise<string | undefined> {
  if (await portFree(5432)) return brew() ? undefined : NO_POSTGRES
  try {
    return await asAdmin(async (client) => {
      const version = Number((await client.query('SHOW server_version_num')).rows[0].server_version_num)
      if (version < 170000) return `the Postgres on port 5432 is version ${Math.floor(version / 10000)}, and Learner needs 17: stop it (Homebrew: brew services stop postgresql@${Math.floor(version / 10000)}), or name another database with --database-url-file`
      if (await exists(client, HAS_ROLE)) return `Postgres already has a role \`learner\`, but ${DB_ENV} does not exist: name that database with --database-url-file`
      if (!(await exists(client, 'SELECT 1 FROM pg_roles WHERE rolname = current_user AND (rolsuper OR (rolcreaterole AND rolcreatedb))'))) return `${userInfo().username} may not create a database in the Postgres on port 5432: name one with --database-url-file`
      return undefined
    })
  } catch (error) { return `port 5432 is taken by something that does not let ${userInfo().username} in as a Postgres administrator (${(error as Error).message}): name a database with --database-url-file` }
}

/** What this Mac lacks for a server; empty when it can have one. Reads only. */
export async function serverProblems(flags: ServerFlags): Promise<string[]> {
  if (process.getuid?.() === 0) return ['run it as yourself, without sudo: on a Mac the server belongs to one user']
  const problems: string[] = []
  if (flags.runAs) problems.push('--run-as is for Linux: on a Mac the server runs as you')
  if (flags.gateKey) problems.push('--gate-key is for nginx on Linux')
  if (read(['launchctl', 'print', DOMAIN]).code !== 0) problems.push('nobody is logged in on this Mac\'s screen as this user, and launchd runs the server in that session: log in there first')
  for (const role of ROLES) if (existsSync(agentPath(role)) && !text(agentPath(role)).includes(MARK)) problems.push(`${agentPath(role)} was not written by this installer`)
  if (flags.databaseUrlFile) { if (!parseEnv(readFileSync(flags.databaseUrlFile, 'utf8')).DATABASE_URL) problems.push(`${flags.databaseUrlFile} has no DATABASE_URL= line`) }
  else if (!envFile(DB_ENV).DATABASE_URL) { const problem = await postgresProblem(); if (problem) problems.push(problem) }
  const port = String(flags.port ?? envFile(SETTINGS).LEARNER_PORT ?? 3010)
  if (!(agentPort() === port && job('api')?.pid) && !(await portFree(Number(port)))) problems.push(`port ${port} is taken by another program (lsof -nP -iTCP:${port} -sTCP:LISTEN names it): stop that, or choose another --port`)
  return problems
}
const agentPort = () => text(agentPath('api')).match(/<key>PORT<\/key><string>(\d+)<\/string>/)?.[1]

/** The steps, in order: `core` ends with a healthy server, `rest` needs one. `release` is the directory to install from. */
export function serverSteps(flags: ServerFlags, release: string, signal?: AbortSignal): { core: Step[]; rest: Step[] } {
  const version = versionIn(release)
  if (!version) throw new Error(`${release} is not a complete release (no VERSION)`)
  const wanted = { ...settings(flags, envFile(SETTINGS), homedir()), ...habitsSettings(envFile(SETTINGS), envFile(DB_ENV).DATABASE_URL, Boolean(flags.databaseUrlFile)) }
  const port = wanted.LEARNER_PORT!, target = join(RELEASES, version)
  const files = serviceFiles(port, version)
  const databaseUrl = () => envFile(DB_ENV).DATABASE_URL
  const given = () => (flags.databaseUrlFile ? parseEnv(readFileSync(flags.databaseUrlFile, 'utf8')).DATABASE_URL! : undefined)
  const ours = () => !flags.databaseUrlFile && /@127\.0\.0\.1:5432\/learner$|^$/.test(databaseUrl() ?? '')

  const core: Step[] = []
  if (ours()) {
    const formula = brew() && join(dirname(dirname(brew()!)), 'opt/postgresql@17')
    core.push({
      title: formula && !existsSync(formula) && !databaseUrl() ? 'Postgres 17: install it with Homebrew (about 80 MB) and run it, now and at each login' : 'Postgres 17 runs on this Mac',
      ok: async () => !(await portFree(5432)),
      run: async () => {
        const program = brew()
        if (!program) throw new Error(databaseUrl() ? 'Postgres does not run: start it (Postgres.app: open it)' : NO_POSTGRES)
        // It must not upgrade or clean up what else this Mac has from Homebrew.
        const env = { NONINTERACTIVE: '1', HOMEBREW_NO_INSTALL_UPGRADE: '1', HOMEBREW_NO_INSTALLED_DEPENDENTS_CHECK: '1', HOMEBREW_NO_INSTALL_CLEANUP: '1', HOMEBREW_NO_ENV_HINTS: '1' }
        if (!existsSync(formula!)) await sh([program, 'install', 'postgresql@17'], { env })
        await sh([program, 'services', 'start', 'postgresql@17'], { env })
        for (const deadline = Date.now() + 60_000; await portFree(5432); await Bun.sleep(500)) if (Date.now() > deadline) throw new Error('Postgres 17 is installed but does not start: `brew services info postgresql@17` names its log')
      },
    })
  }
  core.push(
    {
      title: flags.databaseUrlFile ? `database: the one ${flags.databaseUrlFile} names, kept in ${DB_ENV}` : `database: Postgres role and database \`learner\`, its URL in ${DB_ENV}`,
      ok: async () => {
        const url = databaseUrl()
        return url !== undefined && (given() ?? url) === url && connects(url)
      },
      run: async () => {
        mkdirSync(HOME, { recursive: true, mode: 0o700 })
        if (given()) { await connects(given()!); return writeSecret(DB_ENV, `DATABASE_URL=${given()}\n`) }
        // The file first: a run cut short after it finds the password there and finishes with it.
        if (!databaseUrl()) writeSecret(DB_ENV, `DATABASE_URL=postgres://learner:${randomBytes(24).toString('hex')}@127.0.0.1:5432/learner\n`)
        if (!ours()) throw new Error(`the database in ${DB_ENV} does not answer`)
        const { password } = new URL(databaseUrl()!)
        await asAdmin(async (client) => {
          if (!(await exists(client, HAS_ROLE))) await client.query(`CREATE ROLE learner LOGIN PASSWORD ${client.escapeLiteral(password)}`)
          if (!(await exists(client, HAS_DATABASE))) await client.query("CREATE DATABASE learner OWNER learner ENCODING 'UTF8' TEMPLATE template0")
        })
      },
    },
    {
      title: `settings in ${SETTINGS}: ${wanted.LEARNER_PUBLIC_API_URL}, admin ${wanted.LEARNER_ADMIN_EMAILS}, background grading ${(wanted.LEARNER_SCHEDULES_ENABLED ?? envFile(SETTINGS).LEARNER_SCHEDULES_ENABLED) === 'true' ? 'on' : 'off'}`,
      ok: () => mergeEnv(text(SETTINGS), wanted) === text(SETTINGS),
      run: () => writeSecret(SETTINGS, mergeEnv(text(SETTINGS), wanted)),
    },
    {
      title: `release ${version} in ${target}`,
      ok: () => versionIn(target) === version,
      run: () => {
        rmSync(`${target}.tmp`, { recursive: true, force: true })
        mkdirSync(RELEASES, { recursive: true })
        cpSync(release, `${target}.tmp`, { recursive: true })
        rmSync(target, { recursive: true, force: true })
        renameSync(`${target}.tmp`, target)
      },
    },
    {
      title: `the API and the worker run ${version}, now and at each login, on a migrated database`,
      ok: async () => {
        // The env files are read at the start: a process older than their last change still runs on the old ones.
        const changed = Math.max(...[DB_ENV, SETTINGS].map((f) => Math.floor(statSync(f).mtimeMs / 1000)))
        return linked() === target && files.every((f) => text(f.path) === f.content) && ROLES.every((role) => startedAt(job(role)?.pid) >= changed) &&
          (await healthy(port)) && Date.now() - beat() < 60_000
      },
      run: async () => {
        signal?.throwIfAborted()
        if (linked() !== undefined && linked() !== target) await quiesce(databaseUrl()!, signal)
        await unload('worker')
        signal?.throwIfAborted()
        // In a session of its own: Ctrl-C reaches this program, not the migration.
        const migrate = Bun.spawn([join(target, 'learner'), 'db', 'migrate'], { env: { ...process.env, DATABASE_URL: databaseUrl() }, cwd: target, detached: true, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' })
        const [out, err, code] = await Promise.all([new Response(migrate.stdout).text(), new Response(migrate.stderr).text(), migrate.exited])
        if (code !== 0) throw new Error(`the migration failed:\n${out}\n${err}`)
        console.log(`           ${out.trim().split('\n').at(-1)}`)
        link(target)
        mkdirSync(LOGS, { recursive: true })
        for (const f of files) put(f.path, f.content)
        await startAgents(port, signal)
      },
    },
  )
  const admin = (sql: string) => asAdmin(async (client) => String(Object.values((await client.query(sql)).rows[0] ?? {})[0] ?? ''))
  const rest: Step[] = [...habitsSteps(wanted.LEARNER_HABITS_DATABASE_URL ?? envFile(SETTINGS).LEARNER_HABITS_DATABASE_URL, release, admin), {
    title: `the admin's key in ${KEY_FILE}`,
    ok: async () => {
      const key = envFile(KEY_FILE).LEARNER_API_KEY
      if (!key) return false
      // An admin's RPC: refused for a key of a replaced database, or of someone who is no longer an admin.
      return createLearnerClient({ baseUrl: `http://127.0.0.1:${port}`, apiKey: key })('getLearnerDesktopStatus' as RpcName, {}, { validate: false }).then(() => true, (e: unknown) => { if (e instanceof RpcError && e.status < 500) return false; throw e })
    },
    run: () => sh([join(target, 'install'), 'mint-api-key', wanted.LEARNER_ADMIN_EMAILS!.split(',')[0]!.toLowerCase(), '--out', KEY_FILE, '--force']),
  }]
  return { core, rest }
}

const serviceFiles = (port: string, version: string) => [{ path: SERVICE, content: SERVICE_SCRIPT }, ...ROLES.map((role) => ({ path: agentPath(role), content: agentFile(role, { port, version }) }))]
function put(path: string, content: string) {
  if (path === DB_ENV || path === SETTINGS) return writeSecret(path, content)
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(`${path}.tmp`, content, { mode: path === SERVICE ? 0o755 : 0o644 })
  renameSync(`${path}.tmp`, path)
}
const linked = () => { try { return readlinkSync(CURRENT) } catch { return undefined } }
function link(target: string) {
  rmSync(`${CURRENT}.tmp`, { force: true })
  symlinkSync(target, `${CURRENT}.tmp`)
  renameSync(`${CURRENT}.tmp`, CURRENT)
}

/** One install at a time: one that the app started may still be finishing after the app was quit. */
function lock() {
  const file = join(HOME, 'install.pid'), pid = text(file)
  if (pid && read(['ps', '-o', 'command=', '-p', pid]).out.includes('install')) throw new Error(`another install is still running here (process ${pid}): wait for it to end, then run this again`)
  mkdirSync(HOME, { recursive: true, mode: 0o700 })
  writeFileSync(file, String(process.pid))
  process.on('exit', () => rmSync(file, { force: true }))
}

/** Bring the server about. Until it is healthy, a failure or a signal puts back what ran before. */
export async function applyServer(flags: ServerFlags, release: string): Promise<number> {
  lock()
  const files = [DB_ENV, SETTINGS, SERVICE, ...ROLES.map(agentPath)].map((path) => ({ path, content: text(path) }))
  const old = linked(), port = agentPort(), releases = new Set(existsSync(RELEASES) ? readdirSync(RELEASES) : [])
  const url = envFile(DB_ENV).DATABASE_URL, migrated = await migrations(url), version = versionIn(release)!

  const restore = async () => {
    const changed = files.filter((f) => text(f.path) !== f.content)
    const dropNew = () => { for (const name of [version, `${version}.tmp`]) if (!releases.has(name)) rmSync(join(RELEASES, name), { recursive: true, force: true }) }
    if (!old || !port) {
      for (const role of ROLES) { await unload(role); rmSync(agentPath(role), { force: true }) } // or launchd starts them at the next login
      rmSync(CURRENT, { force: true }) // it never ran: the next run must not take it for a version to go back to
      return `No Learner ran here before, so there is nothing to put back, and none runs now. ${HOME} keeps what was done; running this again goes on from there.`
    }
    if (!changed.length && linked() === old && ROLES.every((role) => job(role)?.pid)) { dropNew(); return 'Nothing was changed: the server that ran before still runs.' }
    console.log('           putting the old version and settings back')
    for (const { path, content } of changed) { if (content) put(path, content); else rmSync(path, { force: true }) }
    link(old)
    const failed = await startAgents(port).then(() => undefined, (error: Error) => error.message)
    const now = await migrations(url)
    const schema = migrated === undefined || now === undefined ? 'Whether the database was migrated could not be read.'
      : now > migrated ? `${now - migrated} migration(s) of ${version} were applied and stay: the database is newer than the version that runs now.` : 'The database was not migrated.'
    if (failed) return `${versionIn(old) ?? old} and its settings are back, but it is NOT healthy: ${failed}. ${schema}`
    dropNew()
    return `${versionIn(old)} and its settings are back; its API and worker are healthy on port ${port}. ${schema}`
  }

  const done = await withUndo((signal) => runSteps(serverSteps(flags, release, signal).core, 'apply'), restore)
  if (done) for (const name of readdirSync(RELEASES)) if (name !== version) rmSync(join(RELEASES, name), { recursive: true }) // about 250 MB each
  return done + await runSteps(serverSteps(flags, release).rest, 'apply')
}

/** `--check` and `--dry-run`: every step, none of them run. */
export async function inspectServer(flags: ServerFlags, release: string, mode: Exclude<Mode, 'apply'>): Promise<number> {
  const { core, rest } = serverSteps(flags, release)
  return runSteps([...core, ...rest], mode)
}

/** Before other code takes over: no run may be in flight, since it would resume on a changed workflow graph. */
async function quiesce(connectionString: string, signal?: AbortSignal) {
  if (!job('worker')?.pid) return
  const { drain } = await import('../packages/functions/src/runtime/drain.js')
  await unload('api')
  const result = await drain({ connectionString, bossSchema: 'learner_pikku_boss', timeoutMs: 300_000, log: console.log, signal })
  if (!result.drained) throw new Error(`still busy after 300 s: ${[...result.left.runs.map((r) => `run ${r.runId} ${r.workflow}`), ...result.left.jobs.map((j) => `queue ${j.queue} x${j.count}`)].join(', ')}`)
}

/** What a person should know, given the settings as installed. */
export function afterServer(): string[] {
  const env = envFile(SETTINGS)
  return [
    `The server runs while you are logged in to this Mac, whether the Learner app is open or not. It pauses while the Mac sleeps. Logs: ${LOGS}`,
    ...(env.LEARNER_PUBLIC_API_URL === `http://127.0.0.1:${env.LEARNER_PORT}` ? ['Only this Mac can reach it.'] : [`${env.LEARNER_PUBLIC_API_URL} is yours to set up: a proxy with TLS that forwards to http://127.0.0.1:${env.LEARNER_PORT}.`]),
    `Approve a client that shows a code: "${CURRENT}/install" approve CODE`,
    env.LEARNER_SCHEDULES_ENABLED === 'true' ? 'Background grading calls the Codex or Claude CLI as you, on your quota.' : 'Background grading is off (--schedules on turns it on; it spends your Codex or Claude quota). Live feedback works without it.',
    ...components.map((c) => `${c.name} is not installed: this installer does not set it up on a Mac. The server runs without it.`),
  ]
}
