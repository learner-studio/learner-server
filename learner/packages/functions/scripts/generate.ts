// The framework's own codegen (`pikku all`) for typecheck, tests and the release build; `pikku dev` and `pikku serve`
// run it themselves. Fails on any diagnostic the CLI prints, since the CLI can exit 0 with a broken inspection.
//
//   bun scripts/generate.ts           (the package's `prepare`, so `bun install` runs it)
import { join } from 'node:path'

const ROOT = join(import.meta.dir, '..')
const CLI = join(ROOT, '../../../node_modules/@pikku/cli/dist/bin/pikku.js')
// Diagnostics the CLI reports without failing its exit code.
const DIAGNOSTIC = /\[PKU\d+\]|inspection failed|\bfailed\b|\berror\b/i

async function run(cmd: string[], env: Record<string, string> = {}, cwd = ROOT) {
  const proc = Bun.spawn(cmd, { cwd, stdout: 'pipe', stderr: 'pipe', env: { ...process.env, ...env } })
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited])
  return { code, log: out + err }
}

// The CLI runs from the project root (learner/pikku.config.json) and writes this package's .pikku (its "main": true).
const pikkuAll = () => run(['bun', CLI, 'all', '--inspector', 'go'], { PIKKU_SKIP_TYPE_IDENTITY_CHECK: '1' }, join(ROOT, '../..'))
const cli = await pikkuAll()
const diagnostics = cli.log.split('\n').filter((line) => DIAGNOSTIC.test(line))
if (cli.code !== 0 || diagnostics.length) {
  console.error(cli.log)
  console.error(`framework codegen failed (exit ${cli.code}, ${diagnostics.length} diagnostic lines)`)
  process.exit(cli.code || 1)
}
console.log('framework codegen clean')
