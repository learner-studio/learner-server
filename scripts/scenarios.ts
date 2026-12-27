// Learner's scenarios (packages/functions/test/scenarios) against a running server: an API (`pikku dev`, virtual-user
// sign-in on) and a worker, both on DATABASE_URL, then `pikku scenario run local`. Every assertion goes through the API.
//
//   DATABASE_URL=postgres://…/<throwaway> bun scripts/scenarios.ts [--flows a,b] [--features f] [--crash tag,…] [--no-crash] [--lanes n]
//
// --flows / --features run only those, with no crash proof unless --crash names the crash cases to run (a tag, or
// `tag:SIGKILL` for one signal; `stall-check` names the stall check's phase).
//
// DATABASE_URL must be a throwaway database (it is migrated, and the scenarios write to it): never the live `learner`,
// `learner_test` or `learner_sim`. LEARNER_PORT (default 3019) is the API's port; the dev API holds 3010.
//
// The crash cases run in --lanes lanes at once (default 4; 1 for none), each a stack of its own: lane n serves
// LEARNER_PORT + n - 1 on a copy of the migrated database (`<name>_lane<n>_test`, made from it as a template and
// dropped at the end, so the role needs CREATEDB and a `postgres` database to connect to). About 25 connections a lane.
//
// Its servers hold a workflow step for 15 s, not 60 s (PIKKU_WORKFLOW_STEP_LEASE_MS, renewed every 5 s as any lease
// is at a third of its length; docs/upstream/pikku-workflow-lease-configurable.md), and sweep for lost work every 3 s
// (LEARNER_WORKFLOW_RECOVERY_MS), so a killed worker's step is taken back in seconds. Production sets neither.
//
// Every scenario runs once on a healthy stack. Then the crash proof, per entry of CRASHES and per signal: the worker (or
// the API) is started holding mid-step, after an effect and before what records it, that entry's scenarios (its tag)
// start their run, and this script kills it (SIGKILL, then SIGTERM) when the hold is logged and starts a new one. A
// scenario passes only if its run then completes with one effect, over the API. A case that fails, by its check or by
// an exception, is reported and the next one runs on a live stack. Last, the stall check's owners are seeded (reactive
// grading on for both operators), its scenario reads each owner's check, and the rows are removed.
//
// Every service is the app's own; only what leaves the process is faked: no paid CLI runs (ENV), a grading case's worker
// runs a fake slow `codex` that counts its calls (fakeCli), and a crash case may put a TCP hop between the API and
// Postgres (dbHold). A grading or stall case's run is seeded and started by seed.fixture.ts, which also checks what
// the API does not show; its scenario reads the run ids from LEARNER_SCENARIO_RUNS. (startLearningConceptAssessment
// needs vector-turn evidence of the session user's, and runLearningDriftPanel starts once a week, so a second signal's
// case would read `existing: true`.)
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { generateKeyPairSync, randomBytes } from 'node:crypto'
import { connect, createServer, type AddressInfo } from 'node:net'
import { join } from 'node:path'
import { Client } from 'pg'
import { fakeCli } from '../packages/llm/src/lib/cli/testing/crash-harness.js'
import { fixtureModelDirectory } from '../packages/core/src/lib/learning/embedding-model.fixture.js'
import type { Seeded } from '../packages/functions/test/scenarios/seed.fixture.js'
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
 * The crash cases: the scenario tag, the process killed (with the signals, both by default), and how it is started
 * to hold mid-way (after an effect, before what records it or replies): how that shows, the env of the process that
 * replaces it, the runs the scenario reads, the CLI process group killed with it, and what else must hold.
 */
type Hold = { env: Record<string, string>; held: (out: string) => boolean; close?: () => void; after?: Record<string, string>; runs?: Record<string, string>
  group?: { pidFile: string; when: 'before' | 'after' }; check?: (out: string, killed: Set<number>, next: string) => string | undefined }
