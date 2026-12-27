/**
 * Hindsight on a Mac: what hindsight.ts sets up on Linux, for the user who installs it. The launchd agent
 * app.learner.server.hindsight on 127.0.0.1:18925, its runtime and model in Application Support/Learner/hindsight, its
 * vectors in a database of its own on this Mac's Postgres 17. uv and, where Postgres has none, pgvector are fetched by
 * checksum: a Mac needs nothing installed first but what Homebrew itself needs.
 */
import { createHash, randomBytes } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, statfsSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { availableParallelism, homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { read, sh, type Step } from '../steps.js'
import { hindsight, MODEL, modelIn } from './hindsight.js'
import { envFile, ETC, portFree, text, writeSecret } from './host.js'
import type { Component } from './index.js'
import { agentFile, agentPath, fetchInto, job, load, MARK, put, startedAt, until } from './launchd.js'
import { psql, sqlOk, startPostgres } from './postgres-macos.js'

const NAME = 'hindsight', PORT = 18925, HOME = join(ETC, NAME), ENV = join(ETC, 'hindsight.env'), READER = 'learner_vectors'
/** Where the server finds its Python and the tokenizer (packages/core/src/lib/learning/hindsight-database.ts). */
export const INSTALL_ROOT = join(HOME, 'current'), CACHE = join(HOME, 'cache')
/** GB free that a build needs: a build is 1.5 GB, and the one it replaces stays until the new one is healthy. */
const DISK = 3
const PYTHON = '3.11.16'
const UV = { url: 'https://github.com/astral-sh/uv/releases/download/0.13.13/uv-aarch64-apple-darwin.tar.gz', sha256: '9e859ab62a9ad9a37ad8f33bb6982fd1529f1d6cd166355b77eb30fec703a5e5' }
const PGVECTOR = { version: '0.8.7', url: 'https://github.com/pgvector/pgvector/archive/refs/tags/v0.8.7.tar.gz', sha256: 'cac0b10c360f05b2d521200105ba3697e773d4cd3731f5a915a7e37ebe0bea85' }

/** The locked packages; torch's +cpu build is for Linux, and the plain one is the same thing on a Mac. */
export const macLock = (lock: string) => lock.replace(/^(torch==[\d.]+)\+cpu$/m, '$1')
/** Where this release's runtime is built: named by its source, so an upgrade builds only when that changed. */
export function buildDir(release: string): string {
  const source = join(release, 'vendor/hindsight'), hash = createHash('sha256').update(`${PYTHON} ${UV.sha256}\n${text(join(release, 'deploy/hindsight/requirements.lock'))}`)
  const files = (readdirSync(source, { recursive: true, withFileTypes: true })).filter((e) => e.isFile()).map((e) => join(e.parentPath, e.name)).filter((path) => !/__pycache__|\.DS_Store/.test(path)).sort()
  for (const path of files) hash.update(path.slice(source.length)).update(readFileSync(path))
  return join(HOME, `build-${hash.digest('hex').slice(0, 12)}`)
}
const built = (dir: string) => existsSync(join(dir, 'COMPLETE'))
const python = (dir: string) => join(dir, 'venv/bin/python')
const linked = () => { try { return readlinkSync(INSTALL_ROOT) } catch { return undefined } }
function link(target: string) {
  rmSync(`${INSTALL_ROOT}.tmp`, { force: true })
  symlinkSync(target, `${INSTALL_ROOT}.tmp`)
  renameSync(`${INSTALL_ROOT}.tmp`, INSTALL_ROOT)
}
const healthy = () => fetch(`http://127.0.0.1:${PORT}/health`, { signal: AbortSignal.timeout(3000) }).then((r) => r.ok, () => false)

async function build(release: string) {
  const dir = buildDir(release), lock = join(dir, 'requirements.lock')
  rmSync(dir, { recursive: true, force: true }) // a build that was killed
  try {
    await fetchInto(join(dir, 'uv'), UV)
    writeFileSync(lock, macLock(text(join(release, 'deploy/hindsight/requirements.lock'))))
    const env = { UV_PYTHON_INSTALL_DIR: join(dir, 'python'), UV_CACHE_DIR: join(dir, 'cache'), UV_NO_CONFIG: '1' }
    const uv = (...args: string[]) => sh([join(dir, 'uv/uv'), ...args], { env })
    await uv('venv', '--quiet', '--managed-python', '--python', PYTHON, join(dir, 'venv'))
    await uv('pip', 'install', '--quiet', '--python', python(dir), '--no-deps', '-r', lock)
    await uv('pip', 'install', '--quiet', '--python', python(dir), '--no-deps', join(release, 'vendor/hindsight'))
    await sh([python(dir), '-c', 'import hindsight_api.main, torch, sentence_transformers; print("hindsight runtime ok, torch", torch.__version__)'])
    for (const name of ['cache', 'uv']) rmSync(join(dir, name), { recursive: true })
    writeFileSync(join(dir, 'COMPLETE'), '')
  } catch (error) {
    rmSync(dir, { recursive: true, force: true })
    throw new Error(`its runtime could not be built (${(error as Error).message}); a Hindsight that ran before still runs`)
  }
}

/** Compile pgvector for the Postgres that runs: Homebrew's own pgvector is for newer ones only, and Postgres.app brings it. */
async function buildPgvector() {
  const bin = sqlOk("SELECT setting FROM pg_config WHERE name = 'BINDIR'"), dir = mkdtempSync(join(tmpdir(), 'learner-pgvector-'))
  try {
    await fetchInto(dir, PGVECTOR)
    // The SDK this Mac has, not the one that Postgres was built with.
    const make = ['make', '-s', `PG_CONFIG=${join(bin, 'pg_config')}`, `PG_SYSROOT=${read(['xcrun', '--show-sdk-path']).out}`, 'with_llvm=no']
    await sh(make, { cwd: dir })
    await sh([...make, 'install'], { cwd: dir })
  } finally { rmSync(dir, { recursive: true, force: true }) }
}
const available = (name: string) => psql(`SELECT 1 FROM pg_available_extensions WHERE name = '${name}'`).out === '1'

export const hindsightMac: Component = {
  name: hindsight.name,
  cost: '1.7 GB of disk, 0.6 GB of memory while it runs, and a download of its Python packages and a 130 MB embedding model: a few minutes',
  without: hindsight.without,
  needs: `macOS 14, Apple's command line tools (Homebrew brings them), and ${DISK} GB of free disk while it is built`, trace: agentPath(NAME),
  ships: hindsight.ships!,
  settings: hindsight.settings!,

  async problems(release) {
    const problems: string[] = [], file = text(agentPath(NAME))
    if (file && !file.includes(MARK)) return [`${agentPath(NAME)} was not written by this installer`]
    if (!job(NAME)?.pid && !(await portFree(PORT))) problems.push(`port ${PORT} is taken by another program (lsof -nP -iTCP:${PORT} -sTCP:LISTEN names it): Hindsight needs it`)
    if (Number(read(['sw_vers', '-productVersion']).out.split('.')[0]) < 14) problems.push('Hindsight needs macOS 14 or newer')
    // Homebrew needs the same tools, so whoever has it has them.
    if (!(psql('SELECT 1').code === 0 && available('vector')) && read(['xcode-select', '-p']).code !== 0) problems.push('Hindsight\'s vector search is compiled here with Apple\'s command line tools, which are not installed: xcode-select --install')
    if (!built(buildDir(release))) {
      const { bavail, bsize } = statfsSync(homedir())
      if (bavail * bsize < DISK * 2 ** 30) problems.push(`Hindsight needs ${DISK} GB free to build, and there are ${(bavail * bsize / 2 ** 30).toFixed(1)}`)
    }
    return problems
  },

  steps({ release, env }): Step[] {
    const shipped = (path: string) => text(join(release, path)), url = env.LEARNER_HINDSIGHT_DATABASE_URL
    const asReader = (sql: string) => { if (!url) throw new Error('LEARNER_HINDSIGHT_DATABASE_URL is not set'); return psql(sql, { url }) }
    const model = modelIn(CACHE)
    /** The settings as shipped, with this Mac's directories and a database URL whose password is made once. */
    const settings = (database: string) => shipped('deploy/hindsight/hindsight.env.example').replaceAll('/var/lib/biztools-hindsight', HOME).replace(/^HINDSIGHT_API_DATABASE_URL=.*$/m, `HINDSIGHT_API_DATABASE_URL=${database}`)
    const databaseUrl = () => envFile(ENV).HINDSIGHT_API_DATABASE_URL
    const threads = String(Math.min(8, availableParallelism()))
    const agent = agentFile(NAME, {
      command: [join(INSTALL_ROOT, 'venv/bin/python'), '-m', 'hindsight_api.main', '--host', '127.0.0.1', '--port', String(PORT), '--workers', '1'], files: ['hindsight.env'], cwd: HOME, nice: 5,
      env: { PATH: `${join(INSTALL_ROOT, 'venv/bin')}:/usr/bin:/bin`, OMP_NUM_THREADS: threads, MKL_NUM_THREADS: threads, OPENBLAS_NUM_THREADS: threads },
    })
    const files = () => [{ path: ENV, content: settings(databaseUrl() ?? '') }, { path: agentPath(NAME), content: agent }]
    const write = (to: { path: string; content: string }[]) => { for (const f of to) if (f.path === ENV) writeSecret(ENV, f.content); else put(f.path, f.content) }
    return [
      {
        title: `Hindsight's database \`hindsight\` in this Mac's Postgres 17, with vector search (pgvector ${PGVECTOR.version}, compiled here if Postgres has none), and the role \`${READER}\` the server reads it with`,
        ok: () => databaseUrl() !== undefined && psql("SELECT count(*) FROM pg_extension WHERE extname IN ('vector', 'pg_trgm')", { url: databaseUrl()! }).out === '2' && asReader('SELECT 1').out === '1',
        run: async () => {
          await startPostgres()
          if (!available('vector')) await buildPgvector()
          if (!databaseUrl()) writeSecret(ENV, settings(`postgresql://hindsight:${randomBytes(24).toString('hex')}@127.0.0.1:5432/hindsight`))
          if (!url || new URL(url).username !== READER) throw new Error('LEARNER_HINDSIGHT_DATABASE_URL names a role of yours, and it does not answer')
          for (const [role, password] of [['hindsight', new URL(databaseUrl()!).password], [READER, new URL(url).password]] as const) {
            if (!sqlOk(`SELECT 1 FROM pg_roles WHERE rolname = '${role}'`)) sqlOk(`CREATE ROLE ${role}`)
            sqlOk(`ALTER ROLE ${role} LOGIN PASSWORD '${password}'`)
          }
          if (!sqlOk("SELECT 1 FROM pg_database WHERE datname = 'hindsight'")) sqlOk("CREATE DATABASE hindsight OWNER hindsight ENCODING 'UTF8' TEMPLATE template0")
          sqlOk('CREATE EXTENSION IF NOT EXISTS vector; CREATE EXTENSION IF NOT EXISTS pg_trgm;', 'hindsight')
        },
      },
      {
        title: 'the Hindsight runtime, built here from the release (Python and its packages; the one that runs stays)',
        ok: () => built(buildDir(release)),
        run: () => build(release),
      },
      {
        title: `the embedding model ${MODEL.id}, in ${CACHE}`,
        ok: model.ok,
        run: () => { mkdirSync(CACHE, { recursive: true }); return sh([python(buildDir(release)), '-c', model.fetch], { env: model.env }) },
      },
      {
        title: `Hindsight on 127.0.0.1:${PORT}, now and at each login`,
        ok: () => linked() === buildDir(release) && files().every((f) => text(f.path) === f.content)
          && startedAt(NAME) >= Math.floor(Math.max(lstatSync(INSTALL_ROOT).mtimeMs, ...files().map((f) => statSync(f.path).mtimeMs)) / 1000) && healthy(),
        run: async () => {
          const before = { build: linked(), files: files().map((f) => ({ path: f.path, content: text(f.path) })) }
          const start = async (dir: string, to: { path: string; content: string }[]) => {
            write(to)
            link(dir)
            await load(NAME)
            await until(NAME, healthy)
          }
          const dir = buildDir(release)
          try { await start(dir, files()) } catch (error) {
            if (!before.build || !built(before.build) || before.files.some((f) => !f.content)) throw error
            await start(before.build, before.files)
            throw new Error(`${(error as Error).message}. The Hindsight that ran before is back`)
          }
          for (const name of readdirSync(HOME)) if (name.startsWith('build-') && join(HOME, name) !== dir) rmSync(join(HOME, name), { recursive: true })
        },
      },
      {
        title: 'the server reads Hindsight\'s vectors through one view',
        ok: () => { const r = asReader('SELECT count(*) FROM (SELECT 1 FROM public.learner_learning_vectors LIMIT 1) one'); if (r.code !== 0) throw new Error(r.err); return true },
        run: () => { sqlOk(`\\set reader ${READER}\n${shipped('deploy/hindsight/learning-vector-read-view.sql')}`, 'hindsight') },
      },
    ]
  },
}
