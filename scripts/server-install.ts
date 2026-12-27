/**
 * Install a Learner server on this Linux machine from the release beside this program (scripts/release.ts). It runs
 * compiled, as `<release>/install server`, so a local install and one over SSH (scripts/setup.ts) are the same code.
 *
 * What it owns: /etc/learner/{db,learner,agent-key}.env, /opt/learner/<version> and its `current` link, the units
 * learner-api and learner-worker, and, unless a database URL is given, the Postgres role and database `learner`.
 * It never replaces units it did not write (the dev box runs Learner from a checkout: `bun run deploy`).
 * The parts beside it (the embedding model, GrowthBook) are scripts/components/, run once the server is healthy.
 * Until a new version or new settings are healthy, any failure or signal puts the old ones back (applyServer).
 * No secret is printed or put in an argument list.
 */
import { randomBytes } from 'node:crypto'
import { chownSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { createLearnerClient, RpcError, type RpcName } from '@learner/contract'
import { Client } from 'pg'
import { active, alone, envFile, ETC, LEFT_OUT, MARK, mergeEnv, parseEnv, portFree, psql, SETTINGS, sqlOk, startedAt, systemctl, text, unitPath, until, writeSecret } from './components/host.js'
import { components, partId } from './components/index.js'
import { habitsSettings, habitsSteps } from './habits.js'
import { render } from './install.js'
import { versionIn } from './release.js'
import { type Mode, read, runSteps, sh, type Step, withUndo } from './steps.js'

const DB_ENV = `${ETC}/db.env`, KEY_FILE = `${ETC}/agent-key.env`
const OPT = '/opt/learner', CURRENT = `${OPT}/current`
const GATE_KEY = '/etc/nginx/learner-gate-key.conf'
const UNITS = ['learner-api', 'learner-worker'] as const
/** The database this installer made, on this machine's Postgres. */
const OURS = /^postgres:\/\/learner:[^@]*@127\.0\.0\.1:5432\/learner$/

export interface ServerFlags {
  adminEmail?: string; runAs?: string; port?: number; apiUrl?: string; webUrl?: string; databaseUrlFile?: string
  /** Archive sweeps and background grading (it spends the server user's Codex or Claude quota). */
  schedules?: boolean
  /** Write nginx's copy of the admin's key, for a web UI behind a login gate (deploy/nginx/learner.conf). */
  gateKey?: boolean
  /** Components to leave out, by id. */
  without?: readonly string[]
}
export const chosen = (flags: Pick<ServerFlags, 'without'>) => components.filter((c) => !flags.without?.includes(partId(c)))

/** What learner.env must hold: a flag wins, then what is there already, then the default. A secret is made once. */
export function settings(flags: ServerFlags, current: Record<string, string>, home: string): Record<string, string> {
  const adminEmail = (flags.adminEmail ?? current.LEARNER_ADMIN_EMAILS)?.trim()
  if (!adminEmail || !/^[^\s@,]+@[^\s@,]+(,[^\s@,]+@[^\s@,]+)*$/.test(adminEmail)) throw new Error('--admin-email is required: the email of the person who owns this server')
  // A loopback URL follows the port; a public one stays.
  const url = current.LEARNER_PUBLIC_API_URL === `http://127.0.0.1:${current.LEARNER_PORT}` ? undefined : current.LEARNER_PUBLIC_API_URL
  const { env } = render({
    port: flags.port ?? Number(current.LEARNER_PORT ?? 3010), apiUrl: flags.apiUrl ?? url,
    webUrl: flags.webUrl ?? current.LEARNER_WEB_URL,
  })
  const schedules = flags.schedules === undefined ? {} : Object.fromEntries(
    ['LEARNER_SCHEDULES_ENABLED', 'LEARNING_LOSSLESS_ARCHIVE_SCHEDULE_ENABLED', 'LEARNING_TRANSCRIPT_ARCHIVE_SCHEDULE_ENABLED'].map((key) => [key, String(flags.schedules)]))
  const defaults: Record<string, string> = {
    BETTER_AUTH_SECRET: '', LEARNER_SCHEDULES_ENABLED: 'false',
    LEARNING_LOCAL_MVP_ENABLED: 'true', LEARNING_LOSSLESS_ARCHIVE_ENABLED: 'true', LEARNING_EXPOSURE_ENABLED: 'true', LEARNING_EXPOSURE_DRAIN_ENABLED: 'true',
    LEARNING_ANTHROPIC_LOG_ROOT: join(home, '.claude/projects'),
  }
  const missing = Object.fromEntries(Object.entries(defaults).filter(([key]) => !current[key]))
  if ('BETTER_AUTH_SECRET' in missing) missing.BETTER_AUTH_SECRET = randomBytes(32).toString('hex')
  const own = { ...missing, ...env, LEARNER_ADMIN_EMAILS: adminEmail, ...schedules }
  const parts = Object.assign({}, ...chosen(flags).map((c) => c.settings?.({ ...current, ...own })))
  return { ...parts, ...own }
}

/** Both roles run the one release binary; LEARNER_RUNTIME_ROLE picks the work (CLAUDE.md, "Release"). */
export function unitFile(unit: (typeof UNITS)[number], o: { user: string; home: string; port: string; version: string }): string {
  const api = unit === 'learner-api'
  const env: Record<string, string> = {
    HOME: o.home, PATH: `${o.home}/.local/bin:${o.home}/.bun/bin:/usr/local/bin:/usr/bin:/bin`,
    LEARNER_RUNTIME_ROLE: api ? 'api' : 'learning-worker', HOST: '127.0.0.1', PORT: api ? o.port : '0',
    // production keeps error messages opaque and virtual users out; LEARNER_ENV keeps Learning on (runtime-flags.ts reads it first).
    NODE_ENV: 'production', LEARNER_ENV: 'local', LEARNER_REVISION: o.version, LEARNER_BOSS_POOL_MAX: api ? '3' : '4',
    ...(api ? { LEARNER_WEB_DIST: `${CURRENT}/web` } : { LEARNER_LLM_ATTEMPT_DIR: '/var/lib/learner/llm-attempts' }),
    // A model call in its own scope outlives a worker restart (docs/operations/restart-safety.md). Only root may start one;
    // for another user the call runs again after a restart.
    ...(!api && o.user === 'root' ? { LEARNER_LLM_CHILD_SCOPE: 'systemd-run' } : {}),
  }
  return `${MARK}
[Unit]
Description=Learner ${api ? `API and web app on 127.0.0.1:${o.port}` : 'worker (queues, workflows, schedules)'}
After=network.target postgresql.service
Wants=postgresql.service
StartLimitIntervalSec=300
StartLimitBurst=5

[Service]
User=${o.user}
WorkingDirectory=/var/lib/learner
${Object.entries(env).map(([key, value]) => `Environment=${key}=${value}`).join('\n')}
EnvironmentFile=${DB_ENV}
EnvironmentFile=${SETTINGS}
EnvironmentFile=-${ETC}/langfuse.env
EnvironmentFile=-${ETC}/typesafe.env
EnvironmentFile=-${ETC}/growthbook-read.env
StateDirectory=learner
RuntimeDirectory=learner
RuntimeDirectoryMode=0700
RuntimeDirectoryPreserve=yes
ExecStart=${CURRENT}/learner
Restart=on-failure
RestartSec=5
KillMode=control-group
TimeoutStopSec=60
MemoryMax=${api ? '2G' : '4G'}

[Install]
WantedBy=multi-user.target
`
}

export async function connects(url: string) {
  const client = new Client({ connectionString: url, connectionTimeoutMillis: 5000 })
  try {
    await client.connect()
    const version = Number((await client.query('SHOW server_version_num')).rows[0].server_version_num)
    if (version < 170000) throw new Error(`Postgres ${Math.floor(version / 10000)} is too old: Learner needs 17`)
    return true
  } finally { await client.end().catch(() => {}) }
}

/** Vector search (pgvector) in the database of `url`, which the vector table needs. `add`: as that role, which may where it is a superuser or the extension is trusted. */
export async function vector(url: string, add = false) {
  const client = new Client({ connectionString: url, connectionTimeoutMillis: 5000 })
  try {
    await client.connect()
    if (add) await client.query('CREATE EXTENSION IF NOT EXISTS vector').catch((error: Error) => { throw new Error(`the database has no vector search (pgvector), and its role may not add it (${error.message}): as its administrator, run CREATE EXTENSION vector in it`) })
    return (await client.query("SELECT 1 FROM pg_extension WHERE extname = 'vector'")).rowCount === 1
  } finally { await client.end().catch(() => {}) }
}

const unitPort = () => text(unitPath('learner-api')).match(/^Environment=PORT=(\d+)$/m)?.[1]
/** What this machine lacks for a server; empty when it can have one. Reads only. */
export async function serverProblems(flags: Pick<ServerFlags, 'databaseUrlFile' | 'port' | 'without'>, release: string): Promise<string[]> {
  const problems: string[] = []
  if (process.platform !== 'linux' || !existsSync('/run/systemd/system')) return ['the server runs on Linux under systemd; this machine has none']
  for (const unit of UNITS) if (existsSync(unitPath(unit)) && !readFileSync(unitPath(unit), 'utf8').startsWith(MARK)) problems.push(`${unitPath(unit)} was not written by this installer: this machine already runs Learner another way (a checkout is updated with \`bun run deploy\`)`)
  if (process.getuid?.() !== 0) problems.push('run it as root (sudo)')
  else if (flags.databaseUrlFile) { if (!parseEnv(readFileSync(flags.databaseUrlFile, 'utf8')).DATABASE_URL) problems.push(`${flags.databaseUrlFile} has no DATABASE_URL= line`) }
  else {
    const url = envFile(DB_ENV).DATABASE_URL, v = psql('SHOW server_version_num')
    if (!url) {
      if (v.code !== 0) problems.push('Postgres 17 is not running here: install it (Debian 13: apt install postgresql postgresql-17-pgvector), or name a database with --database-url-file')
      else if (Number(v.out) < 170000) problems.push(`Postgres ${Math.floor(Number(v.out) / 10000)} is too old: Learner needs 17`)
      else if (psql("SELECT 1 FROM pg_roles WHERE rolname = 'learner'").out) problems.push(`Postgres already has a role \`learner\`, but ${DB_ENV} does not exist: name that database with --database-url-file`)
    }
    if (v.code === 0 && (!url || OURS.test(url)) && !psql("SELECT 1 FROM pg_available_extensions WHERE name = 'vector'").out) problems.push('the Postgres here has no vector search, which Learner keeps its vectors with: install pgvector (Debian 13: apt install postgresql-17-pgvector)')
  }
  const port = String(flags.port ?? envFile(SETTINGS).LEARNER_PORT ?? 3010)
  if (!(unitPort() === port && active('learner-api')) && !(await portFree(Number(port)))) problems.push(`port ${port} is taken by another program (ss -ltnp 'sport = :${port}' names it): stop that, or choose another --port`)
  for (const c of chosen(flags)) problems.push(...(await c.problems?.(release) ?? []))
  return problems
}

/** So that a later run without flags leaves out the same parts. */
export function rememberLeftOut(flags: ServerFlags): Step[] {
  const without = (flags.without ?? []).map((id) => `${id}\n`).join('')
  return without || existsSync(LEFT_OUT) ? [{
    title: `left out, now and on later runs: ${flags.without?.join(', ') || 'nothing'} (${LEFT_OUT})`,
    ok: () => text(LEFT_OUT) === without,
    run: () => { if (without) writeFileSync(LEFT_OUT, without, { mode: 0o644 }); else rmSync(LEFT_OUT) },
  }] : []
}

/** The steps, in order: `core` ends with a healthy server, `rest` needs one. `release` is the directory to install from. */
export function serverSteps(flags: ServerFlags, release: string, signal?: AbortSignal): { core: Step[]; rest: Step[] } {
  const version = versionIn(release)
  if (!version) throw new Error(`${release} is not a complete release (no VERSION)`)
  const wasUser = existsSync(unitPath('learner-api')) ? readFileSync(unitPath('learner-api'), 'utf8').match(/^User=(.+)$/m)?.[1] : undefined
  const user = flags.runAs ?? wasUser ?? process.env.SUDO_USER ?? 'root'
  const account = (name: string) => { const p = read(['getent', 'passwd', name]).out.split(':'); if (!p[5]) throw new Error(`no such user: ${name}`); return { name: p[0]!, uid: Number(p[2]), gid: Number(p[3]), home: p[5] } }
  const { home } = account(user)
  // The key is for the person installing (their hook reads it), whoever the server runs as; run as plain root, it stays whose it is.
  const owner = account(process.env.SUDO_USER ?? (existsSync(KEY_FILE) ? String(statSync(KEY_FILE).uid) : user))
  const wanted = { ...settings(flags, envFile(SETTINGS), home), ...habitsSettings(envFile(SETTINGS), envFile(DB_ENV).DATABASE_URL, Boolean(flags.databaseUrlFile)) }
  const port = wanted.LEARNER_PORT!
  const target = `${OPT}/${version}`
  const units = UNITS.map((unit) => ({ unit, path: unitPath(unit), text: unitFile(unit, { user, home, port, version }) }))
  const databaseUrl = () => envFile(DB_ENV).DATABASE_URL
  const adminKey = () => envFile(KEY_FILE).LEARNER_API_KEY

  const core: Step[] = [
    {
      title: flags.databaseUrlFile ? `database: the one ${flags.databaseUrlFile} names, kept in ${DB_ENV}` : `database: Postgres role and database \`learner\` with vector search (pgvector), its URL in ${DB_ENV}`,
      ok: async () => {
        const url = databaseUrl()
        if (!url || (flags.databaseUrlFile && parseEnv(readFileSync(flags.databaseUrlFile, 'utf8')).DATABASE_URL !== url)) return false
        return (await connects(url)) && vector(url)
      },
      run: async () => {
        mkdirSync(ETC, { recursive: true, mode: 0o755 })
        if (flags.databaseUrlFile) {
          const url = parseEnv(readFileSync(flags.databaseUrlFile, 'utf8')).DATABASE_URL!
          await connects(url)
          await vector(url, true)
          return writeSecret(DB_ENV, `DATABASE_URL=${url}\n`)
        }
        // The file first: a run cut short after it finds the password there and finishes with it.
        if (!databaseUrl()) writeSecret(DB_ENV, `DATABASE_URL=postgres://learner:${randomBytes(24).toString('hex')}@127.0.0.1:5432/learner\n`)
        // One that a run before was given: it answers, and lacks only vector search.
        if (!OURS.test(databaseUrl()!)) { await vector(databaseUrl()!, true); return }
        const { password } = new URL(databaseUrl()!)
        if (!sqlOk("SELECT 1 FROM pg_roles WHERE rolname = 'learner'")) sqlOk(`CREATE ROLE learner LOGIN PASSWORD '${password.replaceAll("'", "''")}';`)
        if (!sqlOk("SELECT 1 FROM pg_database WHERE datname = 'learner'")) sqlOk("CREATE DATABASE learner OWNER learner ENCODING 'UTF8' TEMPLATE template0;")
        sqlOk('CREATE EXTENSION IF NOT EXISTS vector', 'learner')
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
      run: async () => {
        rmSync(`${target}.tmp`, { recursive: true, force: true })
        mkdirSync(OPT, { recursive: true, mode: 0o755 })
        cpSync(release, `${target}.tmp`, { recursive: true })
        await sh(['chmod', '-R', 'u=rwX,go=rX', `${target}.tmp`]) // the copy may come from a strict umask; the service user runs it
        rmSync(target, { recursive: true, force: true })
        renameSync(`${target}.tmp`, target)
      },
    },
    {
      title: `learner-api and learner-worker run ${version} as ${user}, on a migrated database`,
      ok: async () => {
        // A unit reads its env files at its start: one started before their last change still runs on the old ones.
        const changed = Math.max(...[DB_ENV, SETTINGS].map((f) => Math.floor(statSync(f).mtimeMs / 1000)))
        return linked() === target && units.every((u) => text(u.path) === u.text && active(u.unit) && startedAt(u.unit) >= changed) &&
          (await healthy(port)) && Date.now() - beat() < 60_000
      },
      run: async () => {
        signal?.throwIfAborted()
        if (linked() !== undefined && linked() !== target) await quiesce(databaseUrl()!, signal)
        if (active('learner-worker')) await systemctl('stop', 'learner-worker')
        signal?.throwIfAborted()
        const migrated = read(alone(join(target, 'learner'), 'db', 'migrate'), { env: { DATABASE_URL: databaseUrl() }, cwd: target })
        if (migrated.code !== 0) throw new Error(`the migration failed:\n${migrated.out}\n${migrated.err}`)
        console.log(`           ${migrated.out.split('\n').at(-1)}`)
        link(target)
        for (const u of units) writeFileSync(u.path, u.text, { mode: 0o644 })
        await startUnits(port, signal)
      },
    },
  ]
  const rest: Step[] = [
    ...habitsSteps(wanted.LEARNER_HABITS_DATABASE_URL ?? envFile(SETTINGS).LEARNER_HABITS_DATABASE_URL, release, sqlOk),
    ...rememberLeftOut(flags),
    {
      title: `the admin's key in ${KEY_FILE}, readable by ${owner.name}`,
      ok: async () => {
        const key = adminKey()
        if (!key || statSync(KEY_FILE).uid !== owner.uid) return false
        // An admin's RPC: refused for a key of a replaced database, or of someone who is no longer an admin.
        return createLearnerClient({ baseUrl: `http://127.0.0.1:${port}`, apiKey: key })('getLearnerDesktopStatus' as RpcName, {}, { validate: false }).then(() => true, (e: unknown) => { if (e instanceof RpcError && e.status < 500) return false; throw e })
      },
      run: async () => {
        await sh([join(target, 'install'), 'mint-api-key', wanted.LEARNER_ADMIN_EMAILS!.split(',')[0]!.toLowerCase(), '--out', KEY_FILE, '--force'])
        chownSync(KEY_FILE, owner.uid, owner.gid)
      },
    },
  ]
  const remote = render({ port: Number(port), apiUrl: wanted.LEARNER_PUBLIC_API_URL })
  if (remote.topology === 'remote') {
    const files = Object.fromEntries(Object.entries(remote.files).filter(([path]) => path.startsWith('nginx/')))
    rest.push({
      title: `nginx files for ${wanted.LEARNER_PUBLIC_API_URL} in ${ETC}/nginx (for you to include)`,
      ok: () => Object.entries(files).every(([path, [content]]) => text(join(ETC, path)) === content),
      run: () => { for (const [path, [content, mode]] of Object.entries(files)) { mkdirSync(dirname(join(ETC, path)), { recursive: true }); writeFileSync(join(ETC, path), content, { mode }) } },
    })
  }
  if (flags.gateKey) {
    const line = () => `proxy_set_header x-api-key "${adminKey()}";\n`
    rest.push({
      title: `the admin's key for nginx's login gate in ${GATE_KEY} (root only)`,
      ok: () => text(GATE_KEY) === line(),
      run: () => { if (!existsSync('/etc/nginx')) throw new Error('nginx is not installed'); writeSecret(GATE_KEY, line()) },
    })
  }
  return { core, rest }
}

export const healthy = (port: string) => fetch(`http://127.0.0.1:${port}/api/health`, { signal: AbortSignal.timeout(3000) })
  .then(async (r) => (await r.json() as { product?: string }).product === 'learner-server').catch(() => false)
const beat = () => { try { return Date.parse(JSON.parse(readFileSync('/run/learner/runtime/learning-worker.json', 'utf8')).observedAt) } catch { return 0 } }
const linked = () => { try { return readlinkSync(CURRENT) } catch { return undefined } }
function link(target: string) {
  rmSync(`${CURRENT}.tmp`, { force: true })
  symlinkSync(target, `${CURRENT}.tmp`)
  renameSync(`${CURRENT}.tmp`, CURRENT)
}
/** Start the units as they are on disk, the API first, and return once both are healthy. */
async function startUnits(port: string, signal?: AbortSignal) {
  await systemctl('daemon-reload')
  await systemctl('enable', '--quiet', ...UNITS)
  await systemctl('reset-failed', ...UNITS)
  signal?.throwIfAborted()
  await systemctl('restart', 'learner-api')
  await until('learner-api', () => healthy(port), signal)
  const since = Date.now()
  await systemctl('restart', 'learner-worker')
  await until('learner-worker', () => beat() > since, signal)
}

const LOCK = '/run/learner-install.pid'
/** One install at a time: one whose SSH connection dropped may still be finishing. */
function lock() {
  const pid = text(LOCK)
  if (pid && text(`/proc/${pid}/cmdline`).includes('install')) throw new Error(`another install is still running here (process ${pid}): wait for it to end, then run this again`)
  writeFileSync(LOCK, String(process.pid))
  process.on('exit', () => rmSync(LOCK, { force: true }))
}

/** How many migrations the database holds; undefined when it cannot be asked. */
export async function migrations(url: string | undefined): Promise<number | undefined> {
  if (!url) return undefined
  const client = new Client({ connectionString: url, connectionTimeoutMillis: 5000 })
  try {
    await client.connect()
    return Number((await client.query('SELECT count(*) FROM sql_migrations')).rows[0].count)
  } catch { return undefined } finally { await client.end().catch(() => {}) }
}

/** Bring the server about. Until it is healthy, a failure or a signal puts back what ran before. */
export async function applyServer(flags: ServerFlags, release: string): Promise<number> {
  lock()
  await sayCosts(flags)
  const files = [DB_ENV, SETTINGS, ...UNITS.map(unitPath)].map((path) => ({ path, content: text(path) }))
  const old = linked(), port = unitPort(), releases = new Set(existsSync(OPT) ? readdirSync(OPT) : [])
  const url = envFile(DB_ENV).DATABASE_URL, migrated = await migrations(url)
  const version = versionIn(release)!

  const restore = async () => {
    const changed = files.filter((f) => text(f.path) !== f.content)
    const dropNew = () => { for (const name of [version, `${version}.tmp`]) if (!releases.has(name) && old !== join(OPT, name)) rmSync(join(OPT, name), { recursive: true, force: true }) }
    if (!old || !port) {
      const units = UNITS.filter((unit) => existsSync(unitPath(unit)))
      if (units.length) await systemctl('disable', '--quiet', '--now', ...units)
      rmSync(CURRENT, { force: true }) // it never ran: the next run must not take it for a version to go back to
      const left = [DB_ENV, SETTINGS, join(OPT, version), ...units.map(unitPath)].filter((path) => existsSync(path))
      return `No Learner ran here before, so there is nothing to put back, and none runs now. Left in place: ${left.join(', ') || 'nothing'}${url || !envFile(DB_ENV).DATABASE_URL ? '' : ', and the database that db.env names'}. Running this again goes on from there.`
    }
    if (!changed.length && linked() === old && UNITS.every(active)) { dropNew(); return 'Nothing was changed: the server that ran before still runs.' }
    console.log('           putting the old version and settings back')
    for (const { path, content } of changed) {
      if (!content) rmSync(path, { force: true })
      else if (path.startsWith(ETC)) writeSecret(path, content)
      else writeFileSync(path, content, { mode: 0o644 })
    }
    link(old)
    const failed = await startUnits(port).then(() => undefined, (error: Error) => error.message)
    const now = await migrations(url)
    const schema = migrated === undefined || now === undefined ? 'Whether the database was migrated could not be read.'
      : now > migrated ? `${now - migrated} migration(s) of ${version} were applied and stay: the database is newer than the version that runs now.` : 'The database was not migrated.'
    if (failed) return `${versionIn(old) ?? old} and its settings are back, but it is NOT healthy: ${failed}. ${schema}`
    dropNew()
    return `${versionIn(old)} and its settings are back; its API and worker are healthy on port ${port}. ${schema}`
  }

  const done = await withUndo((signal) => runSteps(serverSteps(flags, release, signal).core, 'apply'), restore)
  if (done) for (const name of readdirSync(OPT)) if (name !== version && versionIn(join(OPT, name)) === name) rmSync(join(OPT, name), { recursive: true }) // about 220 MB each
  return done + await runSteps(serverSteps(flags, release).rest, 'apply') + await runComponents(flags, 'apply')
}

const componentContext = () => ({ release: linked() ?? CURRENT, env: envFile(SETTINGS) })
/** What the components still to be installed will take, before anything is changed. */
export async function sayCosts(flags: ServerFlags, context = componentContext()) {
  for (const c of chosen(flags)) if (await runSteps(c.steps(context), 'check', () => {})) console.log(`${c.name} takes ${c.cost}`)
}

/** Every component's steps. One that fails is reported at the end: the others, and the server, do not depend on it. */
export async function runComponents(flags: ServerFlags, mode: Mode, context = componentContext()): Promise<number> {
  let pending = 0
  const failed: string[] = []
  for (const c of chosen(flags)) {
    try { pending += await runSteps(c.steps(context), mode) }
    catch (error) { failed.push(`${c.name}: ${(error as Error).message}`) }
  }
  if (failed.length) throw new Error(`the server runs, but not everything beside it:\n${failed.map((f) => `  - ${f}`).join('\n')}\nRunning this again goes on from there.`)
  return pending
}

/** `--check` and `--dry-run`: every step, none of them run. */
export async function inspectServer(flags: ServerFlags, release: string, mode: Exclude<Mode, 'apply'>): Promise<number> {
  const { core, rest } = serverSteps(flags, release)
  await sayCosts(flags)
  return await runSteps([...core, ...rest], mode) + await runComponents(flags, mode)
}

/** Before other code takes over: no run may be in flight, since it would resume on a changed workflow graph (scripts/deploy.ts does the same). */
async function quiesce(connectionString: string, signal?: AbortSignal) {
  if (!active('learner-worker')) return
  const { drain } = await import('../packages/functions/src/runtime/drain.js')
  await systemctl('stop', 'learner-api')
  const result = await drain({ connectionString, bossSchema: 'learner_pikku_boss', timeoutMs: 300_000, log: console.log, signal })
  if (result.drained) return
  throw new Error(`still busy after 300 s: ${[...result.left.runs.map((r) => `run ${r.runId} ${r.workflow}`), ...result.left.jobs.map((j) => `queue ${j.queue} x${j.count}`)].join(', ')}`)
}

/** What a person still has to do, given the settings as installed. */
export function afterServer(flags: ServerFlags): string[] {
  const env = envFile(SETTINGS)
  const remote = render({ port: Number(env.LEARNER_PORT), apiUrl: env.LEARNER_PUBLIC_API_URL }).topology === 'remote'
  return [
    ...(remote ? [
      `nginx is yours to change: copy ${ETC}/nginx/learner-upstream.conf to /etc/nginx/conf.d/ and include ${ETC}/nginx/learner-api.conf in the TLS server block of ${new URL(env.LEARNER_PUBLIC_API_URL!).host}. Then ${env.LEARNER_PUBLIC_API_URL}/api/health answers.`,
    ] : ['Only this machine can reach the API (loopback). For clients elsewhere, run this again with --public-url.']),
    `Web app: http://127.0.0.1:${env.LEARNER_PORT}/learner/ is served, but it has no sign-in of its own, so it shows no data until a login gate in front of it adds the admin's key (deploy/nginx/learner.conf, --gate-key). Do not publish it without one.`,
    `Approve a client that shows a code: sudo ${CURRENT}/install approve CODE`,
    ...(env.LEARNER_SCHEDULES_ENABLED === 'true' ? ['Background grading calls the Codex or Claude CLI as the server\'s user: install it and sign in there.'] : ['Background grading is off (--schedules on turns it on; it spends the server user\'s Codex or Claude quota). Live feedback from the hook works without it.']),
    ...chosen(flags).flatMap((c) => c.after?.(env) ?? []),
  ]
}

/** Approve a client's pairing code with this server's admin key, as the web app's approve page does (decidePairing). */
export async function approve(userCode: string, confirm: (question: string) => boolean) {
  const key = envFile(KEY_FILE).LEARNER_API_KEY
  if (!key) throw new Error(`${KEY_FILE} has no key: install the server first (and run this as root)`)
  const call = createLearnerClient({ baseUrl: `http://127.0.0.1:${envFile(SETTINGS).LEARNER_PORT}`, apiKey: key })
  const found = await call('decidePairing', { userCode, action: 'look-up' })
  if (found.status !== 'pending') throw new Error(`this code was already ${found.status}`)
  if (!confirm(`Let the device "${found.client_id}" pair with this server?`)) { await call('decidePairing', { userCode, action: 'deny' }); return 'denied' }
  await call('decidePairing', { userCode, action: 'approve' })
  return `approved ${found.client_id}`
}

/** `mint-api-key.ts` with the server's own environment: the release has no checkout to run it from. */
export async function mintApiKey(args: string[]) {
  Object.assign(process.env, envFile(DB_ENV), envFile(SETTINGS))
  process.argv = [...process.argv.slice(0, 2), ...args]
  await import('../packages/functions/scripts/mint-api-key.js')
}
