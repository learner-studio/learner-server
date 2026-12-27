/**
 * A second, blank Learner server on this Linux machine, for the release candidate app (Learner RC, docs/mac-release.md)
 * to pair with: the candidate is tried on empty data and cannot reach the real server's.
 *
 *   bun run rc:server up [--public-url URL] [--port N] [--admin-email EMAIL]   build this checkout's release, install and start it
 *   bun run rc:server reset          stop, drop and recreate ONLY its database, empty its files, start: blank again
 *   bun run rc:server status         units, health, what its database holds
 *   bun run rc:server down           stop it; the database and the files stay
 *   bun run rc:server approve CODE   let the device that shows CODE pair (the candidate has no browser sign-in)
 *
 * It runs what ships: the release binary (scripts/release.ts), both roles, on a migrated database. Everything it has is
 * its own: /opt/learner-rc, the Postgres role and database `learner_rc`, /etc/learner/rc.env and rc-agent-key.env,
 * /var/lib/learner-rc, /run/learner-rc and the units learner-rc-api and learner-rc-worker (deploy/systemd). Schedules
 * are off, the model CLIs are /bin/false and its home is empty, so it reads no transcript of this machine and spends nothing.
 * No secret is printed or put in an argument list.
 */
import { randomBytes } from 'node:crypto'
import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { createLearnerClient, RpcError, type RpcName } from '@learner/contract'
import { active, alone, envFile, ETC, mergeEnv, portFree, sqlOk, systemctl, text, unitPath, until, writeSecret } from './components/host.js'
import { partIds } from './components/index.js'
import { render } from './install.js'
import { buildRelease, type Target, versionIn } from './release.js'
import { healthy, settings } from './server-install.js'
import { read, sh } from './steps.js'

const ROOT = join(import.meta.dir, '..')
const DB = 'learner_rc', OPT = '/opt/learner-rc', STATE = '/var/lib/learner-rc', BEAT = '/run/learner-rc/runtime/learning-worker.json'
const ENV = `${ETC}/rc.env`, KEY_FILE = `${ETC}/rc-agent-key.env`, NGINX = `${ETC}/rc-nginx.conf`
const UNITS = ['learner-rc-api', 'learner-rc-worker'] as const
/** The one database this program may create, migrate or drop: `learner_rc`, as the role `learner_rc`, on this machine's Postgres. */
const OURS = new RegExp(`^postgres://${DB}:[0-9a-f]+@127\\.0\\.0\\.1:5432/${DB}$`)

/** The candidate's database URL, or a refusal: nothing here acts on a database of any other name. */
export function candidateUrl(url: string | undefined): string {
  if (!url) throw new Error(`${ENV} has no DATABASE_URL: run \`bun run rc:server up\` first`)
  if (!OURS.test(url)) throw new Error(`refused: ${ENV} names the database \`${url.split('/').pop()?.split('?')[0]}\`, and this command only ever touches \`${DB}\` on this machine. Nothing was changed.`)
  return url
}

/** nginx's machine routes for the candidate: the shipped deploy/nginx/learner-api.conf, under the public URL's path and on its port. */
export function nginxRoutes(publicUrl: string, port: number): string | undefined {
  const shipped = render({ port, apiUrl: publicUrl }).files['nginx/learner-api.conf']?.[0]
  if (!shipped) return undefined // loopback: no proxy in front
  const prefix = new URL(publicUrl).pathname.replace(/\/+$/, '')
  if (!prefix || prefix === '/learner-api') throw new Error(`--public-url needs a path of its own, as in https://<host>/learner-rc-api (got ${publicUrl})`)
  const routes = shipped.replaceAll('/learner-api/', `${prefix}/`).replaceAll('http://learner_api/', `http://127.0.0.1:${port}/`)
  if (routes.includes('http://learner_api') || !routes.includes(`location = ${prefix}/api/health`)) throw new Error('deploy/nginx/learner-api.conf no longer has the shape this rewrite expects')
  return routes
}

const url = () => candidateUrl(envFile(ENV).DATABASE_URL)
const port = () => envFile(ENV).LEARNER_PORT!
const stop = async () => { if (UNITS.some(active)) await systemctl('stop', ...UNITS) }

