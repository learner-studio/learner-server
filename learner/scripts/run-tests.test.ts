import { afterAll, expect, test } from 'bun:test'
import { mkdtempSync, mkdirSync, linkSync, rmSync, writeFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { ROOT as SOURCE_ROOT } from './required-tests.js'

// Hardlinks exercise the real scripts without inheriting the repository's required list or preload.
const ROOT = mkdtempSync(join(SOURCE_ROOT, '.runner-'))
afterAll(() => rmSync(ROOT, { recursive: true, force: true }))
mkdirSync(join(ROOT, 'learner/scripts'), { recursive: true })
mkdirSync(join(ROOT, 'learner/ci'), { recursive: true })
for (const name of ['run-tests.ts', 'required-tests.ts']) {
  linkSync(join(SOURCE_ROOT, 'learner/scripts', name), join(ROOT, 'learner/scripts', name))
}
writeFileSync(join(ROOT, 'learner/ci/required-tests.txt'), '')
writeFileSync(join(ROOT, 'package.json'), '{}')
const dir = join(ROOT, 'fixtures')
mkdirSync(dir)
const fixtures = {
  bun: "import { test, expect } from 'bun:test'; test('assertion', () => expect(2 + 2).toBe(4))",
  node: "import { test } from 'node:test'; import assert from 'node:assert/strict'; test('assertion', () => assert.equal(2 + 2, 4))",
  fail: "import { test, expect } from 'bun:test'; test('failure', () => expect(2 + 2).toBe(5))",
  skip: "import { test } from 'bun:test'; test.skip('skipped', () => {})",
  empty: 'export {}',
  crash: "throw new Error('fixture import failure')",
}
const paths = Object.fromEntries(Object.entries(fixtures).map(([name, source]) => {
  const path = join(dir, `${name}.test.ts`)
  writeFileSync(path, source)
  return [name, relative(ROOT, path)]
}))
mkdirSync(join(dir, 'empty-directory'))

async function run(args: string[] = [], selected: string[] = [], ci = true) {
  const proc = Bun.spawn(['bun', 'learner/scripts/run-tests.ts', ...args], {
    cwd: ROOT,
    env: { ...process.env, GITHUB_ACTIONS: ci ? 'true' : '', REQUIRED_TESTS_PR_BODY: `Required-Tests:\n${selected.map((path) => `- ${path}`).join('\n')}` },
    stdout: 'pipe', stderr: 'pipe',
  })
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited])
  return { code, output: out + err }
}

test('empty-ci-selection / local-cli-compatibility: empty required selection retains success', async () => {
  for (const ci of [true, false]) {
    const result = await run([], [], ci)
    expect(result.code).toBe(0)
    expect(result.output).toContain('0 tests required')
  }
})

test('selected-union: owner and PR paths deduplicate and Node assertions remain valid', async () => {
  const list = join(ROOT, 'learner/ci/required-tests.txt')
  writeFileSync(list, `${paths.bun}\n`)
  try {
    const result = await run([], [paths.node!, paths.bun!])
    expect(result.code).toBe(0)
    expect(result.output).toContain('2 required test file(s):')
    expect(result.output).toMatch(/^2 files: 2 pass, 0 skip, 0 fail, 1 expect\(\) calls, 0 failing file\(s\)$/m)
  } finally {
    writeFileSync(list, '')
  }
})

test('selected-failure: a healthy baseline cannot conceal a selected failure', async () => {
  expect((await run([paths.bun!])).code).toBe(0)
  const result = await run([], [paths.fail!])
  expect(result.code).toBe(1)
  expect(result.output).toContain('1 failing file(s)')
})

for (const name of ['skip', 'empty', 'crash']) {
  test(`zero-pass-and-crash: a passing file cannot conceal ${name}`, async () => {
    const result = await run([], [paths.bun!, paths[name]!])
    expect(result.code).toBe(1)
    expect(result.output).toContain(`FAIL ${paths[name]}`)
  })
}

test('invalid-selection: missing, escaping, non-test and empty-directory paths fail closed', async () => {
  for (const path of ['learner/missing.test.ts', '../escape.test.ts', 'package.json', relative(ROOT, join(dir, 'empty-directory'))]) {
    expect((await run([], [path])).code).toBe(1)
  }
})

test('local-cli-compatibility: explicit paths and directories retain local zero-pass behavior', async () => {
  for (const path of [paths.bun!, paths.skip!, paths.empty!, relative(ROOT, join(dir, 'empty-directory'))]) {
    expect((await run([path], [], false)).code).toBe(0)
  }
  const result = await run(['--all', paths.bun!], [], false)
  expect(result.code).toBe(1)
  expect(result.output).toContain('--all takes no paths')
})