const SIGNALS = ['SIGKILL', 'SIGTERM'] as const
type Crash = { tag: string; victim: 'worker' | 'api'; signals?: (typeof SIGNALS[number])[]; hold: () => Hold }
const pausedAfter = (step: string, check?: Hold['check']) => (): Hold => ({ env: { LEARNER_FAULT_PAUSE_AFTER_STEP_RPC: `${step}:600000` }, held: (out) => /workflow-step-pause/.test(out), check })
const heldDecision = (fate: 'before' | 'after') => (): Hold => {
  const hop = dbHold(url!, fate)
  return { env: { DATABASE_URL: hop.url() }, held: hop.held, close: hop.close,
    check: (out) => /"attempts":([2-9]|\d\d+),"replayed":true/.test(out) ? undefined : 'the submit was not retried after the API died mid-way' }
}
/** seed.fixture.ts with the server's environment (its own runtime directory): what it printed after `seeded` or `failed`. */
const fixture = (args: string[]) => {
  const proc = Bun.spawnSync(['bun', join(ROOT, 'packages/functions/test/scenarios/seed.fixture.ts'), ...args],
    { cwd: ROOT, env: { ...ENV, LEARNER_RUNTIME_ROLE: 'api', LEARNER_RUNTIME_DIRECTORY: join(WORK, 'seed-runtime') } })
  const out = proc.stdout.toString()
  return { ok: proc.exitCode === 0, out: /^seeded (.*)$/m.exec(out)?.[1] ?? out.slice(out.lastIndexOf('failed ')).slice(-3000), err: proc.stderr.toString().slice(-2000) }
}
const seed = (kind: 'assessment' | 'drift' | 'episode' | 'index' | 'profile' | 'stability' | 'stall'): Seeded => {
  const r = fixture(['seed', kind])
  if (!r.ok) throw new Error(`seeding ${kind} failed: ${r.out}\n${r.err}`)
  return JSON.parse(r.out)
}
/**
 * A grading case: its run seeded and started, the worker on a fake `codex` answering after `sleepMs` (300 ms on the
 * replacing worker), held once the fake has been called `heldAt` times; then seed.fixture.ts's `check`.
 */
