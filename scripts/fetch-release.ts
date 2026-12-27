/**
 * The server release as a download: what a compiled `learner-setup` uses where a checkout runs `buildRelease`
 * (scripts/release.ts). `.github/workflows/release.yml` publishes the files.
 *
 *   bun scripts/fetch-release.ts [bun-linux-x64 | bun-linux-arm64 | bun-darwin-arm64] [version]     prints the directory
 */
import { createHash } from 'node:crypto'
import { createWriteStream, mkdirSync, mkdtempSync, renameSync, rmSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { version as VERSION } from '../package.json'
import { type Target, versionIn } from './release.js'
import { read } from './steps.js'

/** The one version of the server, the setup tool and the app: the root package.json's, compiled into `learner-setup`. */
export const RELEASE_VERSION: string = VERSION
export type ReleaseTarget = Target | 'bun-darwin-arm64'
/** A published server's file, and the one directory in it. */
export const serverAsset = (target: ReleaseTarget) => `learner-server-${target.replace(/^bun-/, '')}`

const STALLED_MS = 60_000

/** GET `url`; it fails when nothing arrives for a minute, however long the whole takes. */
async function get(url: string): Promise<Readable> {
  const stop = new AbortController()
  const stalled = () => stop.abort(new Error(`${url}: nothing arrived for ${STALLED_MS / 1000} s`))
  let timer = setTimeout(stalled, STALLED_MS)
  const response = await fetch(url, { signal: stop.signal }).catch((error: Error) => { clearTimeout(timer); throw new Error(`cannot download ${url}: ${error.message}`) })
  if (!response.ok || !response.body) { clearTimeout(timer); throw new Error(`cannot download ${url}: HTTP ${response.status}`) }
  return Readable.from((async function* () {
    try {
      for await (const chunk of Readable.fromWeb(response.body as never)) { clearTimeout(timer); timer = setTimeout(stalled, STALLED_MS); yield chunk }
    } catch (error) { throw new Error(`the download of ${url} was cut short: ${(error as Error).message}`) } finally { clearTimeout(timer) }
  })())
}

/**
 * The directory of release `version` for `target`, downloaded unless it is already here. Everything happens in a
 * directory of its own that is renamed into place last: what stands at the returned path is always whole and verified.
 * `LEARNER_RELEASE_URL` names another place that holds the release's files (a mirror, a test).
 */
export async function fetchRelease(target: ReleaseTarget, version = RELEASE_VERSION, cache = join(homedir(), '.cache/learner/releases')): Promise<string> {
  const dir = join(cache, version, target)
  if (versionIn(dir) === version) return dir
  const from = (process.env.LEARNER_RELEASE_URL ?? `https://github.com/learner-studio/learner-server/releases/download/v${version}`).replace(/\/+$/, '')
  const name = serverAsset(target), file = `${name}.tar.gz`
  mkdirSync(dirname(dir), { recursive: true })
  const work = mkdtempSync(`${dir}.partial-`)
  try {
    const sums = (await (await get(`${from}/SHA256SUMS`)).toArray()).map((chunk) => Buffer.from(chunk).toString()).join('')
    const expected = sums.split('\n').map((line) => line.trim().split(/\s+\*?/)).find(([, asset]) => asset === file)?.[0]
    if (!expected) throw new Error(`${from}/SHA256SUMS does not list ${file}`)
    const archive = join(work, file), hash = createHash('sha256')
    await pipeline(await get(`${from}/${file}`), async function* (chunks) { for await (const chunk of chunks) { hash.update(chunk); yield chunk } }, createWriteStream(archive))
    const actual = hash.digest('hex')
    if (actual !== expected) throw new Error(`${file} from ${from} is not the published file: its checksum is ${actual}, not ${expected}. It was not used`)
    const tar = read(['tar', '-xzf', archive, '-C', work])
    if (tar.code !== 0) throw new Error(`cannot unpack ${file}: ${tar.err}`)
    if (versionIn(join(work, name)) !== version) throw new Error(`${file} holds release ${versionIn(join(work, name)) ?? '(none)'}, not ${version}`)
    if (versionIn(dir) !== version) { // else another run finished first
      rmSync(dir, { recursive: true, force: true })
      renameSync(join(work, name), dir)
    }
    return dir
  } finally { rmSync(work, { recursive: true, force: true }) }
}

if (import.meta.main) {
  const [target = `bun-${process.platform}-${process.arch}`, version] = process.argv.slice(2)
  console.log(await fetchRelease(target as ReleaseTarget, version).catch((error: Error) => { console.error(`fetch-release: ${error.message}`); process.exit(1) }))
}
