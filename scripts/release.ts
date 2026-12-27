/**
 * The release as it is installed on a server: `build:release`'s standalone binary with its migrations, the built web
 * app, and `install`, scripts/install.ts compiled the same way. The server needs no Bun, no checkout and no codegen.
 *
 *   bun scripts/release.ts [bun-linux-x64 | bun-linux-arm64]     prints the directory it built (or found built)
 */
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { components } from './components/index.js'
import { read, sh } from './steps.js'

const ROOT = join(import.meta.dir, '..')
export type Target = 'bun-linux-x64' | 'bun-linux-arm64' | 'bun-darwin-arm64'
export const releaseDir = (target: Target) => join(ROOT, '.deploy/release', target)
/** The release this directory holds; written last, so a build that was cut short has none. */
export const versionIn = (dir: string) => { try { return readFileSync(join(dir, 'VERSION'), 'utf8').trim() } catch { return undefined } }

/** The commit, plus the working tree's own hash when it differs from it: one name per content. */
export function sourceVersion(): string {
  if (process.env.LEARNER_RELEASE_VERSION) return process.env.LEARNER_RELEASE_VERSION // a published release: release.yml
  const git = (args: string[], env?: Record<string, string>) => {
    const r = read(['git', ...args], { cwd: ROOT, env })
    if (r.code !== 0) throw new Error(`git ${args[0]} failed: the installer runs from a git clone (${r.err})`)
    return r.out
  }
  const commit = git(['rev-parse', '--short=12', 'HEAD'])
  if (!git(['status', '--porcelain'])) return commit
  const scratch = mkdtempSync(join(tmpdir(), 'learner-index-'))
  try {
    const env = { GIT_INDEX_FILE: join(scratch, 'index') }
    git(['read-tree', 'HEAD'], env)
    git(['add', '-A'], env)
    return `${commit}-${git(['write-tree'], env).slice(0, 8)}`
  } finally { rmSync(scratch, { recursive: true, force: true }) }
}

export async function buildRelease(target: Target): Promise<string> {
  const out = releaseDir(target), version = sourceVersion()
  if (versionIn(out) === version) return out
  // `bun install` with an unchanged lockfile skips `prepare`, so the generated tree is made here, never assumed.
  await sh(['bun', 'run', '--cwd', 'packages/functions', 'generate'], { cwd: ROOT })
  await sh(['bun', 'run', 'build:web'], { cwd: ROOT })
  rmSync(join(ROOT, '.deploy/standalone'), { recursive: true, force: true }) // the build only adds: a deleted migration would still ship
  await sh(['bun', 'run', 'build:release'], { cwd: ROOT, env: { PIKKU_COMPILE_TARGET: target, ...(target === `bun-${process.platform}-${process.arch}` ? {} : { PIKKU_COMPILE_AOT: '0' }) } }) // AOT cannot cross-compile
  const dist = join(ROOT, '.deploy/standalone/learner-dist'), next = `${out}.next`
  rmSync(next, { recursive: true, force: true })
  mkdirSync(next, { recursive: true })
  await sh(['bun', 'build', '--compile', `--target=${target}`, '--minify', `--outfile=${join(next, 'install')}`, 'scripts/install.ts'], { cwd: ROOT })
  for (const [from, to] of [[join(dist, 'learner'), 'learner'], [join(dist, 'db'), 'db'], [join(ROOT, 'apps/web/dist'), 'web'],
    [join(ROOT, 'deploy/nginx'), 'deploy/nginx'], [join(ROOT, 'deploy/growthbook'), 'deploy/growthbook']] as const) cpSync(from, join(next, to), { recursive: true })
  for (const path of components.flatMap((c) => c.ships ?? [])) cpSync(join(ROOT, path), join(next, path), { recursive: true, filter: (from) => !from.endsWith('__pycache__') })
  writeFileSync(join(next, 'VERSION'), `${version}\n`)
  if (existsSync(out)) rmSync(out, { recursive: true })
  renameSync(next, out)
  return out
}

if (import.meta.main) console.log(await buildRelease((process.argv[2] ?? (process.arch === 'arm64' ? 'bun-linux-arm64' : 'bun-linux-x64')) as Target))
