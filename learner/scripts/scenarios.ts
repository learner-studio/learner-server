// Learner's scenarios (packages/functions/test/scenarios) against a running server: an API (`pikku dev`, virtual-user
// sign-in on) and a worker, both on DATABASE_URL, then `pikku scenario run local`. Every assertion goes through the API.
//
//   DATABASE_URL=postgres://…/<throwaway> bun learner/scripts/scenarios.ts [--flows a,b] [--features f] [--crash tag,…] [--no-crash]
//
// --flows / --features run only those, with no crash proof unless --crash names the crash tags to run.
//
// DATABASE_URL must be a throwaway database (it is migrated, and the scenarios write to it): never the live `learner`,
// `learner_test` or `learner_sim`. LEARNER_PORT (default 3019) is the API's port; the dev API holds 3010.
//
// Every scenario runs once on a healthy stack. Then the crash proof, per entry of CRASHES and per signal: the worker (or
// the API) is started holding mid-step, after an effect and before what records it, that entry's scenarios (its tag)
// start their run, and this script kills it (SIGKILL, then SIGTERM) when the hold is logged and starts a new one. A
// scenario passes only if its run then completes with one effect, over the API.
//
// Every service is the app's own; only what leaves the process is faked: no paid CLI runs (ENV), and a crash case may put
// a TCP hop between the API and Postgres (dbHold).
import { mkdirSync, rmSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { connect, createServer, type AddressInfo } from 'node:net'
import { join } from 'node:path'
import { migrate } from './migrate.js'
import { pikkuArgv } from './pikku.js'
import { PLATFORM_SERVICES, ROOT, killOnInterrupt, launch, stop, until } from './stack.js'

const DOMAIN = 'scenario.learner.invalid'

/**
 * A TCP hop to Postgres for the API that holds the decision write of a lost-reply turn (its session id starts
 * `scenario-lost-reply-`, learner.steps.ts): `before` it reaches the database, so the API dies with nothing decided, or
 * `after` it ran, so it commits and its reply never comes back. Every other statement passes.
 */
function dbHold(target: string, fate: 'before' | 'after') {
  const db = new URL(target)
  let held = false
  const server = createServer((client) => {
    const upstream = connect(Number(db.port || 5432), db.hostname)
    let sent = ''
    let reply = ''
    let mine = false
    client.on('data', (chunk) => {
      sent += chunk.toString('latin1')
      if (!mine && sent.includes('SET injected') && sent.includes('scenario-lost-reply-')) { mine = true; if (fate === 'before') held = true }
      if (!(mine && fate === 'before')) upstream.write(chunk)
    })
    upstream.on('data', (chunk) => {
      sent = ''
      if (!(mine && fate === 'after')) return client.write(chunk)
      // Committed: its row count, then ReadyForQuery (Z, length 5, idle).
      reply += chunk.toString('latin1')
      if (reply.includes('UPDATE 1') && reply.includes('Z\x00\x00\x00\x05I')) held = true
    })
    for (const [a, b] of [[client, upstream], [upstream, client]] as const) { a.on('error', () => b.destroy()); a.on('close', () => b.destroy()) }
  }).listen(0, '127.0.0.1')
  return { url: () => Object.assign(new URL(target), { port: String((server.address() as AddressInfo).port) }).toString(), held: () => held, close: () => server.close() }
}

/**
 * The crash cases: the scenario tag, the process killed, how it is started to hold mid-way (after an effect, before
 * what records it or replies) and how that shows, and what else must hold.
 */
type Hold = { env: Record<string, string>; held: (out: string) => boolean; close?: () => void }
type Crash = { tag: string; victim: 'worker' | 'api'; hold: () => Hold; check: (out: string, killed: Set<number>) => string | undefined }
const pausedAfter = (step: string) => (): Hold => ({ env: { LEARNER_FAULT_PAUSE_AFTER_STEP_RPC: `${step}:600000` }, held: (out) => /workflow-step-pause/.test(out) })
const heldDecision = (fate: 'before' | 'after') => (): Hold => { const hop = dbHold(url!, fate); return { env: { DATABASE_URL: hop.url() }, held: hop.held, close: hop.close } }
const retried = (out: string) => /"attempts":([2-9]|\d\d+),"replayed":true/.test(out) ? undefined : 'the submit was not retried after the API died mid-way'
const CRASHES: Crash[] = [
  // The probe returns the pid its identity step ran on: the step that paused must have run again, on the new worker.
  { tag: 'crash-probe', victim: 'worker', hold: pausedAfter('learningWorkerIdentityStep'), check: (out, killed) => {
    const ranOn = Number(/→ \{"before":\{"pid":(\d+)/.exec(out)?.[1])
    return Number.isInteger(ranOn) && !killed.has(ranOn) ? undefined : `the probe reports pid ${ranOn}, a killed worker's`
  } },
  // The run ends compensated only if the new worker ran the handler step the killed one held unrecorded.
  { tag: 'crash-handler', victim: 'worker', hold: pausedAfter('prepareLearningCliVectorE2EStep:compensate'), check: () => undefined },
  // The API dies with the feedback stored and the decision not (before) or committed and unanswered (after).
  { tag: 'crash-submit-before', victim: 'api', hold: heldDecision('before'), check: retried },
  { tag: 'crash-submit-after', victim: 'api', hold: heldDecision('after'), check: retried },
]

const args = process.argv.slice(2)
const flag = (name: string) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined }
const PORT = Number(process.env.LEARNER_PORT ?? 3019)
const BASE = `http://127.0.0.1:${PORT}`
const url = process.env.DATABASE_URL
const database = url ? new URL(url).pathname.slice(1) : ''
if (!url || ['learner', 'learner_test', 'learner_sim', 'habits'].includes(database)) {
  console.error(`scenarios: DATABASE_URL must name a throwaway database (got ${database || 'none'})`)
  process.exit(2)
}
if (await fetch(`${BASE}/api/health`).then(() => true, () => false)) {
  console.error(`scenarios: something already serves ${BASE}; set LEARNER_PORT to a free port`)
  process.exit(2)
}

const WORK = join('/var/tmp/learner-scenarios', `${Date.now()}`)
for (const dir of ['home', 'uploads', 'attempts', 'runtime']) mkdirSync(join(WORK, dir), { recursive: true })
// The server's whole configuration: nothing from /etc/learner. HOME is empty, so every transcript root is.
const ENV: Record<string, string | undefined> = {
  PATH: process.env.PATH, HOME: join(WORK, 'home'), DATABASE_URL: url, LEARNER_PORT: String(PORT), LEARNER_BASE_URL: BASE,
  BETTER_AUTH_SECRET: randomBytes(24).toString('hex'), LEARNER_ADMIN_EMAILS: `operator@${DOMAIN},otheroperator@${DOMAIN}`,
  LEARNING_LOCAL_MVP_ENABLED: 'true', LEARNING_LOSSLESS_ARCHIVE_ENABLED: 'true', LEARNING_TRANSCRIPT_ARCHIVE_SCHEDULE_ENABLED: 'true',
  LEARNER_TRANSCRIPT_UPLOAD_ROOT: join(WORK, 'uploads'), LEARNER_LLM_ATTEMPT_DIR: join(WORK, 'attempts'), LEARNER_RUNTIME_DIRECTORY: join(WORK, 'runtime'),
  LEARNING_PAUSE_FILE: join(WORK, 'no-pause'), LEARNER_LANGFUSE_ENV_FILE: join(WORK, 'no-langfuse.env'), LEARNER_ATTEMPT_POLL_MS: '100',
  LEARNER_POOL_MAX: '6', LEARNER_BOSS_POOL_MAX: '3', PIKKU_MAX_CPUS: process.env.PIKKU_MAX_CPUS ?? '2',
  // No paid CLI ever runs here: `claude` and `codex` fail every call.
  CLAUDE_CLI_BIN: '/bin/false', CODEX_CLI_BIN: '/bin/false', AGY_CLI_BIN: '/bin/false', LEARNING_ANTHROPIC_LOG_ROOT: join(WORK, 'home/.claude/projects'),
}

let worker: ReturnType<typeof launch> | undefined
let workers = 0
let api: ReturnType<typeof launch> | undefined
let apis = 0
const startApi = async (extra: Record<string, string> = {}) => {
  api = launch(['dev', '--no-watch', '--no-hmr', '--no-frontends', '--port', String(PORT), '--platform-services', PLATFORM_SERVICES],
    { ...ENV, LEARNER_RUNTIME_ROLE: 'api', ...extra }, join(WORK, `api-${++apis}.log`))
  const a = api
  await until('API health', 300_000, async () => { if (a.exitCode !== null) throw new Error(`api exited ${a.exitCode}`); return (await fetch(`${BASE}/api/health`)).ok })
  return a
}
const startWorker = async (extra: Record<string, string> = {}) => {
  worker = launch(['dev', '--serve-only', '--no-watch', '--port', '0', '--platform-services', PLATFORM_SERVICES],
    { ...ENV, LEARNER_RUNTIME_ROLE: 'learning-worker', ...extra }, join(WORK, `worker-${++workers}.log`))
  const w = worker
  await until('the worker to start', 120_000, () => { if (w.exitCode !== null) throw new Error(`worker exited ${w.exitCode}`); return /pikku: ready on/.test(w.output()) })
  return w
}

/** `pikku scenario run local` with `filters`; resolves to its exit code and output. */
const runScenarios = (filters: string[]) => {
  const proc = Bun.spawn(['bun', ...pikkuArgv(['scenario', 'run', 'local', '--api-url', BASE, ...filters])], { cwd: ROOT, env: { ...process.env, PIKKU_INSPECTOR: 'go' }, stdout: 'pipe', stderr: 'pipe' })
  return Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]).then(([code, out, err]) => {
    process.stdout.write(out)
    if (code !== 0) process.stdout.write(err.slice(-4000))
    return { code, out }
  })
}

