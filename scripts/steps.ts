/**
 * What the installers (setup.ts, install.ts) are made of: a step says whether its result is already there (`ok`) and
 * how to bring it about (`run`). `--check`, `--dry-run`, a rerun that changes nothing and a rerun after a crash are
 * all this one list, read three ways.
 */
export interface Step {
  /** The name the app knows it by (setup.ts --json). */
  id?: string
  title: string
  /** What exactly it does, for a reader who wants to know before agreeing. */
  detail?: string
  /** Is it done? Reads only. A throw means "no", with its message as the reason. */
  ok: () => boolean | Promise<boolean>
  /** 'skipped': the user chose to go on without it. */
  run: () => void | 'skipped' | Promise<void | 'skipped'>
}
export type Mode = 'apply' | 'check' | 'dry-run'

export type State = 'checking' | 'ok' | 'missing' | 'would do' | 'doing' | 'done' | 'skipped' | 'failed'
export type Report = (step: Step, state: State, reason: string) => void

export const describe = (step: Step) => `${step.title}${step.detail ? `: ${step.detail}` : ''}`
/** For a person: one line per step and state. A failure is told by the error itself. */
export const asLines = (log: (line: string) => void = console.log): Report => (step, state, reason) => {
  if (state === 'checking' || state === 'failed') return
  log(`  ${(state === 'missing' ? 'MISSING' : state).padEnd(8)} ${describe(step)}${state === 'missing' && reason ? ` (${reason})` : ''}`)
}

/** Reports each step's states. Returns how many were not already done (apply: how many it did). */
export async function runSteps(steps: readonly Step[], mode: Mode, report: Report = asLines()): Promise<number> {
  let pending = 0
  for (const step of steps) {
    let reason = ''
    const ok = async () => { try { return await step.ok() } catch (error) { reason = (error as Error).message; return false } }
    report(step, 'checking', '')
    if (await ok()) { report(step, 'ok', ''); continue }
    pending++
    if (mode === 'check') report(step, 'missing', reason)
    else if (mode === 'dry-run') report(step, 'would do', '')
    else {
      report(step, 'doing', '')
      try {
        if (await step.run() === 'skipped') { report(step, 'skipped', ''); continue }
        reason = ''
        if (!(await ok())) throw new Error(`${step.title}: ran, but it is still not in place${reason ? ` (${reason})` : ''}`)
      } catch (error) { report(step, 'failed', (error as Error).message); throw error }
      report(step, 'done', '')
    }
  }
  return pending
}

type RunOptions = { env?: Record<string, string | undefined>; input?: string | ReadableStream<Uint8Array>; cwd?: string }
let sink: ((line: string) => void) | undefined
/** From now on the output of `run` and `sh` goes to `to`, line by line, and nothing they start can ask on a terminal. */
export const sendOutputTo = (to: typeof sink) => { sink = to }

async function forward(stream: ReadableStream<Uint8Array>, to: (line: string) => void) {
  const decoder = new TextDecoder()
  let rest = '', all = ''
  for await (const chunk of stream as unknown as AsyncIterable<Uint8Array>) {
    const text = decoder.decode(chunk, { stream: true })
    all += text
    const lines = (rest + text).split(/\r?\n/)
    rest = lines.pop()!
    lines.forEach(to)
  }
  if (rest) to(rest)
  return all
}

/** Run a command, its output on this terminal (or in the sink); `input` goes to stdin (the place for a secret: never argv). `err` is its stderr, when there is a sink. */
export async function run(cmd: string[], options: RunOptions = {}): Promise<{ code: number; err: string }> {
  const { input } = options, out = sink
  const proc = Bun.spawn(cmd, {
    stdin: typeof input === 'string' ? new Blob([input]) : input ?? (out ? 'ignore' : 'inherit'), stdout: out ? 'pipe' : 'inherit', stderr: out ? 'pipe' : 'inherit',
    env: { ...process.env, ...options.env }, ...(options.cwd ? { cwd: options.cwd } : {}),
  })
  const [err] = out ? await Promise.all([forward(proc.stderr as ReadableStream<Uint8Array>, out), forward(proc.stdout as ReadableStream<Uint8Array>, out)]) : ['']
  return { code: await proc.exited, err }
}
export async function sh(cmd: string[], options: RunOptions = {}) {
  const { code, err } = await run(cmd, options)
  if (code !== 0) throw new Error(`${cmd.slice(0, 3).join(' ')} exited ${code}${err ? `: ${err.trim().split('\n').slice(-5).join('\n')}` : ''}`)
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
