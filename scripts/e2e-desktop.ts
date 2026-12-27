// The Learner app (apps/web/src-tauri, Tauri), paired with a real learner-server through Better Auth's device authorization, and
// driven headless: `bun run e2e:desktop`. Prints checks 1-10, each PASS or FAIL, and exits 0 only if every one passes.
//
//   --wizard                                       only check 10, the first-run setup wizard (e2e-wizard.ts)
//   E2E_SHOTS=DIR                                  check 10 leaves a picture of every screen there
//   LEARNER_PORT=3029                              the API's port; nginx, the recorder and tauri-driver take the next ones
//
// The server is the real thing, started as the SHIPPED units start it (deploy/systemd/learner-{api,worker}.service:
// their ExecStart and Environment, NODE_ENV=production, no virtual-user opt-in), on a THROWAWAY docker postgres:17
// that is deleted at the end; only paths and the database differ. Nothing reads /etc/learner. The approving admin
// signs in as production's admins end up signed in: a Better Auth session cookie, here minted with the throwaway
// server's own secret instead of through Google. The remote configuration runs the SHIPPED
// deploy/nginx/learner-api.conf in a throwaway nginx.
// Every assertion goes through the server's API or the app's UI (WebDriver through tauri-driver, under Xvfb, with a
// throwaway D-Bus session and Secret Service: apps/web/src-tauri/scripts/headless.sh); seeding goes through createTestDevice and
// seedMasteryGain. The app's own `learner-desktop key <id>` reads a device key back, to call the API as that device.
// No key, token or code is printed.
import { spawn, spawnSync } from 'node:child_process'
import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, readlinkSync, rmSync, writeFileSync } from 'node:fs'
import { networkInterfaces } from 'node:os'
import { join } from 'node:path'
import { DEVICE_AUTH, DEVICE_GRANT_TYPE } from '@learner/contract'
import { Client } from 'pg'
import { createDatabase } from '../packages/core/src/db/handle.js'
import { createAuth } from '../packages/functions/src/auth.js'
import { migrate } from './migrate.js'
import { wizardChecks } from './e2e-wizard.js'
import { ROOT, killOnInterrupt, launch, launched, sleep, stop, until } from './stack.js'

const TAURI = join(ROOT, 'apps/web/src-tauri')
const BIN = join(TAURI, 'target/release/learner-desktop')
const HEADLESS = join(TAURI, 'scripts/headless.sh')
const PORT = Number(process.env.LEARNER_PORT ?? 3029)
const [NGINX_PORT, RECORDER_PORT, DRIVER_PORT, NATIVE_PORT] = [PORT + 1, PORT + 2, PORT + 3, PORT + 4]
const BASE = `http://127.0.0.1:${PORT}`
const WORK = join('/var/tmp/learner-e2e-desktop', `${Date.now()}`)
const PG = `learner-e2e-desktop-${process.pid}`
mkdirSync(WORK, { recursive: true })
/** The real setup program, compiled: the app's hook installer and uploader. */
const SETUP = join(WORK, 'learner-setup')

// ---------------------------------------------------------------- results: checks 1-10, each made of named parts
const NAMES: Record<number, string> = {
  1: 'same machine: approve, deny, expire, approve twice', 2: 'remote, through the shipped nginx', 3: 'pairing again',
  4: 'heartbeat', 5: 'mastery feed', 6: 'transcript upload', 7: 'hook install', 8: 'restart-proof', 9: 'security', 10: 'setup wizard',
}
const WIZARD_ONLY = process.argv.includes('--wizard')
const CHECKS = WIZARD_ONLY ? [10] : Object.keys(NAMES).map(Number)
const parts: { n: number; name: string; ok: boolean; detail: string }[] = []
const log = (line: string) => { console.log(line); appendFileSync(join(WORK, 'e2e.log'), `${line}\n`) }
async function check(n: number, name: string, body: () => Promise<string | void>) {
  const started = Date.now()
  try {
    const detail = (await body()) ?? ''
    parts.push({ n, name, ok: true, detail })
    log(`  PASS ${n} ${name}${detail ? `: ${detail}` : ''} (${((Date.now() - started) / 1000).toFixed(1)} s)`)
  } catch (error) {
    parts.push({ n, name, ok: false, detail: (error as Error).message })
    log(`  FAIL ${n} ${name}: ${(error as Error).message}`)
  }
}
function must(condition: unknown, message: string): asserts condition { if (!condition) throw new Error(message) }

// ---------------------------------------------------------------- HTTP: the API, Better Auth, the device flow
type Reply = { status: number; body: any; setCookie: string[] }
async function http(url: string, init: { method?: string; body?: unknown; headers?: Record<string, string> } = {}): Promise<Reply> {
  const res = await fetch(url, {
    method: init.method ?? (init.body === undefined ? 'GET' : 'POST'),
    headers: { ...(init.body === undefined ? {} : { 'content-type': 'application/json' }), ...init.headers },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  })
  const text = await res.text()
  let body: unknown = text
  try { body = JSON.parse(text) } catch { /* not JSON */ }
  return { status: res.status, body, setCookie: res.headers.getSetCookie() }
}
const rpc = (name: string, input: unknown, headers: Record<string, string>, base = BASE) => http(`${base}/rpc/${name}`, { body: { data: input }, headers })
async function ok(name: string, input: unknown, headers: Record<string, string>, base = BASE) {
  const r = await rpc(name, input, headers, base)
  must(r.status === 200, `${name} -> ${r.status} ${JSON.stringify(r.body).slice(0, 300)}`)
  return r.body
}
const asKey = (key: string) => ({ 'x-api-key': key })

/**
 * A person signed in to the web app: a Better Auth session for `email` and its signed cookie, as a Google sign-in
 * leaves them, minted with the throwaway server's own secret and database (the server has no other sign-in in
 * production: no virtual users, no password).
 */
