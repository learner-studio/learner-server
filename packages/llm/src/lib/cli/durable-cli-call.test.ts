import { afterAll, beforeEach, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DURABLE_PID, readDurableResult, runDurableCliCall, WRAPPER_COMMAND, wrapperAlive, wrapperArgv } from './durable-cli-call.js'
import { fakeCli, spawnCrashable, until } from './testing/crash-harness.js'

// A durable CLI call outlives the process waiting for it (restart-safety.md): the fake codex child is slow and
// counts its (paid) invocations, and the "worker" is a separate process the test kills mid-call.
const root = mkdtempSync(join(tmpdir(), 'durable-cli-'))
const cli = fakeCli(root, 'durable', '{"grade":3}', 0)
Object.assign(process.env, cli.env)
afterAll(() => rmSync(root, { recursive: true, force: true }))
let n = 0
let dir = ''
beforeEach(() => { dir = join(root, `call-${++n}`); rmSync(cli.env.FAKE_CODEX_COUNT, { force: true }) })
const calls = cli.calls
const request = { agentId: 'codex', prompt: 'grade this', timeoutSec: 60 }
const pidOf = () => Number(readFileSync(join(dir, DURABLE_PID), 'utf8'))
const driver = () => spawnCrashable([process.execPath, join(import.meta.dir, 'testing', 'durable-driver.ts'), dir], { env: process.env })

test('a finished call is adopted from disk: the CLI is not run again', async () => {
  process.env.FAKE_CODEX_SLEEP_MS = '0'
  const first = await runDurableCliCall(dir, request, { pollMs: 20, log: () => {} })
  expect(first.stdout).toContain('{"grade":3}')
  const again = await runDurableCliCall(dir, request, { pollMs: 20, log: () => {} })
  expect(again.stdout).toBe(first.stdout)
  expect([first.adopted, again.adopted]).toEqual([false, true]) // the owner traces the adopted one as such
  expect(calls()).toBe(1)
})

for (const signal of ['SIGKILL', 'SIGTERM'] as const) {
  test(`the worker is killed (${signal}) mid-call: the CLI child keeps running and the restarted worker waits for its result, paying once`, async () => {
    process.env.FAKE_CODEX_SLEEP_MS = '1500'
    const worker = driver()
    await until(() => calls() === 1, 10_000, 'the paid call') // the child is in its (paid) call
    await worker.stop(signal)
    expect(wrapperAlive(dir)).toBe(true)
    expect(readDurableResult(dir)).toBeNull()
    const restarted = await runDurableCliCall(dir, request, { pollMs: 20, log: () => {} })
    expect(restarted.stdout).toContain('{"grade":3}')
    expect(restarted.adopted).toBe(true) // waited for, not started here
    expect(calls()).toBe(1)
    // Gone (or a zombie awaiting its reaper, which wrapperAlive counts as gone): nothing keeps running.
    await until(() => !wrapperAlive(dir), 10_000, 'the wrapper to go')
  })
}

test('the child dies too (no result, no live wrapper): the call is started again', async () => {
  process.env.FAKE_CODEX_SLEEP_MS = '1500'
  const worker = driver()
  await until(() => calls() === 1, 10_000, 'the paid call')
  await worker.stop('SIGKILL')
  process.kill(-pidOf(), 'SIGKILL') // the whole detached group: wrapper and CLI child
  await until(() => !wrapperAlive(dir), 10_000, 'the wrapper to go')
  process.env.FAKE_CODEX_SLEEP_MS = '0'
  const again = await runDurableCliCall(dir, request, { pollMs: 20, log: () => {} })
  expect(again.stdout).toContain('{"grade":3}')
  expect(calls()).toBe(2)
})

test('a waiter whose wrapper dies without a result fails retryable, never hangs', async () => {
  process.env.FAKE_CODEX_SLEEP_MS = '3000'
  const waiting = runDurableCliCall(dir, request, { pollMs: 20, log: () => {} })
  await until(() => existsSync(join(dir, DURABLE_PID)) && calls() === 1, 10_000, 'the paid call')
  process.kill(-pidOf(), 'SIGKILL')
  await expect(waiting).rejects.toMatchObject({ type: 'cli_agent.wrapper_died', retryable: true })
})

test('a result made for a different request (a reload changed the prompt or model) is not adopted: the call runs anew', async () => {
  process.env.FAKE_CODEX_SLEEP_MS = '0'
  await runDurableCliCall(dir, request, { pollMs: 20, log: () => {} })
  await runDurableCliCall(dir, { ...request, prompt: 'grade this, v2' }, { pollMs: 20, log: () => {} })
  expect(calls()).toBe(2)
  expect(JSON.parse(readFileSync(join(dir, 'request.json'), 'utf8')).prompt).toBe('grade this, v2')
})