const graded = (kind: 'assessment' | 'drift' | 'episode' | 'profile' | 'stability', check: string, o: { sleepMs: number; heldAt?: number; group?: 'before' | 'after'; metered?: boolean }) => (): Hold => {
  const s = seed(kind)
  const fake = (ms: number) => fakeCli(WORK, s.fake!.name, s.fake!.answer, ms, o.metered ? { LEARNER_METERED_BACKENDS: 'codex' } : {})
  return { env: fake(o.sleepMs).env, after: fake(300).env, runs: s.runs, held: () => fake(0).calls() >= (o.heldAt ?? 1),
    group: o.group && { pidFile: s.wrapperPid!, when: o.group },
    check: (_out, _killed, next) => {
      writeFileSync(join(WORK, 'next.log'), next)
      const r = fixture(['check', check, JSON.stringify(s), String(fake(0).calls()), join(WORK, 'next.log')])
      return r.ok ? undefined : `${r.out}\n${r.err}`
    } }
}
/** The index case: a conversation archived and its index run started, the worker held after an embed step's commit; then seed.fixture.ts's `check`. */
const indexed = (): Hold => {
  const s = seed('index')
  return { ...pausedAfter('embedLearningIndexStep')(), runs: s.runs, check: (_out, _killed, next) => {
    writeFileSync(join(WORK, 'next.log'), next)
    const r = fixture(['check', 'index', JSON.stringify(s), '0', join(WORK, 'next.log')])
    return r.ok ? undefined : `${r.out}\n${r.err}`
  } }
}
const CRASHES: Crash[] = [
  // The probe returns the pid its identity step ran on: the step that paused must have run again, on the new worker.
  { tag: 'crash-probe', victim: 'worker', hold: pausedAfter('learningWorkerIdentityStep', (out, killed) => {
    const ranOn = Number(/→ \{"before":\{"pid":(\d+)/.exec(out)?.[1])
    return Number.isInteger(ranOn) && !killed.has(ranOn) ? undefined : `the probe reports pid ${ranOn}, a killed worker's`
  }) },
  // The embed step's vectors were committed and the step not recorded: it runs again and every chunk still has one vector.
  { tag: 'crash-index', victim: 'worker', hold: indexed },
  // The candidates were replaced and the step not recorded: it runs again and leaves the same one row.
  { tag: 'crash-topics', victim: 'worker', hold: pausedAfter('writeLearningTopicCandidatesStep') },
  // The purge's first step paused with its deletes committed and unrecorded: the new worker runs it again and removes nothing more.
  { tag: 'crash-purge', victim: 'worker', hold: pausedAfter('purgeUserLiveDataStep') },
  // The API dies with the feedback stored and the decision not (before) or committed and unanswered (after).
  { tag: 'crash-submit-before', victim: 'api', hold: heldDecision('before') },
  { tag: 'crash-submit-after', victim: 'api', hold: heldDecision('after') },
  // A drift regrade killed with the worker: its CLI child lives on and its result is adopted.
  { tag: 'crash-regrade', victim: 'worker', hold: graded('drift', 'regrade', { sleepMs: 2_500 }) },
  // An episode's steering judgment killed with the worker: the live call's result is adopted, one judgment stored.
  { tag: 'crash-episode', victim: 'worker', hold: graded('episode', 'episode', { sleepMs: 2_500 }) },
  // The stability check's first repeat judgment killed with the worker: three repeats of the one panel episode, once each.
  { tag: 'crash-stability', victim: 'worker', hold: graded('stability', 'stability', { sleepMs: 2_500 }) },
  // A learner profile's one model call killed with the worker: adopted or handed over, one revision published.
  { tag: 'crash-profile', victim: 'worker', hold: graded('profile', 'profile', { sleepMs: 2_500 }) },
  // Replicate grading: the main call adopted after a SIGKILL, the replicate handed over on a SIGTERM, a control-group
  // stop (the CLI child too) runs the free call again, and a metered backend's killed call is never repeated.
  { tag: 'crash-grading', victim: 'worker', signals: ['SIGKILL'], hold: graded('assessment', 'adopt', { sleepMs: 2_500 }) },
  { tag: 'crash-replicate', victim: 'worker', signals: ['SIGTERM'], hold: graded('assessment', 'handover', { sleepMs: 2_500, heldAt: 2 }) },
  { tag: 'crash-grading-group', victim: 'worker', hold: graded('assessment', 'rerun', { sleepMs: 6_000, group: 'before' }) },
  { tag: 'crash-metered', victim: 'worker', signals: ['SIGKILL'], hold: graded('assessment', 'metered', { sleepMs: 2_500, group: 'after', metered: true }) },
]

const args = process.argv.slice(2)
const flag = (name: string) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined }
const PORT = Number(process.env.LEARNER_PORT ?? 3019)
const BASE = `http://127.0.0.1:${PORT}`
const url = process.env.DATABASE_URL
// One plain spelling only, the name taken literally: pg, pg-boss and Pikku each parse a URL their own way (escapes, dot
// segments, PGDATABASE when no name is given), so any other form could open a database this did not check.
const database = url?.match(/^postgres(?:ql)?:\/\/[^/?#\\\s]+\/(\w+)$/)?.[1] ?? ''
if (!url || !database.endsWith('_test') || database === 'learner_test') {
  console.error(`scenarios: DATABASE_URL must name a throwaway database (got ${database || 'none'})`)
  process.exit(2)
}
if (await fetch(`${BASE}/api/health`).then(() => true, () => false)) {
  console.error(`scenarios: something already serves ${BASE}; set LEARNER_PORT to a free port`)
  process.exit(2)
}


const only = [...(flag('--flows') ? ['--flows', flag('--flows')!] : []), ...(flag('--features') ? ['--features', flag('--features')!] : [])]
// The crash cases to run, each `tag:SIGNAL` (a tag alone names its signals), and `stall-check`.
const crashes = (flag('--crash')?.split(',').filter(Boolean) ?? (only.length || args.includes('--no-crash') ? [] : [...CRASHES.map((c) => c.tag), 'stall-check']))
  .flatMap((name) => { const crash = CRASHES.find((c) => c.tag === name); return crash ? (crash.signals ?? SIGNALS).map((signal) => `${name}:${signal}`) : [name] })
const started = Date.now()
const seconds = (since: number) => `${Math.round((Date.now() - since) / 1000)} s`

// The lanes: the crash cases dealt out in turn, each lane this script again (`--lane`) with a stack of its own on the
// next port and a copy of the migrated database, dropped after. The first lane has DATABASE_URL and the plain run,
// which counts as its first case.
const lanes = args.includes('--lane') ? 1 : Math.max(1, Math.min(Number(flag('--lanes') ?? 4), crashes.length))
if (lanes > 1) {
  await migrate(url)
  const migrated = seconds(started)
  const copies = Array.from({ length: lanes - 1 }, (_, i) => `${database.slice(0, -5)}_lane${i + 1}_test`)
  const admin = new Client({ connectionString: url.replace(/\w+$/, 'postgres') })
  await admin.connect()
  let failed: string[] = []
  const summary: string[][] = []
  try {
    for (const copy of copies) {
      await admin.query(`DROP DATABASE IF EXISTS ${copy} WITH (FORCE)`)
      await admin.query(`CREATE DATABASE ${copy} TEMPLATE ${database}`)
    }
    // One sign-in key for every lane's server and runner: `pikku dev` would each write the checkout's first one.
    const VIRTUAL_USER_SIGNING_KEY = generateKeyPairSync('ed25519').privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64')
    const procs = Array.from({ length: lanes }, (_, i) => Bun.spawn(
      ['bun', import.meta.path, '--lane', ...(i ? ['--no-plain'] : only), '--crash', crashes.filter((_, n) => (n + 1) % lanes === i).join(',')],
      { env: { ...process.env, VIRTUAL_USER_SIGNING_KEY, LEARNER_PORT: String(PORT + i), DATABASE_URL: i ? url.replace(/\w+$/, copies[i - 1]!) : url }, stdout: 'pipe', stderr: 'inherit' }))
    killOnInterrupt(() => { for (const proc of procs) proc.kill() })
    await Promise.all(procs.map(async (proc, i) => {
      let out = ''
      const text = new TextDecoder()
      await proc.stdout.pipeTo(new WritableStream({ write(chunk) { out += text.decode(chunk, { stream: true }); process.stdout.write(chunk) } }))
      const results = out.match(/^(ok  |FAIL) .* \(\d+ s\)$/gm) ?? []
      summary[i] = results.map((line) => `${line}  [lane ${i + 1}]`)
      if (await proc.exited !== 0) failed.push(`lane ${i + 1} (port ${PORT + i}) exited ${proc.exitCode}`)
    }))
  } catch (error) {
    failed = [(error as Error).message]
  } finally {
    for (const copy of copies) await admin.query(`DROP DATABASE IF EXISTS ${copy} WITH (FORCE)`).catch((error) => console.log(`scenarios: ${copy} was not dropped: ${(error as Error).message}`))
    await admin.end()
  }
  console.log(`\n${summary.flat().join('\n')}`)
  for (const line of failed) console.log(`FAIL ${line}`)
  console.log(`scenarios: ${lanes} lanes in ${seconds(started)} (migrate ${migrated})`)
  process.exit(failed.length ? 1 : 0)
}

const WORK = join('/var/tmp/learner-scenarios', `${Date.now()}-${PORT}`)
for (const dir of ['home', 'uploads', 'attempts', 'runtime']) mkdirSync(join(WORK, dir), { recursive: true })
// The embedding model is a fixture file (the words the index case archives), read by the real runtime.
fixtureModelDirectory(join(WORK, 'embedding-model'), ['scenario', 'question', 'answer', 'about', 'tide', 'tables', '.', '1', '2'])
// The server's whole configuration: nothing from /etc/learner. HOME is empty, so every transcript root is.
const ENV: Record<string, string | undefined> = {
  PATH: process.env.PATH, HOME: join(WORK, 'home'), DATABASE_URL: url, LEARNER_PORT: String(PORT), LEARNER_BASE_URL: BASE,
  BETTER_AUTH_SECRET: randomBytes(24).toString('hex'), LEARNER_ADMIN_EMAILS: `operator@${DOMAIN},otheroperator@${DOMAIN},leaver@${DOMAIN}`,
  LEARNING_LOCAL_MVP_ENABLED: 'true', LEARNING_LOSSLESS_ARCHIVE_ENABLED: 'true',
  LEARNING_SEMANTIC_INDEX_ENABLED: 'true', LEARNER_EMBEDDING_MODEL_DIR: join(WORK, 'embedding-model'),
  LEARNER_TRANSCRIPT_UPLOAD_ROOT: join(WORK, 'uploads'), LEARNER_LLM_ATTEMPT_DIR: join(WORK, 'attempts'), LEARNER_RUNTIME_DIRECTORY: join(WORK, 'runtime'),
  LEARNING_PAUSE_FILE: join(WORK, 'no-pause'), LEARNER_LANGFUSE_ENV_FILE: join(WORK, 'no-langfuse.env'), LEARNER_ATTEMPT_POLL_MS: '100',
  LEARNER_POOL_MAX: '6', LEARNER_BOSS_POOL_MAX: '3', PIKKU_MAX_CPUS: process.env.PIKKU_MAX_CPUS ?? '2',
  PIKKU_WORKFLOW_STEP_LEASE_MS: process.env.PIKKU_WORKFLOW_STEP_LEASE_MS ?? '15000', LEARNER_WORKFLOW_RECOVERY_MS: process.env.LEARNER_WORKFLOW_RECOVERY_MS ?? '3000',
  // No paid CLI ever runs here: `claude` and `codex` fail every call.
  VIRTUAL_USER_SIGNING_KEY: process.env.VIRTUAL_USER_SIGNING_KEY,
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

/** `pikku scenario run local` with `filters`, the seeded `runs` named to it: `done`, its exit code and output; `kill`. */
const runScenarios = (filters: string[], runs: Record<string, string> = {}) => {
  const proc = Bun.spawn(['bun', ...pikkuArgv(['scenario', 'run', 'local', '--api-url', BASE, ...filters])],
    { cwd: ROOT, env: { ...process.env, PIKKU_INSPECTOR: 'go', LEARNER_SCENARIO_RUNS: JSON.stringify(runs) }, stdout: 'pipe', stderr: 'pipe' })
  const done = Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]).then(([code, out, err]) => {
    process.stdout.write(out)
    if (code !== 0) process.stdout.write(err.slice(-4000))
    return { code, out }
  })
  return { done, kill: () => proc.kill('SIGKILL') }
}
/** One case: `body` passes, or its failure (a check's or an exception) is reported; then nothing of it is left running. */
const runCase = async (name: string, body: (cleanup: (fn: () => unknown) => void) => Promise<string | undefined>) => {
  const began = Date.now()
  const cleanups: (() => unknown)[] = []
  let failed: string | undefined
  try {
    failed = await body((fn) => cleanups.push(fn))
  } catch (error) {
    failed = (error as Error).message
  } finally {
    for (const fn of cleanups.reverse()) await Promise.resolve().then(fn).catch(() => {})
    // The next case needs a live stack: a victim that never came back is started again.
    const down = (c?: ReturnType<typeof launch>) => !c || c.exitCode !== null || c.signalCode !== null
    if (down(api)) await startApi()
    if (down(worker)) await startWorker()
  }
  if (failed) console.log(`FAIL ${name}: ${failed}`)
  outcomes.push({ name: `${name} (${seconds(began)})`, ok: !failed })
}

killOnInterrupt()
const outcomes: { name: string; ok: boolean }[] = []
try {
  if (!args.includes('--lane')) await migrate(url)
  await startApi()
  await startWorker()
  outcomes.push({ name: `stack up (${seconds(started)})`, ok: true })

  // The grading cases need a worker on the fake model: only their crash cases run them.
  if (!args.includes('--no-plain')) await runCase('scenarios', async () => (await runScenarios([...only, '--exclude-tags', 'graded,stall-check']).done).code === 0 ? undefined : 'a scenario failed')

  for (const crash of CRASHES) for (const signal of SIGNALS.filter((s) => crashes.includes(`${crash.tag}:${s}`))) {
    await runCase(`${crash.tag} ${signal}`, async (cleanup) => {
      // A victim that holds the step after its effect, before what records it, for 10 minutes.
      const start = crash.victim === 'api' ? startApi : startWorker
      await stop(crash.victim === 'api' ? api : worker)
      const hold = crash.hold()
      if (hold.close) cleanup(hold.close)
      const victim = await start(hold.env)
      const run = runScenarios(['--tags', crash.tag], hold.runs)
      cleanup(run.kill)
      await until(`${crash.tag}: the ${crash.victim} to hold mid-step`, 180_000, () => hold.held(victim.output()))
      const killed = new Set(Bun.spawnSync(['ps', '-o', 'pid=', '-g', String(victim.pid)]).stdout.toString().split('\n').map(Number).filter(Boolean))
      const killGroup = () => process.kill(-Number(readFileSync(hold.group!.pidFile, 'utf8')), signal)
      if (hold.group?.when === 'before') killGroup()
      await stop(victim, signal)
      if (hold.group?.when === 'after') killGroup()
      console.log(`crash ${crash.tag}: ${signal} to the ${crash.victim}${hold.group ? ' and its CLI child' : ''} (pids ${[...killed].join(', ')}) mid-step; starting a new one`)
      const next = await start(hold.after)
      const crashed = await run.done
      return crashed.code === 0 ? hold.check?.(crashed.out, killed, next.output()) : 'its scenario failed'
    })
  }
  // After the crash cases: the owners' reactive rows would reach them.
  if (crashes.includes('stall-check')) await runCase('stall-check', async (cleanup) => {
    cleanup(() => { const r = fixture(['clean', 'stall']); if (!r.ok) console.log(`stall-check: clean failed: ${r.err}`) })
    return (await runScenarios(['--tags', 'stall-check'], seed('stall').runs).done).code === 0 ? undefined : 'its scenario failed'
  })
} catch (error) {
  console.log(`FAIL stack: ${(error as Error).message} (logs: ${WORK})`)
  outcomes.push({ name: `stack (${seconds(started)})`, ok: false })
} finally {
  await stop(worker)
  await stop(api)
}
for (const o of outcomes) console.log(`${o.ok ? 'ok  ' : 'FAIL'} ${o.name}`)
const ok = outcomes.length > 0 && outcomes.every((o) => o.ok)
if (ok) rmSync(WORK, { recursive: true, force: true })
else console.log(`logs: ${WORK}`)
process.exit(ok ? 0 : 1)