async function signIn(email: string) {
  // Seeding, so only ever into this run's own container's database.
  must(THROWAWAY_DB && ENV.DATABASE_URL === THROWAWAY_DB, 'sign-in seeding refused: not the run\'s throwaway database')
  const db = createDatabase(ENV.DATABASE_URL!, { max: 1, applicationName: 'e2e-desktop-sign-in' })
  try {
    must((await db.query('SELECT current_database() AS name')).rows[0]?.name === 'learner_e2e', 'sign-in seeding refused: connected to another database')
    const auth = createAuth(db.kysely, { baseUrl: BASE, adminEmails: [], pairingCodeTtlSeconds: 600, endpoints: { web: null } }, ENV.BETTER_AUTH_SECRET!)
    const now = new Date()
    const user = await db.kysely.insertInto('user').values({ id: randomUUID(), name: email, email, emailVerified: true, createdAt: now, updatedAt: now }).returning('id').executeTakeFirstOrThrow()
    const { token } = await (await auth.$context).internalAdapter.createSession(user.id)
    const signed = `${token}.${createHmac('sha256', ENV.BETTER_AUTH_SECRET!).update(token).digest('base64')}`
    return { cookie: `better-auth.session_token=${encodeURIComponent(signed)}`, origin: BASE }
  } finally {
    await db.close()
  }
}
export type Person = Awaited<ReturnType<typeof signIn>>
/** What the web app's approve page does: look the code up (which claims it), then approve or deny it. Returns the decision's reply. */
export async function decide(who: Record<string, string>, userCode: string, action: 'approve' | 'deny' = 'approve') {
  const claim = await rpc('decidePairing', { userCode, action: 'look-up' }, who)
  return claim.status === 200 ? rpc('decidePairing', { userCode, action }, who) : claim
}
async function requestCode(clientId: string, base = BASE) {
  const r = await http(`${base}${DEVICE_AUTH.code}`, { body: { client_id: clientId } })
  must(r.status === 200, `device/code for ${clientId} -> ${r.status} ${JSON.stringify(r.body).slice(0, 200)}`)
  return r.body as { device_code: string; user_code: string; interval: number }
}
const pollToken = (clientId: string, deviceCode: string) => http(`${BASE}${DEVICE_AUTH.token}`, { body: { grant_type: DEVICE_GRANT_TYPE, device_code: deviceCode, client_id: clientId } })
/** The whole device flow as a desktop runs it, approved by `admin`: the device's key. */
async function pairOverHttp(clientId: string): Promise<string> {
  const code = await requestCode(clientId)
  must((await decide(admin, code.user_code)).status === 200, 'approval refused')
  const token = await pollToken(clientId, code.device_code)
  must(token.status === 200, `device/token -> ${token.status} ${token.body?.error}`)
  const bearer = { authorization: `Bearer ${token.body.access_token}` }
  const { apiKey } = await ok('exchangeDeviceSession', { clientId }, bearer)
  await ok('confirmDeviceKey', { clientId }, bearer)
  return apiKey as string
}
const devices = async () => (await ok('getLearnerDesktopStatus', {}, admin)).devices as { clientId: string; liveKeys: number; lastHeartbeatAt: string | null }[]
const device = async (clientId: string) => (await devices()).find((d) => d.clientId === clientId)

// ---------------------------------------------------------------- the app, through tauri-driver
type View = {
  health: string; healthReason: string; pair: string; message: string; userCode: string; verify: string | null
  notes: { runId: string; opened: string; text: string }[]; baseline: string; beats: number; version: string; pairingState: string
  moved: string; uploads: string; hook: string
}
/** The app's own state (`view` in the Rust core), whatever page the window shows. */
const SNAPSHOT = `const done = arguments[arguments.length - 1]; window.__TAURI_INTERNALS__.invoke('view').then((v) => done({
  health: v.health, healthReason: v.healthReason, pair: v.pairState, message: v.pairMessage, userCode: v.userCode ?? '', verify: v.verifyUrl,
  notes: v.notifications.map((n) => ({ runId: n.runId, opened: String(n.opened), text: n.conceptName + ': ' + n.line + (n.quote ? ' · “' + n.quote + '”' : '') })),
  baseline: v.baseline ?? '', beats: v.heartbeats, version: v.endpointsVersion ?? '', pairingState: v.pairingState ?? '', moved: v.moved ?? '',
  uploads: v.uploader, hook: v.hook }), (e) => done({ message: String(e) }))`

