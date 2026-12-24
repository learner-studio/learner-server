/**
 * What the installers (setup.ts, install.ts) are made of: a step says whether its result is already there (`ok`) and
 * how to bring it about (`run`). `--check`, `--dry-run`, a rerun that changes nothing and a rerun after a crash are
 * all this one list, read three ways.
 */
export interface Step {
  title: string
  /** Is it done? Reads only. A throw means "no", with its message as the reason. */
  ok: () => boolean | Promise<boolean>
  run: () => void | Promise<void>
}
export type Mode = 'apply' | 'check' | 'dry-run'

/** Prints one line per step. Returns how many were not already done (apply: how many it did). */
export async function runSteps(steps: readonly Step[], mode: Mode, log: (line: string) => void = console.log): Promise<number> {
  let pending = 0
  for (const step of steps) {
    let reason = ''
    const ok = async () => { try { return await step.ok() } catch (error) { reason = ` (${(error as Error).message})`; return false } }
    if (await ok()) { log(`  ok       ${step.title}`); continue }
    pending++
    if (mode === 'check') log(`  MISSING  ${step.title}${reason}`)
    else if (mode === 'dry-run') log(`  would do ${step.title}`)
    else {
      log(`  doing    ${step.title}`)
      await step.run()
      reason = ''
      if (!(await ok())) throw new Error(`${step.title}: ran, but it is still not in place${reason}`)
      log(`  done     ${step.title}`)
    }
  }
  return pending
}

/** Run a command, its output on this terminal; `input` goes to stdin (the place for a secret: never argv). */
export async function sh(cmd: string[], options: { env?: Record<string, string | undefined>; input?: string; cwd?: string } = {}) {
  const proc = Bun.spawn(cmd, {
    stdin: options.input === undefined ? 'inherit' : new Blob([options.input]), stdout: 'inherit', stderr: 'inherit',
    env: { ...process.env, ...options.env }, ...(options.cwd ? { cwd: options.cwd } : {}),
  })
  const code = await proc.exited
  if (code !== 0) throw new Error(`${cmd.slice(0, 3).join(' ')} exited ${code}`)
}

/** Run a command and return its exit code and output. */
export function read(cmd: string[], options: { env?: Record<string, string | undefined>; input?: string; cwd?: string } = {}) {
  try {
    const { exitCode, stdout, stderr } = Bun.spawnSync(cmd, { stdin: options.input === undefined ? 'ignore' : Buffer.from(options.input), env: { ...process.env, ...options.env }, ...(options.cwd ? { cwd: options.cwd } : {}) })
    return { code: exitCode, out: stdout.toString().trim(), err: stderr.toString().trim() }
  } catch (error) { return { code: 127, out: '', err: (error as Error).message } } // no such program
}

/**
 * Run `work`; if it fails, or SIGINT, SIGTERM or SIGHUP asks it to stop, run `undo` and report both. A signal only
 * aborts `signal`: `work` stops at its next `throwIfAborted`, so it never runs beside `undo`. Signals do not stop `undo`.
 */
export async function withUndo<T>(work: (signal: AbortSignal) => Promise<T>, undo: () => Promise<string>): Promise<T> {
  const stop = new AbortController(), names = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const
  const onSignal = (name: NodeJS.Signals) => {
    if (stop.signal.aborted) return
    console.log(`           ${name}: stopping at the next safe point`)
    stop.abort(new Error(`interrupted (${name})`))
  }
  for (const name of names) process.on(name, onSignal)
  try {
    const result = await work(stop.signal)
    stop.signal.throwIfAborted()
    return result
  } catch (error) {
    const outcome = await undo().catch((failed: unknown) => `Putting the old state back failed too: ${(failed as Error).message}`)
    throw new Error(`${(error as Error).message}\n${outcome}`)
  } finally { for (const name of names) process.off(name, onSignal) }
}