function database() {
  const { password } = new URL(url())
  // A connection limit on the role: this machine has run out of Postgres connections with several stacks up.
  sqlOk(`${sqlOk(`SELECT 1 FROM pg_roles WHERE rolname = '${DB}'`) ? 'ALTER' : 'CREATE'} ROLE ${DB} LOGIN CONNECTION LIMIT 24 PASSWORD '${password}';`)
  if (!sqlOk(`SELECT 1 FROM pg_database WHERE datname = '${DB}'`)) sqlOk(`CREATE DATABASE ${DB} OWNER ${DB} ENCODING 'UTF8' TEMPLATE template0;`)
  sqlOk('CREATE EXTENSION IF NOT EXISTS vector', DB)
}

function migrate() {
  const done = read(alone(join(OPT, 'learner'), 'db', 'migrate'), { env: { DATABASE_URL: url() }, cwd: OPT })
  if (done.code !== 0) throw new Error(`the migration failed:\n${done.out}\n${done.err}`)
  console.log(done.out.split('\n').at(-1))
}

async function start() {
  for (const unit of UNITS) copyFileSync(join(ROOT, 'deploy/systemd', `${unit}.service`), unitPath(unit))
  await systemctl('daemon-reload')
  await systemctl('enable', '--quiet', ...UNITS)
  await systemctl('reset-failed', ...UNITS)
  await systemctl('restart', UNITS[0])
  await until(UNITS[0], () => healthy(port()))
  const since = Date.now()
  await systemctl('restart', UNITS[1])
  await until(UNITS[1], () => { try { return Date.parse(JSON.parse(readFileSync(BEAT, 'utf8')).observedAt) > since } catch { return false } })
}

const admin = () => createLearnerClient({ baseUrl: `http://127.0.0.1:${port()}`, apiKey: envFile(KEY_FILE).LEARNER_API_KEY })
/** The admin's key, in a root-only file: minted when there is none, or when a new database no longer knows it. */
async function adminKey() {
  const known = envFile(KEY_FILE).LEARNER_API_KEY && await admin()('getLearnerDesktopStatus' as RpcName, {}, { validate: false })
    .then(() => true, (e: unknown) => { if (e instanceof RpcError && e.status < 500) return false; throw e })
  if (known) return
  const env = envFile(ENV)
  await sh(['bun', 'packages/functions/scripts/mint-api-key.ts', env.LEARNER_ADMIN_EMAILS!.split(',')[0]!, '--out', KEY_FILE, '--force'], { cwd: ROOT, env })
}

async function up(flags: { port?: number; publicUrl?: string; adminEmail?: string }) {
  const current = envFile(ENV)
  const wantedPort = flags.port ?? Number(current.LEARNER_PORT ?? 3012)
  if (!(active(UNITS[0]) && current.LEARNER_PORT === String(wantedPort)) && !(await portFree(wantedPort))) throw new Error(`port ${wantedPort} is taken by another program (ss -ltnp 'sport = :${wantedPort}' names it): choose another --port`)
  const release = await buildRelease(`bun-linux-${process.arch}` as Target)

  mkdirSync(ETC, { recursive: true, mode: 0o755 })
  // The file first: a run cut short after it finds the password there and finishes with it.
  if (!current.DATABASE_URL) writeSecret(ENV, mergeEnv(text(ENV), { DATABASE_URL: `postgres://${DB}:${randomBytes(24).toString('hex')}@127.0.0.1:5432/${DB}` }))
  database()
  const defaults: Record<string, string> = { CLAUDE_CLI_BIN: '/bin/false', CODEX_CLI_BIN: '/bin/false', AGY_CLI_BIN: '/bin/false', LEARNER_POOL_MAX: '4' }
  const wanted: Record<string, string> = {
    ...Object.fromEntries(Object.entries(defaults).filter(([key]) => !current[key])),
    // The installer's own settings, with no component beside the server (GrowthBook, the embedding model) and schedules off.
    ...settings({ adminEmail: flags.adminEmail ?? current.LEARNER_ADMIN_EMAILS ?? 'admin@rc.learner.invalid', port: wantedPort, apiUrl: flags.publicUrl, schedules: false, without: partIds }, current, `${STATE}/home`),
    LEARNER_REVISION: versionIn(release)!,
  }
  const routes = nginxRoutes(wanted.LEARNER_PUBLIC_API_URL!, wantedPort)
  writeSecret(ENV, mergeEnv(text(ENV), wanted))
  if (routes) writeFileSync(NGINX, routes, { mode: 0o644 })

  await stop()
  rmSync(`${OPT}.tmp`, { recursive: true, force: true })
  cpSync(release, `${OPT}.tmp`, { recursive: true })
  await sh(['chmod', '-R', 'u=rwX,go=rX', `${OPT}.tmp`])
  rmSync(OPT, { recursive: true, force: true })
  renameSync(`${OPT}.tmp`, OPT)
  migrate()
  await start()
  await adminKey()
  if (routes) console.log(`nginx is yours to change: include ${NGINX} in the TLS server block of ${new URL(wanted.LEARNER_PUBLIC_API_URL!).host}, then nginx -t && systemctl reload nginx.`)
}