test('a takeover inside the start grace (the first wrapper not yet running) waits for it: one wrapper, one paid call', async () => {
  process.env.FAKE_CODEX_SLEEP_MS = '1500'
  const first = runDurableCliCall(dir, request, { pollMs: 20, log: () => {} })
  const second = runDurableCliCall(dir, request, { pollMs: 20, log: () => {} }) // same tick: the wrapper has not booted
  expect((await second).stdout).toBe((await first).stdout)
  expect(calls()).toBe(1)
})

test('the CLI child alone is killed by a signal (a control-group stop reached it first): no failed result, the waiter sees a dead wrapper', async () => {
  process.env.FAKE_CODEX_SLEEP_MS = '3000'
  const waiting = runDurableCliCall(dir, request, { pollMs: 20, log: () => {} })
  await until(() => existsSync(join(dir, DURABLE_PID)) && calls() === 1, 10_000, 'the paid call')
  const child = Number(Bun.spawnSync(['pgrep', '-P', String(pidOf())]).stdout.toString().trim().split('\n')[0])
  process.kill(child, 'SIGTERM')
  await expect(waiting).rejects.toMatchObject({ type: 'cli_agent.wrapper_died' })
  expect(readDurableResult(dir)).toBeNull()
})

test('a recorded pid that now belongs to another program is not the wrapper', () => {
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, DURABLE_PID), String(process.pid))
  expect(wrapperAlive(dir)).toBe(false)
})

test('a CLI that crashes on its own (SIGSEGV) is recorded as failed, not re-run as unknown', async () => {
  process.env.FAKE_CODEX_SLEEP_MS = '3000'
  const waiting = runDurableCliCall(dir, request, { pollMs: 20, log: () => {} })
  await until(() => existsSync(join(dir, DURABLE_PID)) && calls() === 1, 10_000, 'the paid call')
  process.kill(Number(Bun.spawnSync(['pgrep', '-P', String(pidOf())]).stdout.toString().trim().split('\n')[0]), 'SIGSEGV')
  await expect(waiting).rejects.toMatchObject({ type: 'cli_agent.nonzero_exit' })
  expect(readDurableResult(dir)).toMatchObject({ ok: false })
})

test('a durable call\'s generation is admitted before the call returns (a stop after the receipt loses none); both CLI paths carry Pikku\'s trace id', async () => {
  process.env.FAKE_CODEX_SLEEP_MS = '0'
  const { registerTelemetryOutbox } = await import('../llm/learning-experiment-langfuse-transport.js')
  const { callLLM } = await import('../llm/llm-service.js')
  const { withCliTelemetry } = await import('./cli-telemetry.js')
  const admitted: string[] = []
  // A slow outbox insert: the call must wait for it (the caller records the receipt and discards the call next).
  const traced: unknown[] = []
  registerTelemetryOutbox({ enqueue: async (w: any) => {
    await new Promise((r) => setTimeout(r, 200)); admitted.push(w.payload.path)
    const attrs = w.payload.body.resourceSpans[0].scopeSpans[0].spans[0].attributes
    traced.push(JSON.parse(attrs.find((a: any) => a.key === 'langfuse.observation.metadata').value.stringValue).pikkuTraceId)
    return { id: 'x', state: 'queued' }
  }, flush: async () => {} } as any)
  try {
    await withCliTelemetry({ label: 'stepFn', jobId: 'run-1', traceId: 'trace-1' }, async () => {
      await callLLM('grade this', { backend: 'codex', model: 'gpt-5.4', durable: { lost: false, next: () => dir } })
      expect(admitted).toEqual(['/api/public/otel/v1/traces'])
      await callLLM('grade this', { backend: 'codex', model: 'gpt-5.4' }) // not durable: the CLI sink, joined to the scope
    }, () => undefined)
    // Both paths join the generation to Pikku's trace.
    expect(traced).toEqual(['trace-1', 'trace-1'])
  } finally { registerTelemetryOutbox(undefined) }
})

test('the wrapper is bun + the .ts file in a checkout, and the binary itself where no .ts ships (the release)', () => {
  expect(wrapperArgv('/d')).toEqual([process.execPath, join(import.meta.dir, 'durable-cli-wrapper.ts'), '/d'])
  expect(wrapperArgv('/d', '/$bunfs/root/durable-cli-wrapper.ts')).toEqual([process.execPath, WRAPPER_COMMAND, '/d'])
})
