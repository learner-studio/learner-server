// A Learner server process as the units run it, in its own process group so a stop reaches what the launcher starts.
// Shared by the runtime gate (gate.ts), the scenario runner (scenarios.ts) and the desktop e2e (e2e-desktop.ts).
import { spawn, type ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { pikkuArgv } from './pikku.js'

export const ROOT = join(import.meta.dir, '..')
export const PLATFORM_SERVICES = './packages/functions/src/platform-services.ts'
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/** Every process launched and not yet exited; an interrupted caller kills these. */
const launched = new Set<ChildProcess>()

/** `pikku <args>` from learner/ with `env` (PIKKU_INSPECTOR=go added), its output appended to `log`. */
export function launch(args: string[], env: Record<string, string | undefined>, log: string): ChildProcess & { output: () => string } {
  const out = Bun.file(log).writer()
  let text = ''
  const child = spawn('bun', pikkuArgv(args), { cwd: ROOT, detached: true, stdio: ['ignore', 'pipe', 'pipe'], env: { ...env, PIKKU_INSPECTOR: 'go' } })
  const take = (chunk: Buffer) => { out.write(chunk); text += chunk.toString() }
  child.stdout!.on('data', take)
  child.stderr!.on('data', take)
  launched.add(child)
  child.on('exit', () => { out.end(); launched.delete(child) })
  return Object.assign(child, { output: () => text })
}

/** Signal the process group and wait for it to exit (SIGKILL after 15 s). */
export async function stop(child: ChildProcess | undefined, signal: NodeJS.Signals = 'SIGTERM') {
  if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return
  const exited = new Promise((r) => child.once('exit', r))
  try { process.kill(-child.pid, signal) } catch { return }
  await Promise.race([exited, sleep(15_000).then(() => { try { process.kill(-child.pid!, 'SIGKILL') } catch { /* gone */ } })])
}

/** On SIGINT/SIGTERM/SIGHUP: kill every launched group, run `then`, exit 130. */
export function killOnInterrupt(then: () => void = () => {}) {
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.on(signal, () => {
    for (const child of launched) try { process.kill(-child.pid!, 'SIGKILL') } catch { /* gone */ }
    then()
    process.exit(130)
  })
}

export async function until<T>(what: string, timeoutMs: number, probe: () => Promise<T | undefined | null | false> | T | undefined | null | false): Promise<T> {
  const deadline = Date.now() + timeoutMs
  let last: unknown
  for (;;) {
    try { const value = await probe(); if (value) return value } catch (error) { last = error }
    if (Date.now() > deadline) throw new Error(`timed out after ${timeoutMs} ms waiting for ${what}${last ? `: ${(last as Error).message}` : ''}`)
    await sleep(500)
  }
}

/** The virtual users' address domain (virtual-users.virtual-user.ts; pikku.config.json `scenarios.emailDomain`). */
export const VIRTUAL_DOMAIN = 'scenario.learner.invalid'

/**
 * A throwaway server's whole configuration, under `work`: nothing from /etc/learner, HOME empty (so every transcript
 * root is), and no paid CLI ever runs (`claude`, `codex` and `agy` fail every call).
 */
export function throwawayEnv(work: string, url: string, port: number): Record<string, string | undefined> {
  for (const dir of ['home', 'uploads', 'attempts', 'runtime']) mkdirSync(join(work, dir), { recursive: true })
  const base = `http://127.0.0.1:${port}`
  return {
    PATH: process.env.PATH, HOME: join(work, 'home'), DATABASE_URL: url, LEARNER_PORT: String(port), LEARNER_BASE_URL: base,
    BETTER_AUTH_SECRET: randomBytes(24).toString('hex'), LEARNER_ADMIN_EMAILS: `operator@${VIRTUAL_DOMAIN},otheroperator@${VIRTUAL_DOMAIN}`,
    LEARNING_LOCAL_MVP_ENABLED: 'true', LEARNING_LOSSLESS_ARCHIVE_ENABLED: 'true', LEARNING_TRANSCRIPT_ARCHIVE_SCHEDULE_ENABLED: 'true',
    LEARNER_TRANSCRIPT_UPLOAD_ROOT: join(work, 'uploads'), LEARNER_LLM_ATTEMPT_DIR: join(work, 'attempts'), LEARNER_RUNTIME_DIRECTORY: join(work, 'runtime'),
    LEARNING_PAUSE_FILE: join(work, 'no-pause'), LEARNER_LANGFUSE_ENV_FILE: join(work, 'no-langfuse.env'), LEARNER_ATTEMPT_POLL_MS: '100',
    LEARNER_POOL_MAX: '6', LEARNER_BOSS_POOL_MAX: '3', PIKKU_MAX_CPUS: process.env.PIKKU_MAX_CPUS ?? '2',
    CLAUDE_CLI_BIN: '/bin/false', CODEX_CLI_BIN: '/bin/false', AGY_CLI_BIN: '/bin/false', LEARNING_ANTHROPIC_LOG_ROOT: join(work, 'home/.claude/projects'),
  }
}

/**
 * An API (`pikku dev` with no watch: virtual-user sign-in on) and a worker on `env`, logs under `work`. Each start
 * waits until it serves; `extra` overrides `env` for that process only. Only the first API start runs the codegen
 * (the worker and every later API serve the tree it wrote): `pikku all` here waits out its own lock for 5 minutes
 * (the root run holds the lock its main-package pass then waits for, both on packages/functions/.pikku), so a
 * restart that ran it again would cost 5 minutes each.
 */
export function serverStack(env: Record<string, string | undefined>, port: number, work: string) {
  let apis = 0
  let workers = 0
  const stack = {
    api: undefined as ReturnType<typeof launch> | undefined,
    worker: undefined as ReturnType<typeof launch> | undefined,
    async startApi(extra: Record<string, string> = {}) {
      const first = apis === 0
      const a = stack.api = launch(['dev', ...(first ? [] : ['--serve-only']), '--no-watch', '--no-hmr', '--no-frontends', '--port', String(port), '--platform-services', PLATFORM_SERVICES],
        { ...env, LEARNER_RUNTIME_ROLE: 'api', ...extra }, join(work, `api-${++apis}.log`))
      await until('API health', first ? 600_000 : 120_000, async () => { if (a.exitCode !== null) throw new Error(`api exited ${a.exitCode}`); return (await fetch(`http://127.0.0.1:${port}/api/health`)).ok })
      return a
    },
    async startWorker(extra: Record<string, string> = {}) {
      const w = stack.worker = launch(['dev', '--serve-only', '--no-watch', '--port', '0', '--platform-services', PLATFORM_SERVICES],
        { ...env, LEARNER_RUNTIME_ROLE: 'learning-worker', ...extra }, join(work, `worker-${++workers}.log`))
      await until('the worker to start', 120_000, () => { if (w.exitCode !== null) throw new Error(`worker exited ${w.exitCode}`); return /pikku: ready on/.test(w.output()) })
      return w
    },
  }
  return stack
}