async function reset() {
  url() // refuses before anything stops
  if (!versionIn(OPT)) throw new Error(`no candidate is installed in ${OPT}: run \`bun run rc:server up\` first`)
  await stop()
  sqlOk(`DROP DATABASE IF EXISTS ${DB} WITH (FORCE);`)
  database()
  rmSync(STATE, { recursive: true, force: true }) // uploads and attempt files; the units make the directory again
  migrate()
  await start()
  await adminKey()
}

/** Every table of the candidate's database that holds a row, with its count. */
const rows = () => sqlOk(`SELECT coalesce(string_agg(t || '=' || n, ' ' ORDER BY t), 'none') FROM (
  SELECT tablename t, (xpath('/row/c/text()', query_to_xml(format('SELECT count(*) AS c FROM public.%I', tablename), false, true, '')))[1]::text::bigint n
  FROM pg_tables WHERE schemaname = 'public') counted WHERE n > 0`, DB)

async function status() {
  const env = envFile(ENV)
  if (!env.DATABASE_URL) return console.log(`no candidate here (${ENV} is absent): bun run rc:server up`)
  console.log([
    `release   ${versionIn(OPT) ?? 'none'} in ${OPT}`,
    ...UNITS.map((unit) => `unit      ${unit}: ${active(unit) ? 'active' : 'not running'}`),
    `api       127.0.0.1:${env.LEARNER_PORT}, ${await healthy(env.LEARNER_PORT!) ? 'healthy' : 'NOT healthy'}; clients use ${env.LEARNER_PUBLIC_API_URL}`,
    `database  ${DB}; tables with rows: ${sqlOk(`SELECT 1 FROM pg_database WHERE datname = '${DB}'`) ? rows() : 'no database'}`,
  ].join('\n'))
}

/** As the installer's `approve` (scripts/server-install.ts), with the candidate's port and key. */
async function approve(userCode: string) {
  const found = await admin()('decidePairing', { userCode, action: 'look-up' })
  if (found.status !== 'pending') throw new Error(`this code was already ${found.status}`)
  await admin()('decidePairing', { userCode, action: 'approve' })
  console.log(`approved ${found.client_id}`)
}

if (import.meta.main) {
  const { values, positionals: [command, code] } = parseArgs({ allowPositionals: true, options: { port: { type: 'string' }, 'public-url': { type: 'string' }, 'admin-email': { type: 'string' } } })
  const usage = 'usage: bun run rc:server up [--public-url URL] [--port N] [--admin-email EMAIL] | reset | status | down | approve CODE'
  try {
    if (process.platform !== 'linux' || !existsSync('/run/systemd/system') || process.getuid?.() !== 0) throw new Error('the candidate server runs on Linux under systemd; run this there as root')
    if (command === 'up') await up({ port: values.port ? Number(values.port) : undefined, publicUrl: values['public-url'], adminEmail: values['admin-email'] })
    else if (command === 'reset') await reset()
    else if (command === 'down') await systemctl('disable', '--quiet', '--now', ...UNITS.filter((unit) => existsSync(unitPath(unit))))
    else if (command === 'approve' && code) await approve(code)
    else if (command !== 'status') throw new Error(usage)
    if (command !== 'approve') await status()
  } catch (error) { console.error(`rc-server: ${(error as Error).message}`); process.exit(1) }
}