export class App {
  readonly home: string
  readonly config: string
  private driver?: ReturnType<typeof spawn>
  private session?: string
  constructor(readonly name: string, readonly env: Record<string, string>) {
    this.home = join(WORK, 'apps', name, 'home')
    this.config = join(WORK, 'apps', name, 'config')
    mkdirSync(this.home, { recursive: true })
    mkdirSync(this.config, { recursive: true })
  }
  private get headlessEnv() {
    return { PATH: process.env.PATH!, HOME: this.home, LEARNER_CONFIG_DIR: this.config, LEARNER_TEST_MODE: '1', LEARNER_SETUP_BIN: SETUP,
      AI_VAULT_DATA: join(this.home, 'ai-vault'), RUST_BACKTRACE: '1', ...this.env }
  }
  /** The driver's log of the current session: the app's stderr lands here. */
  log = ''
  private async wd(method: string, path: string, body?: unknown) {
    const r = await http(`http://127.0.0.1:${DRIVER_PORT}${path}`, { method, body })
    must(r.status === 200, `WebDriver ${method} ${path} -> ${r.status} ${JSON.stringify(r.body?.value?.message ?? r.body).slice(0, 300)}`)
    return r.body.value
  }
  /** Start tauri-driver (the app inherits its environment: `extra` is for this launch only) and open the app. */
  async open(extra: Record<string, string> = {}) {
    // One app at a time holds the driver's port: one a failed check left open is closed first.
    for (const other of apps) if (other !== this && other.driver?.exitCode === null) await other.close()
    this.log = join(WORK, 'apps', this.name, `driver-${Date.now()}.log`)
    const out = Bun.file(this.log).writer()
    this.driver = spawn('bash', [HEADLESS, '/root/.cargo/bin/tauri-driver', '--port', String(DRIVER_PORT), '--native-port', String(NATIVE_PORT),
      '--native-driver', '/usr/bin/WebKitWebDriver'], { env: { ...this.headlessEnv, ...extra }, detached: true, stdio: ['ignore', 'pipe', 'pipe'] })
    this.driver.stdout!.on('data', (c) => out.write(c))
    this.driver.stderr!.on('data', (c) => out.write(c))
    launched.add(this.driver)
    this.driver.on('exit', () => { out.end(); launched.delete(this.driver!) })
    await until('tauri-driver', 30_000, async () => (await fetch(`http://127.0.0.1:${DRIVER_PORT}/status`)).ok)
    const created = await this.wd('POST', '/session', { capabilities: { alwaysMatch: { browserName: 'wry', 'tauri:options': { application: BIN } } } })
    this.session = created.sessionId
    await this.until('the window', 30_000, (v) => v.health !== undefined)
    return this
  }
  view = async () => (await this.wd('POST', `/session/${this.session}/execute/async`, { script: SNAPSHOT, args: [] })) as View
  shoot = async (file: string) => writeFileSync(file, Buffer.from(await this.wd('GET', `/session/${this.session}/screenshot`) as string, 'base64'))
  run = (script: string, ...args: unknown[]) => this.wd('POST', `/session/${this.session}/execute/sync`, { script, args })
  async until(what: string, timeoutMs: number, probe: (v: View) => unknown) {
    let last: View | undefined
    try {
      return await until(`${this.name}: ${what}`, timeoutMs, async () => { last = await this.view(); return probe(last) ? last : undefined })
    } catch (error) {
      throw new Error(`${(error as Error).message} (last: ${JSON.stringify(last && { ...last, notes: last.notes.length })})`)
    }
  }
  /** Ask the app to pair, as its pages do; resolves to the user code the app shows. */
  async pair(apiUrl: string, clientId: string) {
    await this.run(`window.__TAURI_INTERNALS__.invoke('start_pairing', { apiUrl: arguments[0], clientId: arguments[1] })`, apiUrl, clientId)
    return (await this.until('a user code', 60_000, (v) => v.pair === 'waiting' && v.userCode)).userCode
  }
  /** The app this runner's driver started: only its own process tree is searched, never the box's. */
  pid() {
    return this.driver?.pid ? descendants(this.driver.pid).find((pid) => { try { return readlinkSync(`/proc/${pid}/exe`) === BIN } catch { return false } }) : undefined
  }
  /** Quit (or kill the app with `signal`), then stop tauri-driver and its D-Bus session, display and keyring. */
  async close(signal?: NodeJS.Signals) {
    const pid = this.pid()
    if (signal && pid) {
      process.kill(pid, signal)
      await until(`${this.name} to exit`, 20_000, () => !existsSync(`/proc/${pid}`))
    } else if (this.session) {
      await this.wd('DELETE', `/session/${this.session}`).catch(() => {})
    }
    await stop(this.driver, 'SIGKILL')
    reapKeyrings(this.home, new Set())
    this.session = undefined
  }
  /** `learner-desktop key <id>`: the device key the app stored in its Secret Service (never printed). */
  key(clientId: string) {
    const running = keyrings(this.home)
    const r = spawnSync('bash', [HEADLESS, BIN, 'key', clientId], { env: this.headlessEnv })
    reapKeyrings(this.home, running)
    must(r.status === 0, `learner-desktop key ${clientId} exited ${r.status}`)
    return r.stdout.toString().trim()
  }
  /** The hook installer's own `--check`, as Claude Code would run it for this user. */
  hookCheck() {
    const running = keyrings(this.home)
    const r = spawnSync('bash', [HEADLESS, SETUP, 'hook-install', '--check'], { env: this.headlessEnv })
    reapKeyrings(this.home, running)
    return JSON.parse(r.stdout.toString().trim().split('\n').filter((l) => l.startsWith('{')).at(-1) ?? '{}')
  }
}
/** Every live descendant of `root`, from /proc's parent links. */
function descendants(root: number) {
  const children = new Map<number, number[]>()
  for (const entry of readdirSync('/proc')) {
    if (!/^\d+$/.test(entry)) continue
    try {
      const ppid = Number(readFileSync(`/proc/${entry}/stat`, 'utf8').split(') ').at(-1)!.split(' ')[1])
      children.set(ppid, [...children.get(ppid) ?? [], Number(entry)])
    } catch { /* exited */ }
  }
  const found: number[] = []
  for (const queue = [root]; queue.length;) for (const child of children.get(queue.pop()!) ?? []) { found.push(child); queue.push(child) }
  return found
}
/** The gnome-keyring-daemons whose HOME is `home`: they daemonize out of headless.sh's process group. */
function keyrings(home: string) {
  return new Set(spawnSync('pgrep', ['-x', 'gnome-keyring-d']).stdout.toString().split('\n').filter(Boolean).filter((pid) => {
    try { return readFileSync(`/proc/${pid}/environ`, 'latin1').split('\0').includes(`HOME=${home}`) } catch { return false }
  }))
}
/** Stop (SIGTERM: it writes the keyring out) the keyring daemons of `home` but those in `keep` (the running app's). */
function reapKeyrings(home: string, keep: Set<string>) {
  for (const pid of keyrings(home)) if (!keep.has(pid)) try { process.kill(Number(pid), 'SIGTERM') } catch { /* gone */ }
}

// ---------------------------------------------------------------- the stack: postgres, API + worker, nginx, recorder
function docker(...args: string[]) {
  const r = spawnSync('docker', args)
  must(r.status === 0, `docker ${args[0]} -> ${r.status} ${r.stderr.toString().slice(0, 300)}`)
  return r.stdout.toString().trim()
}
/** The host the remote configuration's nginx listens on: a private-range address, as a second machine would see it. */
function privateHost() {
  for (const a of Object.values(networkInterfaces()).flat()) if (a?.family === 'IPv4' && !a.internal && /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(a.address)) return a.address
  throw new Error('no private-range IPv4 address for the remote configuration')
}
const REMOTE_HOST = privateHost()
const REMOTE = `http://${REMOTE_HOST}:${NGINX_PORT}/learner-api`
const RECORDER = `http://127.0.0.1:${RECORDER_PORT}`
function startNginx() {
  const temp = join(WORK, 'nginx')
  mkdirSync(temp, { recursive: true })
  const shipped = readFileSync(join(ROOT, 'deploy/nginx/learner-upstream.conf'), 'utf8')
  must(shipped.includes('127.0.0.1:3010'), 'deploy/nginx/learner-upstream.conf no longer names 127.0.0.1:3010; update the port rewrite')
  writeFileSync(join(temp, 'nginx.conf'), `worker_processes 1;
daemon off;
pid ${temp}/nginx.pid;
error_log ${temp}/error.log;
events { worker_connections 64; }
http {
  access_log off;
  client_body_temp_path ${temp}/body; proxy_temp_path ${temp}/proxy; fastcgi_temp_path ${temp}/fastcgi; uwsgi_temp_path ${temp}/uwsgi; scgi_temp_path ${temp}/scgi;
  ${shipped.replace('127.0.0.1:3010', `127.0.0.1:${PORT}`)}
  server {
    listen ${REMOTE_HOST}:${NGINX_PORT};
    include ${join(ROOT, 'deploy/nginx/learner-api.conf')};
  }
}
`)
  const nginx = spawn('nginx', ['-c', join(temp, 'nginx.conf'), '-p', temp], { detached: true, stdio: 'ignore' })
  launched.add(nginx)
  nginx.on('exit', () => launched.delete(nginx))
  return nginx
}
/** Every request the advertised web and GrowthBook URLs (and, in check 9, a moved API URL) receive. */
const recorded: { path: string; credential: boolean }[] = []
const recorder = Bun.serve({ hostname: '127.0.0.1', port: RECORDER_PORT, fetch(req) {
  recorded.push({ path: new URL(req.url).pathname, credential: req.headers.has('x-api-key') || req.headers.has('authorization') })
  return new Response('not here', { status: 404 })
} })

