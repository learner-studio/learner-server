// Typechecks the workspace, then the backend (packages/functions), whose sources need the generated code
// (.pikku) the root config cannot see. No emit, ever.
import { join } from 'node:path'

const ROOT = join(import.meta.dir, '..')
const TSC = join(ROOT, '../node_modules/typescript/bin/tsc')
const projects = ['../tsconfig.json', 'packages/functions/tsconfig.json']
let failed = 0
for (const project of projects) {
  const code = await Bun.spawn(['bun', TSC, '--noEmit', '-p', project], { cwd: ROOT, stdio: ['inherit', 'inherit', 'inherit'] }).exited
  console.log(`${code === 0 ? 'ok  ' : 'FAIL'} ${project}`)
  if (code !== 0) failed++
}
process.exit(failed ? 1 : 0)
