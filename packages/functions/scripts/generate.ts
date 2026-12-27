// The framework's own codegen (`pikku all`) for typecheck, tests and the release build; `pikku dev` and `pikku serve`
// run it themselves. Fails on any diagnostic the CLI prints, since the CLI can exit 0 with a broken inspection.
//
//   bun scripts/generate.ts           (the package's `prepare`, so `bun install` runs it)
import { existsSync, readdirSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { assertNoStrayRootPikku, pikkuArgv } from '../../../scripts/pikku.js'

const ROOT = join(import.meta.dir, '..')
// Diagnostics the CLI reports without failing its exit code.
const DIAGNOSTIC = /\[PKU\d+\]|inspection failed|\bfailed\b|\berror\b/i
// Contract fields typed `any` or `unknown` (PKU466): a warning CLI 0.12.233 did not give and 0.12.237 cannot turn off.
// These many predate it. One more fails; when one gets a type, lower this.
const LOOSE_ALLOWED = 188

async function run(cmd: string[], env: Record<string, string> = {}, cwd = ROOT) {
  const proc = Bun.spawn(cmd, { cwd, stdout: 'pipe', stderr: 'pipe', env: { ...process.env, ...env } })
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited])
  return { code, log: out + err }
}

// The CLI runs from the project root (pikku.config.json) and writes this package's .pikku (scripts/pikku.ts).
const pikkuAll = () => run(['bun', ...pikkuArgv(['all', '--inspector', 'go'])], { PIKKU_SKIP_TYPE_IDENTITY_CHECK: '1' }, join(ROOT, '../..'))
// With no tree yet, one pass is not enough: the CLI inspects the source before it has written the types that source
// imports, so it reports fields it cannot resolve (PKU465, PKU466) and writes a workflow's output as `void`. A second
// pass reads the first one's files, and a third changes nothing. So a cold tree gets two passes and the last is judged.
// `pikku-all-incomplete` is the CLI's own mark of a pass that was stopped or failed.
const tree = (file: string) => existsSync(join(ROOT, '.pikku', file))
const cold = !tree('pikku-bootstrap.gen.ts') || tree('pikku-all-incomplete')
if (cold) await pikkuAll()
// The CLI writes the database's types only when there are none, so types older than a migration are dropped first.
const [types, migrations] = [join(ROOT, '.pikku/db'), join(ROOT, '../../db/postgres')]
const written = statSync(join(types, 'schema.gen.ts'), { throwIfNoEntry: false })?.mtimeMs ?? 0
if (written && readdirSync(migrations).some((file) => statSync(join(migrations, file)).mtimeMs > written)) rmSync(types, { recursive: true })
const cli = await pikkuAll()
let diagnostics = cli.log.split('\n').filter((line) => DIAGNOSTIC.test(line))
const loose = new Set(diagnostics.filter((line) => line.startsWith('[PKU466]')))
if (loose.size <= LOOSE_ALLOWED) diagnostics = diagnostics.filter((line) => !loose.has(line))
if (cli.code !== 0 || diagnostics.length) {
  console.error(cli.log)
  console.error(`framework codegen failed (exit ${cli.code}, ${diagnostics.length} diagnostic lines)`)
  process.exit(cli.code || 1)
}
assertNoStrayRootPikku()
console.log('framework codegen clean')
