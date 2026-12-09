// The tests CI's `test` job and the pre-push hook run: only the ones the reviewer or the owner listed
// (learner/docs/checks.md, "Which tests run"). Sources, merged:
//   - learner/ci/required-tests.txt (checked in, empty by default)
//   - a `Required-Tests:` block in the PR description, which CI passes as REQUIRED_TESTS_PR_BODY
// A listed path that does not exist, escapes the repository or names no test file is an error, never a skip.
import { existsSync, readFileSync, statSync } from 'node:fs'
import { isAbsolute, join, relative } from 'node:path'

export const ROOT = join(import.meta.dir, '../..')
export const REQUIRED_TESTS_FILE = 'learner/ci/required-tests.txt'

const TEST_FILE = /\.test\.tsx?$/

/** Paths from the list file: one per line, `#` comments and blank lines dropped. */
export function listFileEntries(text: string): string[] {
  return text.split('\n').map((line) => line.replace(/#.*/, '').trim()).filter(Boolean)
}

/** Paths from a PR description: the lines after `Required-Tests:` up to the first blank, code-fence or non-path line. */
export function prBodyEntries(body: string): string[] {
  const lines = body.replace(/\r/g, '').split('\n')
  const start = lines.findIndex((line) => /^\s*Required-Tests:\s*$/i.test(line))
  if (start < 0) return []
  const entries: string[] = []
  for (const line of lines.slice(start + 1)) {
    if (line.trim().startsWith('```')) break
    const entry = line.trim().replace(/^[-*]\s+/, '').replace(/^`(.*)`$/, '$1').trim()
    if (!entry || /\s/.test(entry)) break
    entries.push(entry)
  }
  return entries
}

export interface RequiredTests { entries: string[]; errors: string[] }

/** Every listed path, validated. `errors` is non-empty when any entry cannot run. */
export function readRequiredTests(env: Record<string, string | undefined> = process.env): RequiredTests {
  const fromFile = listFileEntries(readFileSync(join(ROOT, REQUIRED_TESTS_FILE), 'utf8'))
  const fromPr = prBodyEntries(env.REQUIRED_TESTS_PR_BODY ?? '')
  const listed = [...new Set([...fromFile, ...fromPr])]
  const errors: string[] = []
  const entries: string[] = []
  for (const entry of listed) {
    const abs = join(ROOT, entry)
    const rel = relative(ROOT, abs)
    if (isAbsolute(entry) || rel.startsWith('..')) errors.push(`${entry}: not a path inside the repository`)
    else if (!existsSync(abs)) errors.push(`${entry}: does not exist`)
    else if (statSync(abs).isFile() && !TEST_FILE.test(entry)) errors.push(`${entry}: not a *.test.ts / *.test.tsx file`)
    else entries.push(rel)
  }
  return { entries: [...new Set(entries)], errors }
}