killOnInterrupt()
const outcomes: { name: string; ok: boolean }[] = []
try {
  await migrate(url)
  await startApi()
  await startWorker()

  const only = [...(flag('--flows') ? ['--flows', flag('--flows')!] : []), ...(flag('--features') ? ['--features', flag('--features')!] : [])]
  const plain = await runScenarios(only)
  outcomes.push({ name: 'scenarios', ok: plain.code === 0 })

  const crashes = flag('--crash')?.split(',') ?? (only.length || args.includes('--no-crash') ? [] : CRASHES.map((c) => c.tag))
  for (const crash of CRASHES.filter((c) => crashes.includes(c.tag))) for (const signal of ['SIGKILL', 'SIGTERM'] as const) {
    // A victim that holds the step after its effect, before what records it, for 10 minutes.
    const start = crash.victim === 'api' ? startApi : startWorker
    await stop(crash.victim === 'api' ? api : worker)
    const hold = crash.hold()
    const victim = await start(hold.env)
    const run = runScenarios(['--tags', crash.tag])
    await until(`${crash.tag}: the ${crash.victim} to hold mid-step`, 180_000, () => hold.held(victim.output()))
    const killed = new Set(Bun.spawnSync(['ps', '-o', 'pid=', '-g', String(victim.pid)]).stdout.toString().split('\n').map(Number).filter(Boolean))
    await stop(victim, signal)
    hold.close?.()
    console.log(`crash ${crash.tag}: ${signal} to the ${crash.victim} (pids ${[...killed].join(', ')}) mid-step; starting a new one`)
    await start()
    const crashed = await run
    const failed = crashed.code === 0 ? crash.check(crashed.out, killed) : undefined
    if (failed) console.log(`FAIL ${crash.tag} ${signal}: ${failed}`)
    outcomes.push({ name: `${crash.tag} ${signal}`, ok: crashed.code === 0 && !failed })
  }
} catch (error) {
  console.log(`FAIL stack: ${(error as Error).message} (logs: ${WORK})`)
  outcomes.push({ name: 'stack', ok: false })
} finally {
  await stop(worker)
  await stop(api)
}
for (const o of outcomes) console.log(`${o.ok ? 'ok  ' : 'FAIL'} ${o.name}`)
const ok = outcomes.length > 0 && outcomes.every((o) => o.ok)
if (ok) rmSync(WORK, { recursive: true, force: true })
else console.log(`logs: ${WORK}`)
process.exit(ok ? 0 : 1)
