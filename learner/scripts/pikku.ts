// Every Learner `pikku` call goes through here, so the CLI writes one generated tree: packages/functions/.pikku, which
// the scaffold imports. `bun scripts/pikku.ts <args>` (from learner/) runs the CLI in this process with `-o` added;
// scripts import `pikkuArgv` for a child.
//
// Stopgap until Pikku's next release writes the main package's .pikku without -o; then delete this and the -o.
// (packages/functions has no `"main": true` marker with it: the main package's own pass would wait 5 minutes on the
// codegen lock of the same output directory. ../config.ts gives the CLI createConfig instead.)
import { readdirSync } from 'node:fs'
import { join } from 'node:path'

const ROOT = join(import.meta.dir, '..')
export const PIKKU_CLI = join(ROOT, '../node_modules/@pikku/cli/dist/bin/pikku.js')
const PIKKU_OUT_DIR = 'packages/functions/.pikku'

/** `bun` argv for one `pikku` call from learner/, its output pinned to PIKKU_OUT_DIR. Not `deploy`: it reads backends/,
 * which `pikku all` writes under learner/.pikku whatever -o says. */
export const pikkuArgv = (args: readonly string[]) => [PIKKU_CLI, ...args, ...(args[0] === 'deploy' ? [] : ['-o', PIKKU_OUT_DIR])]

/** Throws if learner/.pikku holds a tree: a call ran without `-o`. `pikku all` writes backends/ and sdk/ there anyway. */
export function assertNoStrayRootPikku() {
  const stray = (() => { try { return readdirSync(join(ROOT, '.pikku')) } catch { return [] } })().filter((e) => !['backends', 'sdk'].includes(e))
  if (stray.length) throw new Error(`learner/.pikku holds ${stray.join(', ')}: a pikku call ran without -o. Run pikku as \`bun scripts/pikku.ts <args>\` from learner/, then delete learner/.pikku.`)
}

if (import.meta.main) {
  process.env.PIKKU_INSPECTOR ??= 'go'
  process.argv = [process.argv[0]!, ...pikkuArgv(process.argv.slice(2))]
  await import(PIKKU_CLI)
}