/** A shipped unit's Environment= and its `bun scripts/pikku.ts` arguments (ExecStart), `${LEARNER_PORT}` resolved. */
function unit(name: 'learner-api' | 'learner-worker') {
  const text = readFileSync(join(ROOT, 'deploy/systemd', `${name}.service`), 'utf8')
  const env = Object.fromEntries([...text.matchAll(/^Environment=([A-Z0-9_]+)=(.*)$/gm)].map((m) => [m[1]!, m[2]!]))
  const exec = /^ExecStart=\S*bun scripts\/pikku\.ts (.+)$/m.exec(text)?.[1]
  must(exec, `${name}.service: ExecStart does not run \`bun scripts/pikku.ts\``)
  return { env, exec, args: exec.replaceAll('${LEARNER_PORT}', String(PORT)).split(/\s+/) }
}
const UNITS = { api: unit('learner-api'), worker: unit('learner-worker') }
const OPERATOR = 'operator@e2e.learner.invalid'
/**
 * The throwaway server's configuration, in place of /etc/learner/*.env: its own database, secret, directories and
 * admin; HOME empty (so every transcript root is); no paid CLI ever runs (`claude`, `codex` and `agy` fail every
 * call), and a CLI child runs in no systemd scope. The units' own Environment= comes first (NODE_ENV=production, LEARNER_ENV=dev).
 */
let ENV: Record<string, string | undefined> = {}
let THROWAWAY_DB = ''
function serverEnv(url: string) {
  const work = join(WORK, 'server')
  for (const dir of ['home', 'uploads', 'attempts', 'runtime']) mkdirSync(join(work, dir), { recursive: true })
  return {
    PATH: process.env.PATH, HOME: join(work, 'home'), DATABASE_URL: url, LEARNER_PORT: String(PORT), LEARNER_BASE_URL: BASE,
    BETTER_AUTH_SECRET: randomBytes(24).toString('hex'), LEARNER_ADMIN_EMAILS: OPERATOR,
    LEARNING_LOCAL_MVP_ENABLED: 'true', LEARNING_LOSSLESS_ARCHIVE_ENABLED: 'true', LEARNING_TRANSCRIPT_ARCHIVE_SCHEDULE_ENABLED: 'true',
    LEARNER_TRANSCRIPT_UPLOAD_ROOT: join(work, 'uploads'), LEARNER_LLM_ATTEMPT_DIR: join(work, 'attempts'), LEARNER_RUNTIME_DIRECTORY: join(work, 'runtime'),
    LEARNER_LLM_CHILD_SCOPE: '', LEARNING_PAUSE_FILE: join(work, 'no-pause'), LEARNER_LANGFUSE_ENV_FILE: join(work, 'no-langfuse.env'),
    LEARNER_POOL_MAX: '6', PIKKU_MAX_CPUS: process.env.PIKKU_MAX_CPUS ?? '2',
    CLAUDE_CLI_BIN: '/bin/false', CODEX_CLI_BIN: '/bin/false', AGY_CLI_BIN: '/bin/false', LEARNING_ANTHROPIC_LOG_ROOT: join(work, 'home/.claude/projects'),
  }
}
let starts = 0
const server: { api?: ReturnType<typeof launch>; worker?: ReturnType<typeof launch> } = {}
/** The API as learner-api.service runs it (codegen at start, as `pikku dev` there does), with `extra`; waits for health. */
async function startApi(extra: Record<string, string>) {
  const a = server.api = launch(UNITS.api.args, { ...UNITS.api.env, ...ENV, ...extra }, join(WORK, 'server', `api-${++starts}.log`))
  await until('API health', 300_000, async () => { if (a.exitCode !== null) throw new Error(`api exited ${a.exitCode}`); return (await fetch(`${BASE}/api/health`)).ok })
}
/** The worker as learner-worker.service runs it; waits until it serves. */
async function startWorker() {
  const w = server.worker = launch(UNITS.worker.args, { ...UNITS.worker.env, ...ENV }, join(WORK, 'server', `worker-${++starts}.log`))
  await until('the worker to start', 120_000, () => { if (w.exitCode !== null) throw new Error(`worker exited ${w.exitCode}`); return /pikku: ready on/.test(w.output()) })
}
let nginx: ReturnType<typeof spawn> | undefined
const apps: App[] = []
let admin: Person
let ciKey = ''

const SAME = { LEARNER_PUBLIC_API_URL: BASE }
const ADVERTISED = { LEARNER_WEB_URL: `${RECORDER}/learner`, LEARNER_GROWTHBOOK_URL: `${RECORDER}/growthbook`, LEARNER_GROWTHBOOK_API_URL: `${RECORDER}/growthbook-api` }
let current: Record<string, string> = SAME
/** Restart the API with `extra` (the worker too when `worker`), each stopped with `signal`. */
async function restart(extra: Record<string, string>, signal: NodeJS.Signals = 'SIGTERM', worker = false) {
  current = extra
  await stop(server.api, signal)
  if (worker) await stop(server.worker, signal)
  await startApi(extra)
  if (worker) await startWorker()
}
const newApp = (name: string, extra: Record<string, string> = {}) => { const app = new App(name, extra); apps.push(app); return app }
const hex8 = () => randomBytes(4).toString('hex')
const sha = (buf: Buffer) => createHash('sha256').update(buf).digest('hex')

