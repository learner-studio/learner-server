// A Learner server process as the units run it, in its own process group so a stop reaches what the launcher starts.
// Shared by the runtime gate (gate.ts), the scenario runner (scenarios.ts) and the desktop runner (e2e-desktop.ts).
import { spawn, type ChildProcess } from 'node:child_process'
import { join } from 'node:path'
import { pikkuArgv } from './pikku.js'

export const ROOT = join(import.meta.dir, '..')
export const PLATFORM_SERVICES = './packages/functions/src/platform-services.ts'
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/** Every process launched and not yet exited; an interrupted caller kills these. */
export const launched = new Set<ChildProcess>()

/** `pikku <args>` from the repository root with `env` (PIKKU_INSPECTOR=go added), its output appended to `log`. */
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
