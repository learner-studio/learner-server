// Runs every test file in its own `bun test` process, a few at a time.
//
// One process per file is load-bearing: several ported tests replace a
// module with `mock.module(...)`, and inside one shared process that
// replacement leaks into every file that runs after it. Which files are hit
// then depends on discovery order, so a new test file can break an unrelated
// one. The previous host ran its suite the same way for the same reason.
//
// Which files (learner/docs/checks.md, "Which tests run"):
//   bun learner/scripts/run-tests.ts                 ONLY the required tests: learner/ci/required-tests.txt plus a PR's
//                                                    `Required-Tests:` block (REQUIRED_TESTS_PR_BODY). Empty: 0 files, exit 0.
//                                                    This is what CI's `test` job and the pre-push hook run.
//   bun learner/scripts/run-tests.ts <file|dir>...   only those (a single test locally; the pre-commit hook)
//   bun learner/scripts/run-tests.ts --all           every *.test.ts in the workspace except integrations/ and LONG
//                                                    (manual and scheduled runs only; never a gate)
//   TEST_CONCURRENCY=8 bun learner/scripts/run-tests.ts
//   TEST_TIMEOUT_MS=5000 bun learner/scripts/run-tests.ts   per-test timeout (default 30 s)
import { Glob } from 'bun'
import { statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { cpus } from 'node:os'
import { REQUIRED_TESTS_FILE, ROOT, readRequiredTests } from './required-tests.js'

// ROOT is the repo root: bun reads bunfig.toml (the test preload) from the cwd, and the web app's tests live under studio/.
// learner/integrations/ holds plugins that run inside other hosts (OpenClaw); test them with `bun test learner/integrations/<name>`. See TODO.md.
const IGNORE = /(^|\/)(node_modules|dist|\.[^/]+)\/|^learner\/integrations\//

function discover(targets: string[]): string[] {
  const roots = targets.length ? targets : ['.']
  const files = new Set<string>()
  for (const target of roots) {
    const abs = join(ROOT, target)
    if (statSync(abs).isFile()) { files.add(relative(ROOT, abs)); continue }
    for (const f of new Glob('**/*.test.{ts,tsx}').scanSync({ cwd: abs })) {
      const rel = relative(ROOT, join(abs, f))
      if (!IGNORE.test(rel)) files.add(rel)
    }
  }
  return [...files].sort()
}

// Too long for any default run, `--all` included: the simulated-learner workflow end to end (~30 min, 1,900,000 ms
// budget). It runs only when named, as an argument or in the required list.
const LONG = new Set(['learner/packages/functions/test/simulated-learner.test.ts'])

function select(args: string[]): string[] {
  if (args.includes('--all')) {
    const extra = args.filter((a) => a !== '--all')
    if (extra.length) throw new Error(`--all takes no paths (got ${extra.join(' ')})`)
    const files = discover([])
    const long = files.filter((f) => LONG.has(f))
    if (long.length) console.log(`--all: leaving out the long test(s) ${long.join(', ')}; name one to run it`)
    return files.filter((f) => !LONG.has(f))
  }
  if (args.length) return discover(args)
  const { entries, errors } = readRequiredTests()
  if (errors.length) {
    console.error(`Required tests that cannot run (${REQUIRED_TESTS_FILE} or the PR's Required-Tests: block):`)
    for (const e of errors) console.error(`  ${e}`)
    process.exit(1)
  }
  if (!entries.length) {
    console.log(`0 tests required (${REQUIRED_TESTS_FILE} is empty)`)
    process.exit(0)
  }
  const files = discover(entries)
  const empty = entries.filter((e) => !files.some((f) => f === e || f.startsWith(`${e}/`)))
  if (empty.length) {
    console.error(`Required test path(s) with no test file: ${empty.join(', ')}`)
    process.exit(1)
  }
  console.log(`${files.length} required test file(s): ${files.join(' ')}`)
  return files
}

// Per-test timeout. bun's default of 5 s is a hang detector, not an assertion, and it sat at the
// normal duration of the database tests on a busy CI runner: in run 43052757391 tests in the
// same file PASSED at 4.98 s while their neighbours were killed at 5 s. A killed test's
// afterEach then closes the client under its in-flight query ("Connection terminated"), so the
// timeout reads as a database error. A test that genuinely hangs still fails, at 30 s.
const TEST_TIMEOUT_MS = Number(process.env.TEST_TIMEOUT_MS ?? 30_000)

interface Result { file: string; code: number; pass: number; skip: number; fail: number; expects: number; ms: number; output: string }

const isFailure = (result: Result) => result.code !== 0 || result.fail > 0 || (process.env.GITHUB_ACTIONS === 'true' && result.pass === 0)

async function runFile(file: string): Promise<Result> {
  const started = performance.now()
  const proc = Bun.spawn(['bun', 'test', '--timeout', String(TEST_TIMEOUT_MS), file], { cwd: ROOT, stdout: 'pipe', stderr: 'pipe', env: process.env })
  const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()])
  const code = await proc.exited
  const output = out + err
  const count = (word: string) => Number(new RegExp(`^\\s*(\\d+) ${word}$`, 'm').exec(output)?.[1] ?? 0)
  return { file, code, pass: count('pass'), skip: count('skip'), fail: count('fail'), expects: count('expect\\(\\) calls'), ms: Math.round(performance.now() - started), output }
}

const files = select(process.argv.slice(2))
const concurrency = Number(process.env.TEST_CONCURRENCY ?? Math.max(2, Math.min(6, cpus().length - 1)))
const results: Result[] = []
let next = 0
await Promise.all(Array.from({ length: Math.min(concurrency, files.length) }, async () => {
  while (next < files.length) {
    const result = await runFile(files[next++]!)
    results.push(result)
    // A file that exits non-zero with no failing test (a crash, a load error) is still a failure.
    // Awaited: a large block written with process.stdout.write to a pipe is flushed after the summary and cut off
    // at exit, which dropped bun's failure lines (the error itself) from the end of the log.
    if (isFailure(result)) {
      const reason = process.env.GITHUB_ACTIONS === 'true' && result.pass === 0 ? '; no passing tests in GitHub Actions' : ''
      await Bun.write(Bun.stdout, `\n--- FAIL ${result.file} (exit ${result.code}${reason})\n${result.output}\n`)
    }
  }
}))

const sum = (k: 'pass' | 'skip' | 'fail' | 'expects') => results.reduce((n, r) => n + r[k], 0)
const failed = results.filter(isFailure)
console.log(`\n${files.length} files: ${sum('pass')} pass, ${sum('skip')} skip, ${sum('fail')} fail, ${sum('expects')} expect() calls, ${failed.length} failing file(s)`)
for (const r of failed) console.log(`  FAIL ${r.file}`)
process.exit(failed.length ? 1 : 0)
