import { afterAll, beforeAll, expect, test } from 'bun:test'
import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

/**
 * Codegen where no `.pikku` exists: a fresh clone, CI, the Docker build, `bun run deploy`. A developer's tree is nearly
 * always warm, so nothing else here sees that case. It runs in a copy of the checkout, never on the checkout's own tree.
 */
const ROOT = join(import.meta.dir, '../../..')
const copy = mkdtempSync(join(tmpdir(), 'learner-cold-codegen-'))
const functions = join(copy, 'packages/functions')

beforeAll(() => {
  const files = Bun.spawnSync(['git', 'ls-files', '-z', '--cached', '--others', '--exclude-standard'], { cwd: ROOT }).stdout.toString().split('\0')
  for (const file of files.filter((f) => f && !f.startsWith('vendor/') && existsSync(join(ROOT, f)))) {
    mkdirSync(dirname(join(copy, file)), { recursive: true })
    cpSync(join(ROOT, file), join(copy, file))
  }
  // The installed packages are shared, but @learner/* must be the copy's own: the checkout's could lend it a warm tree.
  mkdirSync(join(copy, 'node_modules/@learner'), { recursive: true })
  for (const entry of readdirSync(join(ROOT, 'node_modules'))) if (entry !== '@learner') symlinkSync(join(ROOT, 'node_modules', entry), join(copy, 'node_modules', entry))
  const links = join(ROOT, 'node_modules/@learner')
  for (const entry of readdirSync(links)) cpSync(join(links, entry), join(copy, 'node_modules/@learner', entry), { verbatimSymlinks: true })
})
afterAll(() => rmSync(copy, { recursive: true, force: true }))

const clear = () => { for (const tree of ['.pikku', 'packages/functions/.pikku']) rmSync(join(copy, tree), { recursive: true, force: true }) }
const generate = async () => {
  const proc = Bun.spawn(['bun', 'scripts/generate.ts'], { cwd: functions, stdout: 'pipe', stderr: 'pipe' })
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited])
  return { code, log: out + err }
}
const generated = async () => {
  const files = [...new Bun.Glob('**/*.gen.*').scanSync({ cwd: join(functions, '.pikku'), dot: true })].sort()
  return Object.fromEntries(await Promise.all(files.map(async (f) => [f, Bun.hash(await Bun.file(join(functions, '.pikku', f)).arrayBuffer()).toString()])))
}

test('codegen from no tree is clean and writes what a run on its own output writes', async () => {
  clear()
  const cold = await generate()
  expect(cold.log.split('\n').slice(-3).join('\n')).toContain('framework codegen clean')
  expect(cold.code).toBe(0)
  const first = await generated()
  expect(Object.keys(first).length).toBeGreaterThan(50)
  expect((await generate()).code).toBe(0)
  expect(await generated()).toEqual(first)
}, 180_000)

test('a real error in the source still fails it from no tree', async () => {
  clear()
  appendFileSync(join(functions, 'src/functions/learning/learning-policy.function.ts'),
    `\nexport const brokenContract = pikkuFunc({ func: async (): Promise<NoSuchType> => ({}) as never })\n`)
  const broken = await generate()
  expect(broken.code).not.toBe(0)
  expect(broken.log).toContain(`[PKU465] The output of 'brokenContract'`)
}, 180_000)