async function main() {
  // Setup ----------------------------------------------------------------
  log(`e2e:desktop: app ${TAURI}, work ${WORK}`)
  let t = Date.now()
  for (const args of [['run', '--cwd', 'apps/web', 'build'], ...(WIZARD_ONLY ? [] : [['run', 'build:setup', '--target=bun-linux-x64', `--outfile=${SETUP}`]])]) {
    const r = spawnSync('bun', args, { cwd: ROOT })
    must(r.status === 0, `bun ${args.join(' ')} failed: ${r.stderr.toString().slice(-500)}`)
  }
  const build = spawnSync('nice', ['-n', '19', 'cargo', 'build', '--release', '-j', '6'], { cwd: TAURI, env: { ...process.env, PATH: `${process.env.HOME}/.cargo/bin:${process.env.PATH}` }, stdio: ['ignore', 'pipe', 'pipe'] })
  writeFileSync(join(WORK, 'cargo.log'), Buffer.concat([build.stdout, build.stderr]))
  must(build.status === 0 && existsSync(BIN), `cargo build failed (${join(WORK, 'cargo.log')})`)
  log(`setup: built ${BIN} (${((Date.now() - t) / 1000).toFixed(0)} s)`)

  t = Date.now()
  docker('run', '-d', '--rm', '--name', PG, '-e', 'POSTGRES_USER=learner', '-e', 'POSTGRES_PASSWORD=learner', '-e', 'POSTGRES_DB=learner_e2e', '-p', '127.0.0.1::5432', 'pgvector/pgvector:pg17')
  const dbUrl = `postgres://learner:learner@127.0.0.1:${docker('port', PG, '5432').split('\n')[0]!.split(':').at(-1)}/learner_e2e`
  await until('postgres', 60_000, () => spawnSync('docker', ['exec', PG, 'psql', '-h', '127.0.0.1', '-U', 'learner', '-d', 'learner_e2e', '-c', 'select 1']).status === 0)
  await migrate(dbUrl)
  ENV = serverEnv(THROWAWAY_DB = dbUrl)
  await startApi(SAME)
  await startWorker()
  const mint = spawnSync('bun', ['packages/functions/scripts/mint-api-key.ts', '--ci-mint'], { cwd: ROOT, env: ENV })
  must(mint.status === 0, `mint-api-key --ci-mint exited ${mint.status}`)
  ciKey = mint.stdout.toString().trim()
  admin = await signIn(OPERATOR)
  const other = await signIn('someone@e2e.learner.invalid') // signed in, no admin
  nginx = startNginx()
  log(`setup: throwaway postgres ${PG}, API ${BASE}, worker, nginx ${REMOTE} (${((Date.now() - t) / 1000).toFixed(0)} s)`)

  await wizardChecks({ check: (name, body) => check(10, name, body), newApp, admin, decide, device, base: BASE, work: WORK })
  if (WIZARD_ONLY) return

  // Same machine ----------------------------------------------------------
  log('same machine')
  const same = newApp('e2e-same')
  let earlier = ''
  let sameCode = ''
  await check(1, 'the app shows a code, an admin approves it, the app pairs, pairing state ok', async () => {
    earlier = await pairOverHttp('e2e-same') // the device's earlier pairing, for check 3
    await same.open()
    sameCode = await same.pair(BASE, 'e2e-same')
    must((await decide(admin, sameCode)).status === 200, 'approval refused')
    const v = await same.until('paired, ok, green', 90_000, (v) => v.pair === 'paired' && v.pairingState === 'ok' && v.health === 'green')
    return `code ${sameCode.length} chars, ${v.beats} heartbeat(s), tray green`
  })
  await check(1, 'approving the same code twice mints exactly one key', async () => {
    const again = await decide(admin, sameCode)
    must(again.status >= 400, `second approval -> ${again.status}`)
    const d = await until('the device on the dashboard', 30_000, () => device('e2e-same'))
    must(d.liveKeys === 1, `the device holds ${d.liveKeys} keys`)
    return `second approval ${again.status} (${again.body?.error_description ?? again.body?.message}); 1 live key`
  })
  await check(3, 'pairing again revokes the earlier key: it gets 401', async () => {
    const r = await rpc('getPairingEndpoints', { clientId: 'e2e-same' }, asKey(earlier))
    must(r.status === 401, `earlier key -> ${r.status}`)
    const now = await ok('getPairingEndpoints', { clientId: 'e2e-same' }, asKey(same.key('e2e-same')))
    must(now.device.pairingState === 'ok', `pairing state ${now.device.pairingState}`)
    return 'earlier key 401, the app\'s key 200'
  })
  await check(4, 'heartbeats arrive at the server', async () => {
    const before = (await same.view()).beats
    const v = await same.until('two more heartbeats', 30_000, (v) => v.beats >= before + 2)
    const d = await device('e2e-same')
    must(d?.lastHeartbeatAt && Date.now() - Date.parse(d.lastHeartbeatAt) < 30_000, `last heartbeat on the server: ${d?.lastHeartbeatAt}`)
    return `${v.beats} sent, the server's last ${d.lastHeartbeatAt}`
  })
  await check(7, 'the hook the app installs points at the paired server, and its --check passes', async () => {
    await same.until('the hook wired', 90_000, (v) => /wired into Claude Code/.test(v.hook))
    const config = JSON.parse(readFileSync(join(same.home, '.claude/learning-hook.json'), 'utf8'))
    must(config.serverUrl === BASE, `the hook points at ${config.serverUrl}`)
    const c = same.hookCheck()
    must(c.ok === true && c.server === 'ok', `--check: ${JSON.stringify(c)}`)
    return `serverUrl ${config.serverUrl}, --check ok (server ${c.server})`
  })
  await check(4, 'a new endpointsVersion makes the app fetch getPairingEndpoints again', async () => {
    const held = (await same.view()).version
    await restart({ ...SAME, ...ADVERTISED })
    const v = await same.until('a new endpoints version', 60_000, (v) => v.version && v.version !== held && v.pairingState === 'ok')
    return `${held.slice(0, 8)} -> ${v.version.slice(0, 8)}, pairing state ok`
  })
  await same.close()

  // Mastery feed: a CI test device, approved by the CI minter ---------------------------------------
  const ciId = `ci-e2e-${hex8()}`
  const ci = newApp('ci-device')
  let seeded: { runId: string; conceptId: string; completedAt: string } | undefined
  await check(5, 'a seeded test device shows the one seeded gain with its run, concept and quote', async () => {
    await ci.open()
    const code = await ci.pair(BASE, ciId)
    const created = await ok('createTestDevice', { userCode: code, ttlMinutes: 60 }, asKey(ciKey))
    must(created.clientId === ciId, `createTestDevice approved ${created.clientId}`)
    await ci.until('paired', 60_000, (v) => v.pair === 'paired')
    seeded = await ok('seedMasteryGain', { clientId: ciId }, asKey(ciKey))
    const v = await ci.until('the seeded notification', 60_000, (v) => v.notes.length > 0)
    must(v.notes.length === 1, `${v.notes.length} notifications`)
    const [note] = v.notes
    must(note!.runId === seeded!.runId, `run ${note!.runId}, seeded ${seeded!.runId}`)
    must(note!.text.includes('▲ 50% → 65%') && /“.+”/.test(note!.text), `notification text: ${note!.text}`)
    must(v.baseline.length > 0, 'no baseline line')
    return `"${note!.text.slice(0, 80)}" (run ${seeded!.runId.slice(0, 8)}, concept ${seeded!.conceptId})`
  })
  await check(5, 'opening it records opened once; a replay records nothing new; nothing past the cursor reappears', async () => {
    must(seeded, 'no seeded gain')
    await ci.run(`window.__TAURI_INTERNALS__.invoke('open_notification', { runId: arguments[0] })`, seeded.runId)
    await ci.until('opened', 30_000, (v) => v.notes[0]?.opened === 'true')
    const key = ci.key(ciId)
    const replayedAt = Date.now()
    const first = await ok('recordNotificationFeedback', { runId: seeded.runId, action: 'opened' }, asKey(key))
    const second = await ok('recordNotificationFeedback', { runId: seeded.runId, action: 'opened' }, asKey(key))
    must(first.recorded && first.at === second.at && Date.parse(first.at) < replayedAt, `replays: ${JSON.stringify([first, second])}`)
    const later = await ok('getMasteryNotifications', { since: seeded.completedAt, limit: 20 }, asKey(key))
    must(later.notifications.length === 0, `${later.notifications.length} past the cursor`)
    await ci.close()
    await ci.open()
    const v = await ci.until('the feed after a restart', 30_000, (v) => v.pair === 'paired' && v.beats > 0)
    await sleep(4000) // a feed period: nothing new may appear
    const after = await ci.view()
    must(after.notes.length === 1 && after.notes[0]!.opened === 'true', `after a restart: ${JSON.stringify(after.notes)}`)
    return `opened at ${first.at} (the click), replays keep it; ${v.notes.length} notification after a restart`
  })
  await ci.close()

  await check(3, 'only an admin approves: not another person, a device key or the CI minter', async () => {
    const code = await requestCode('e2e-stranger')
    const byOther = await decide(other, code.user_code)
    must(byOther.status === 403, `other operator (no admin) -> ${byOther.status}`)
    const byCi = await rpc('createTestDevice', { userCode: code.user_code }, asKey(ciKey))
    must(byCi.status === 403, `ci-mint on a real device's code -> ${byCi.status}`)
    for (const [who, key] of [['a device key', same.key('e2e-same')], ['the ci-mint key', ciKey]] as const) for (const action of ['look-up', 'approve', 'deny']) {
      const r = await rpc('decidePairing', { userCode: code.user_code, action }, asKey(key))
      must(r.status === 403, `${who}, ${action} -> ${r.status}`)
    }
    const byKey = await http(`${BASE}/api/auth/device/approve`, { body: { userCode: code.user_code }, headers: asKey(ciKey) })
    must(byKey.status === 403, `an API key on /api/auth/device/approve -> ${byKey.status}`)
    const still = await pollToken('e2e-stranger', code.device_code)
    must(still.body?.error === 'authorization_pending', `the code after the refusals -> ${still.status} ${still.body?.error}`)
    return `non-admin ${byOther.status}, ci-mint ${byCi.status}, device and ci-mint keys 403, an API key on /api/auth ${byKey.status}; the code is still pending`
  })
  await check(3, 'a device session calls nothing but the key exchange and its confirm; it exchanges until confirmed, one key each time', async () => {
    const code = await requestCode('e2e-session')
    must((await decide(admin, code.user_code)).status === 200, 'approval refused')
    const token = await pollToken('e2e-session', code.device_code)
    must(token.status === 200, `device/token -> ${token.status}`)
    const bearer = { authorization: `Bearer ${token.body.access_token}` }
    const refused: string[] = []
    for (const [name, input] of [['getPairingEndpoints', { clientId: 'e2e-session' }], ['getLearnerDesktopStatus', {}], ['recordAppHeartbeat', { clientId: 'e2e-session', appVersion: 'e2e', captureState: 'stopped', outboxDepth: 0, detail: {}, pairing: { apiUrlInUse: BASE } }]] as const) {
      const r = await rpc(name, input, bearer)
      must(r.status === 401 || r.status === 403, `${name} with the device session -> ${r.status}`)
      refused.push(`${name} ${r.status}`)
    }
    const session = await http(`${BASE}/api/auth/get-session`, { headers: bearer })
    must(session.status === 403, `get-session with the device session -> ${session.status}`)
    const lost = await ok('exchangeDeviceSession', { clientId: 'e2e-session' }, bearer)
    const kept = await ok('exchangeDeviceSession', { clientId: 'e2e-session' }, bearer)
    const lostNow = await rpc('getPairingEndpoints', { clientId: 'e2e-session' }, asKey(lost.apiKey))
    must(lostNow.status === 401, `the key a repeated exchange replaced -> ${lostNow.status}`)
    await ok('getPairingEndpoints', { clientId: 'e2e-session' }, asKey(kept.apiKey))
    await ok('confirmDeviceKey', { clientId: 'e2e-session' }, bearer)
    const after = await rpc('exchangeDeviceSession', { clientId: 'e2e-session' }, bearer)
    must(after.status === 401, `an exchange after the confirm -> ${after.status}`)
    return `${refused.join(', ')}, get-session ${session.status}; exchange 200, again 200 (the first key 401), confirm 200, exchange 401`
  })

  const deny = newApp('e2e-deny')
  await check(1, 'deny leaves the app unpaired with a clear message', async () => {
    await deny.open()
    const code = await deny.pair(BASE, 'e2e-deny')
    const denied = await decide(admin, code, 'deny')
    must(denied.status === 200, `deny -> ${denied.status} ${JSON.stringify(denied.body).slice(0, 200)}`)
    const v = await deny.until('denied', 60_000, (v) => v.pair === 'denied')
    must(v.message.length > 10 && v.health === 'red', `message "${v.message}", health ${v.health}`)
    return `"${v.message}"`
  })
  await check(1, 'an expired code leaves the app unpaired with a clear message', async () => {
    await restart({ ...SAME, ...ADVERTISED, LEARNER_PAIRING_CODE_TTL_SECONDS: '10' })
    await deny.pair(BASE, 'e2e-deny')
    const v = await deny.until('expired', 90_000, (v) => v.pair === 'expired')
    must(v.message.length > 10 && v.health === 'red', `message "${v.message}", health ${v.health}`)
    return `"${v.message}"`
  })
  await deny.close()

  // Remote: the shipped nginx in front of the API --------------------------------------------------
  log('remote')
  await restart({ LEARNER_PUBLIC_API_URL: REMOTE, ...ADVERTISED })
  await check(2, 'nginx serves health and the device-authorization endpoints', async () => {
    const health = await http(`${REMOTE}/api/health`)
    must(health.status === 200 && JSON.stringify(Object.keys(health.body).sort()) === JSON.stringify(['contract', 'db', 'ok', 'product', 'role', 'uptime']), `health ${health.status} ${JSON.stringify(health.body)}`)
    must(health.body.product === 'learner-server' && health.body.contract === 1, 'not learner-server contract 1')
    const code = await requestCode('e2e-probe', REMOTE)
    const token = await http(`${REMOTE}${DEVICE_AUTH.token}`, { body: { grant_type: DEVICE_GRANT_TYPE, device_code: code.device_code, client_id: 'e2e-probe' } })
    must(token.status === 400 && token.body.error === 'authorization_pending', `device/token through nginx -> ${token.status} ${token.body?.error}`)
    const readai = await http(`${REMOTE}/webhooks/readai/not-the-token`, { body: {} })
    must(readai.status === 401, `a bad-token Read.ai delivery through nginx -> ${readai.status}`)
    return 'health keys exact; device/code 200, device/token pending; Read.ai bad token 401'
  })
  const remote = newApp('e2e-remote')
  const transcript = join(remote.home, '.claude/projects/e2e-project/session-1.jsonl')
  mkdirSync(join(remote.home, '.claude/projects/e2e-project'), { recursive: true })
  writeFileSync(transcript, Array.from({ length: 50 }, (_, i) => JSON.stringify({ type: 'user', i, message: { role: 'user', content: `e2e line ${i}` } })).join('\n') + '\n')
  await check(2, 'the app pairs through nginx; pairing state ok', async () => {
    await remote.open()
    const code = await remote.pair(REMOTE, 'e2e-remote')
    must((await decide(admin, code)).status === 200, 'approval refused')
    const v = await remote.until('paired, ok, green', 90_000, (v) => v.pair === 'paired' && v.pairingState === 'ok' && v.health === 'green')
    return `${v.beats} heartbeat(s) through ${REMOTE}`
  })
  const uploaded = async (clientId: string, file: string) => {
    const state = await ok('getTranscriptUploadState', { provider: 'claude', clientId, paths: ['e2e-project/session-1.jsonl'] }, admin)
    const local = readFileSync(file)
    return { local: local.length, server: state.files[0]?.size ?? 0, same: state.files[0]?.sha256 === sha(local) }
  }
  await check(6, 'a transcript the app uploads becomes readable through the API', async () => {
    const r = await until('the transcript on the server', 90_000, async () => { const u = await uploaded('e2e-remote', transcript); return u.same && u })
    return `${r.server} bytes, sha256 equal`
  })
  await remote.close()
  await check(2, 'a desktop that reports another URL than the advertised one is in mismatch', async () => {
    await same.open() // pinned to the loopback URL; the server now advertises nginx's
    const v = await same.until('mismatch', 60_000, (v) => v.pairingState === 'mismatch')
    must(v.moved.includes(REMOTE), `#moved: "${v.moved}"`)
    return `pairing state mismatch; the app says: "${v.moved}"`
  })
  await same.close()

  // Restart-proof ------------------------------------------------------------------------------------
  for (const signal of ['SIGKILL', 'SIGTERM'] as const) {
    const clientId = `e2e-crash-${signal.toLowerCase()}`
    const app = newApp(clientId)
    const file = join(app.home, '.claude/projects/e2e-project/session-1.jsonl')
    mkdirSync(join(app.home, '.claude/projects/e2e-project'), { recursive: true })
    await check(8, `${signal} to the app between "key issued" and "key stored": it pairs alone, with no second approval, one key`, async () => {
      // Deterministic: key inserts wait on a table lock until the exchange is in flight; the app's Secret Service is
      // frozen (SIGSTOP) before they go on, so the exchange answers and the store fails (the app retries it); then
      // the app dies holding an issued, unstored key.
      const heldId = `e2e-held-${signal.toLowerCase()}`
      const held = newApp(heldId)
      await held.open()
      const keyring = Number(/headless\.sh: keyring daemon pid (\d+)/.exec(readFileSync(held.log, 'utf8'))?.[1])
      must(keyring > 0, 'headless.sh named no keyring daemon')
      const code = await held.pair(REMOTE, heldId)
      let issued: string[] = []
      const lock = new Client({ connectionString: THROWAWAY_DB })
      await lock.connect()
      try {
        await lock.query('BEGIN')
        await lock.query('LOCK TABLE apikey IN SHARE MODE')
        // The keyring does not answer at first: the approved session is stored on a retry, and must be on disk as well.
        process.kill(keyring, 'SIGSTOP')
        must((await decide(admin, code)).status === 200, 'approval refused')
        await held.until('the session refused by the frozen keyring', 30_000, (v) => v.message.startsWith('could not keep the pairing session'))
        process.kill(keyring, 'SIGCONT')
        await until('the exchange to wait on the key insert', 60_000, async () =>
          (await lock.query(`SELECT 1 FROM pg_locks WHERE relation = 'apikey'::regclass AND NOT granted`)).rowCount)
        process.kill(keyring, 'SIGSTOP')
        await lock.query('COMMIT')
        await until('the issued key', 30_000, async () => (await lock.query(`SELECT 1 FROM apikey k JOIN "user" u ON u.id = k.reference_id WHERE u.email = $1`, [`${heldId}@devices.learner.invalid`])).rowCount)
        issued = (await lock.query(`SELECT k.id FROM apikey k JOIN "user" u ON u.id = k.reference_id WHERE u.email = $1`, [`${heldId}@devices.learner.invalid`])).rows.map((r) => r.id)
      } finally {
        await lock.end()
      }
      try {
        await held.until('the issued key refused by the frozen keyring', 30_000, (v) => v.message.startsWith('could not store the key'))
        process.kill(held.pid()!, signal)
      } finally {
        process.kill(keyring, 'SIGCONT')
      }
      await held.close()
      await held.open()
      const v = await held.until('paired with no click', 90_000, (v) => v.pair === 'paired' && v.health === 'green')
      const d = await until('the device on the dashboard', 30_000, () => device(heldId))
      must(d.liveKeys === 1, `${d.liveKeys} live keys`)
      await ok('getPairingEndpoints', { clientId: heldId }, asKey(held.key(heldId)))
      const db = new Client({ connectionString: THROWAWAY_DB })
      await db.connect()
      const left = (await db.query('SELECT id FROM apikey WHERE id = ANY($1)', [issued]).finally(() => db.end())).rowCount
      must(issued.length === 1 && left === 0, `${issued.length} key(s) issued in the hold, ${left} still live`)
      await held.close()
      return `killed holding an issued, unstored key; paired on relaunch with the one approval; the issued key revoked, 1 live key, the stored key 200 (${v.beats} heartbeat(s))`
    })
    await check(8, `${signal} to the app, API and worker between approval and the key exchange: pairing finishes alone, one key`, async () => {
      await app.open()
      const code = await app.pair(REMOTE, clientId)
      await app.close(signal)
      must((await decide(admin, code)).status === 200, 'approval refused')
      await restart(current, signal, true)
      await app.open()
      const v = await app.until('paired with no click', 120_000, (v) => v.pair === 'paired' && v.health === 'green')
      const d = await until('the device on the dashboard', 30_000, () => device(clientId))
      must(d.liveKeys === 1, `${d.liveKeys} live keys`)
      return `paired, tray green, 1 live key (${v.beats} heartbeat(s))`
    })
    await check(8, `${signal} to the app, API and worker during an upload: nothing lost, nothing doubled, tray green again`, async () => {
      // A growing transcript: the uploader sends what is there, the kill lands while lines are still being added.
      const line = (i: number) => JSON.stringify({ type: 'assistant', i, message: { role: 'assistant', content: 'x'.repeat(2000) } }) + '\n'
      for (let i = 0; i < 400; i++) appendFileSync(file, line(i))
      await until('the upload to start', 60_000, async () => (await uploaded(clientId, file)).server > 0)
      for (let i = 400; i < 800; i++) appendFileSync(file, line(i))
      const mid = await uploaded(clientId, file)
      await app.close(signal)
      await stop(server.api, signal)
      await stop(server.worker, signal)
      for (let i = 800; i < 1200; i++) appendFileSync(file, line(i))
      await startApi(current)
      await startWorker()
      await app.open()
      const r = await until('the whole transcript on the server', 120_000, async () => { const u = await uploaded(clientId, file); return u.same && u })
      await app.until('green', 60_000, (v) => v.health === 'green')
      return `killed at ${mid.server}/${mid.local} bytes; now ${r.server} bytes, sha256 equal; tray green`
    })
    await check(8, `${signal} to the app, API and worker during heartbeats: they resume, tray green again`, async () => {
      const before = await app.until('a heartbeat', 30_000, (v) => v.beats > 0)
      await app.until('the next heartbeat', 30_000, (v) => v.beats > before.beats)
      await app.close(signal)
      await stop(server.api, signal)
      await stop(server.worker, signal)
      const killedAt = Date.now()
      await startApi(current)
      await startWorker()
      await app.open()
      await app.until('heartbeats again, green', 60_000, (v) => v.beats >= 2 && v.health === 'green' && v.pairingState === 'ok')
      const d = await device(clientId)
      must(d?.lastHeartbeatAt && Date.parse(d.lastHeartbeatAt) > killedAt, `the server's last heartbeat ${d?.lastHeartbeatAt}`)
      must(d.liveKeys === 1, `${d.liveKeys} live keys`)
      return `the server's last heartbeat ${d.lastHeartbeatAt}, 1 live key`
    })
    await app.close()
  }

  // Security ---------------------------------------------------------------------------------------
  await check(9, 'the device key only ever goes to the pinned URL', async () => {
    await restart({ LEARNER_PUBLIC_API_URL: `${RECORDER}/learner-api`, ...ADVERTISED })
    await remote.open()
    const before = await remote.until('the moved API noticed', 60_000, (v) => v.moved.includes(RECORDER))
    await remote.until('two more heartbeats to the pinned URL', 30_000, (v) => v.beats >= before.beats + 2)
    const leaked = recorded.filter((r) => r.credential)
    must(leaked.length === 0, `the advertised URLs received a credential: ${leaked.map((r) => r.path).join(', ')}`)
    return `the app keeps ${REMOTE} while the server advertises ${RECORDER}; ${recorded.length} request(s) to advertised URLs, none with a credential`
  })
  await remote.close()
  await check(9, 'teardown revokes every test device, and the revoke is verified through the API', async () => {
    const key = ci.key(ciId)
    must((await ok('revokeTestDevice', { clientId: ciId }, asKey(ciKey))).revoked === true, 'revoke answered false')
    const after = await rpc('getPairingEndpoints', { clientId: ciId }, asKey(key))
    must(after.status === 401, `the revoked key -> ${after.status}`)
    must((await ok('revokeTestDevice', { clientId: ciId }, asKey(ciKey))).revoked === false, 'a second revoke found a live row')
    must((await rpc('seedMasteryGain', { clientId: ciId }, asKey(ciKey))).status === 404, 'the revoked device can still be seeded')
    return 'revoked; its key 401; a second revoke finds nothing live; seeding it 404'
  })
  await check(9, 'the shipped units run `pikku dev` with NODE_ENV=production and no virtual-user opt-in', async () => {
    for (const [name, u] of Object.entries(UNITS)) {
      must(u.env.NODE_ENV === 'production', `${name}: NODE_ENV=${u.env.NODE_ENV ?? '(unset)'}`)
      must(!('PIKKU_ALLOW_VIRTUAL_USER_SIGN_IN' in u.env) && !/PIKKU_ALLOW_VIRTUAL_USER_SIGN_IN/.test(readFileSync(join(ROOT, 'deploy/systemd', `learner-${name}.service`), 'utf8')), `${name}: the opt-in is set`)
      must(u.args[0] === 'dev', `${name}: ExecStart runs \`pikku ${u.args[0]}\``)
    }
    return `api: ${UNITS.api.exec}; worker: ${UNITS.worker.exec}`
  })
  await check(9, 'the API, started as the unit starts it, refuses every virtual-user sign-in', async () => {
    const refused: string[] = []
    for (const [path, body] of [['/api/auth/sign-in/switch-virtual-user', { id: 'operator' }], ['/api/auth/sign-in/virtual-user', { statement: 'unsigned' }]] as const) {
      const r = await http(`${BASE}${path}`, { body, headers: { origin: BASE } })
      must(r.status !== 200 && r.setCookie.length === 0, `${path} -> ${r.status}, ${r.setCookie.length} cookie(s)`)
      refused.push(`${path.split('/').at(-1)} ${r.status}`)
    }
    return `${refused.join(', ')}; no session cookie`
  })
  await check(9, 'through the shipped nginx, /api/auth is closed but for device code and token', async () => {
    const code = await requestCode('e2e-probe-9', REMOTE)
    const blocked: string[] = []
    for (const [path, method] of [['/api/auth/get-session', 'GET'], [`/api/auth/device?user_code=${code.user_code}`, 'GET'], ['/api/auth/device/approve', 'POST'],
      ['/api/auth/device/deny', 'POST'], ['/api/auth/sign-in/switch-virtual-user', 'POST'], ['/api/auth/sign-in/virtual-user', 'POST'], ['/api/auth/api-key/create', 'POST'],] as const) {
      const viaNginx = await http(`${REMOTE}${path}`, { method, ...(method === 'POST' ? { body: {} } : {}) })
      must(viaNginx.status === 404 && typeof viaNginx.body === 'string' && viaNginx.body.includes('nginx'), `${method} ${path} through nginx -> ${viaNginx.status}`)
      blocked.push(path.split('?')[0]!)
    }
    return `nginx 404 for ${blocked.join(', ')}`
  })
}

killOnInterrupt(() => { spawnSync('docker', ['rm', '-f', PG]) })
let fatal: string | undefined
try {
  await main()
} catch (error) {
  fatal = (error as Error).message
  log(`FAIL setup: ${fatal}`)
} finally {
  for (const app of apps) await app.close().catch(() => {})
  await stop(server.worker)
  await stop(server.api)
  await stop(nginx)
  recorder.stop(true)
  spawnSync('docker', ['rm', '-f', PG])
}
log('\ne2e:desktop')
for (const n of CHECKS) {
  const mine = parts.filter((p) => p.n === n)
  const pass = mine.length > 0 && mine.every((p) => p.ok) && !fatal
  log(`${pass ? 'PASS' : 'FAIL'} ${n}. ${NAMES[n]} (${mine.filter((p) => p.ok).length}/${mine.length})`)
}
const passed = !fatal && parts.length > 0 && CHECKS.every((n) => parts.some((p) => p.n === n) && parts.filter((p) => p.n === n).every((p) => p.ok))
if (passed) rmSync(WORK, { recursive: true, force: true })
else log(`logs: ${WORK}`)
process.exit(passed ? 0 : 1)
