/**
 * Hindsight (deploy/hindsight, vendor/hindsight): the local vector store the semantic index calls. It runs as its own
 * user on 127.0.0.1:18925, makes no model call beyond a local embedding model, and keeps its vectors in a database of
 * its own on this machine's Postgres. The server reads them through one view, as the role `learner_vectors`.
 *
 * The runtime is built on the server, beside the one that runs, and the embedding model is fetched here, at install:
 * the service itself runs offline.
 */
import { randomBytes } from 'node:crypto'
import { existsSync, lstatSync, readdirSync, readlinkSync, renameSync, rmSync, statfsSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { availableParallelism, totalmem } from 'node:os'
import { join } from 'node:path'
import { read, sh, type Step } from '../steps.js'
import { active, alone, ETC, MARK, portFree, psql, sqlOk, startedAt, systemctl, text, unitPath, until, writeSecret } from './host.js'
import type { Component } from './index.js'

const UNIT = 'learner-hindsight', PORT = 18925, LINK = '/opt/learner-hindsight', HOME = '/var/lib/learner-hindsight', ENV = `${ETC}/hindsight.env`
const READER = 'learner_vectors'
/** GB free that a build needs: a build is 2.1 GB, and the one it replaces stays until the new one is healthy. */
const DISK = 3
/** The snapshot of the embedding model the server's tokenizer is pinned to (LEARNING_BGE_TOKENIZER). */
export const MODEL = { id: 'BAAI/bge-small-en-v1.5', revision: '5c38ec7c405ec4b44b94cc5a9bb96e735b38267a' }
/** The model in a cache directory: what must be there, and the Python that fetches it. */
export function modelIn(cache: string) {
  const dir = `${cache}/huggingface/hub/models--${MODEL.id.replace('/', '--')}`
  const files = ['model.safetensors', 'tokenizer.json', 'config.json', 'modules.json', '1_Pooling/config.json'].map((name) => `${dir}/snapshots/${MODEL.revision}/${name}`)
  return {
    ok: () => files.every((path) => existsSync(path)) && text(`${dir}/refs/main`) === MODEL.revision,
    // World-readable: the server's user reads the tokenizer from it. `refs/main` is how an offline load by name finds the snapshot.
    fetch: `import os, pathlib; os.umask(0o022)
from huggingface_hub import snapshot_download
snapshot_download('${MODEL.id}', revision='${MODEL.revision}', ignore_patterns=['onnx/*', 'pytorch_model.bin'])
ref = pathlib.Path(${JSON.stringify(`${dir}/refs/main`)}); ref.parent.mkdir(exist_ok=True); ref.write_text('${MODEL.revision}')`,
    env: { HF_HOME: `${cache}/huggingface`, HF_HUB_DISABLE_XET: '1' },
  }
}

const buildDir = (release: string) => {
  const r = read(['bash', join(release, 'deploy/hindsight/install.sh'), '--dir'])
  if (r.code !== 0) throw new Error(`deploy/hindsight/install.sh --dir: ${r.err}`)
  return r.out
}
const built = (dir: string) => existsSync(join(dir, 'COMPLETE'))
const linked = () => { try { return readlinkSync(LINK) } catch { return undefined } }
function link(target: string) {
  rmSync(`${LINK}.tmp`, { force: true })
  symlinkSync(target, `${LINK}.tmp`)
  renameSync(`${LINK}.tmp`, LINK)
}
const healthy = () => fetch(`http://127.0.0.1:${PORT}/health`, { signal: AbortSignal.timeout(3000) }).then((r) => r.ok, () => false)

/** The unit and settings as shipped, which are the dev box's, with this install's data directory and no more threads than it has. */
const own = (shipped: string) => shipped.replaceAll('/var/lib/biztools-hindsight', HOME).replace(/^(Environment=\w+_NUM_THREADS)=8$/gm, `$1=${Math.min(8, availableParallelism())}`)
export const unit = (shipped: string) => `${MARK}\n${own(shipped.slice(shipped.indexOf('[Unit]')))}`

/** A query as the role the server reads the vectors with. */
function asReader(url: string | undefined, sql: string) {
  if (!url) throw new Error('LEARNER_HINDSIGHT_DATABASE_URL is not set')
  const { hostname, port, username, password, pathname } = new URL(url)
  return read(['psql', '-X', '-v', 'ON_ERROR_STOP=1', '-Atq'], { input: sql, cwd: '/', env: { PGHOST: hostname, PGPORT: port, PGUSER: username, PGPASSWORD: password, PGDATABASE: pathname.slice(1) } })
}

export const hindsight: Component = {
  name: 'Hindsight',
  cost: '2.1 GB of disk, 0.6 GB of memory while it runs, and a download of its Python packages and a 130 MB embedding model: under a minute on a fast line, several on a slow one',
  without: 'Search by meaning in past sessions, and background grading, which finds its evidence with it. Live feedback still works.',
  needs: `uv, the Postgres extension pgvector, 2 GB of memory, and ${DISK} GB of free disk while it is built`, trace: unitPath(UNIT),
  ships: [
    'vendor/hindsight', 'deploy/hindsight', 'deploy/systemd/learner-hindsight.service',
    // What the server runs with Hindsight's Python (repoRoot in packages/core).
    'scripts/hindsight/learning-vector-query-embeddings.py', 'packages/core/src/lib/learning/learning-semantic-index-tokenize.py',
  ],

  async problems(release) {
    if (process.getuid?.() !== 0) return [] // the server says so itself, and the rest needs root to see
    const problems: string[] = [], file = text(unitPath(UNIT))
    if (file && !file.startsWith(MARK)) return [`${unitPath(UNIT)} was not written by this installer: this machine already runs Hindsight another way`]
    if (!active(UNIT) && !(await portFree(PORT))) problems.push(`port ${PORT} is taken by another program (ss -ltnp 'sport = :${PORT}' names it): Hindsight needs it`)
    const extensions = psql("SELECT name FROM pg_available_extensions WHERE name IN ('vector', 'pg_trgm')")
    if (extensions.code !== 0) problems.push('Hindsight keeps its vectors in Postgres 17 on this machine, and none runs here (Debian 13: apt install postgresql postgresql-17-pgvector)')
    else if (extensions.out.split('\n').length < 2) problems.push('Hindsight needs the Postgres extensions vector and pg_trgm (Debian 13: apt install postgresql-17-pgvector postgresql-contrib)')
    if (totalmem() < 1.8 * 2 ** 30) problems.push(`this machine has ${(totalmem() / 2 ** 30).toFixed(1)} GB of memory: the server with Hindsight needs 2 GB`)
    if (!built(buildDir(release))) {
      if (!Bun.which('uv')) problems.push('Hindsight is built with uv, which is not installed: curl -LsSf https://astral.sh/uv/install.sh | sudo env UV_INSTALL_DIR=/usr/local/bin UV_NO_MODIFY_PATH=1 sh')
      const { bavail, bsize } = statfsSync('/opt')
      if (bavail * bsize < DISK * 2 ** 30) problems.push(`Hindsight needs ${DISK} GB free in /opt to build, and there are ${(bavail * bsize / 2 ** 30).toFixed(1)}`)
    }
    return problems.map((problem) => `${problem}. Or pass --without-hindsight`)
  },

  settings: (current) => ({
    LEARNER_HINDSIGHT_DATABASE_URL: current.LEARNER_HINDSIGHT_DATABASE_URL ?? `postgres://${READER}:${randomBytes(24).toString('hex')}@127.0.0.1:5432/hindsight`,
    ...Object.fromEntries(['LEARNING_SEMANTIC_INDEX_ENABLED', 'LEARNING_SEMANTIC_INDEX_SCHEDULE_ENABLED', 'LEARNING_VECTOR_TURNS_READ_VIEW_ENABLED', 'LEARNING_VECTOR_TURNS_ENABLED']
      .map((key) => [key, current[key] ?? 'true'])),
  }),

  steps({ release, env }): Step[] {
    const shipped = (path: string) => text(join(release, path))
    const url = env.LEARNER_HINDSIGHT_DATABASE_URL
    const python = (dir: string) => join(dir, 'venv/bin/python')
    const files = () => [{ path: ENV, content: own(shipped('deploy/hindsight/hindsight.env.example')) }, { path: unitPath(UNIT), content: unit(shipped('deploy/systemd/learner-hindsight.service')) }]
    const model = modelIn(`${HOME}/cache`)
    return [
      {
        title: `Hindsight's user and database \`hindsight\`, and the role \`${READER}\` the server reads it with`,
        ok: () => read(['getent', 'passwd', 'hindsight']).code === 0 && existsSync(HOME)
          && psql("SELECT count(*) FROM pg_extension WHERE extname IN ('vector', 'pg_trgm')", 'hindsight').out === '2' && asReader(url, 'SELECT 1').out === '1',
        run: async () => {
          if (read(['getent', 'passwd', 'hindsight']).code !== 0) await sh(['useradd', '--system', '--user-group', '--home-dir', HOME, '--no-create-home', '--shell', '/usr/sbin/nologin', 'hindsight'])
          await sh(['install', '-d', '-m', '755', '-o', 'hindsight', '-g', 'hindsight', HOME, `${HOME}/cache`])
          // Hindsight itself comes in over the socket, as its own system user: no password.
          if (!sqlOk("SELECT 1 FROM pg_roles WHERE rolname = 'hindsight'")) sqlOk('CREATE ROLE hindsight LOGIN')
          if (!sqlOk("SELECT 1 FROM pg_database WHERE datname = 'hindsight'")) sqlOk("CREATE DATABASE hindsight OWNER hindsight ENCODING 'UTF8' TEMPLATE template0")
          sqlOk('CREATE EXTENSION IF NOT EXISTS vector; CREATE EXTENSION IF NOT EXISTS pg_trgm;', 'hindsight')
          const { username, password } = new URL(url!)
          if (username !== READER) throw new Error('LEARNER_HINDSIGHT_DATABASE_URL names a role of yours, and it does not answer')
          if (!sqlOk(`SELECT 1 FROM pg_roles WHERE rolname = '${READER}'`)) sqlOk(`CREATE ROLE ${READER}`)
          sqlOk(`ALTER ROLE ${READER} LOGIN PASSWORD '${password}'`)
        },
      },
      {
        title: 'the Hindsight runtime, built here from the release (Python and its packages; the one that runs stays)',
        ok: () => built(buildDir(release)),
        run: () => sh(alone('bash', join(release, 'deploy/hindsight/install.sh'), '--build')).catch(() => { throw new Error('its runtime could not be built (see above); a Hindsight that ran before still runs') }),
      },
      {
        title: `the embedding model ${MODEL.id}, in ${HOME}/cache`,
        ok: model.ok,
        run: () => sh(['runuser', '-u', 'hindsight', '--', 'env', ...Object.entries({ ...model.env, HOME }).map(([key, value]) => `${key}=${value}`), python(buildDir(release)), '-c', model.fetch], { cwd: '/' }),
      },
      {
        title: `${UNIT} on 127.0.0.1:${PORT}`,
        ok: async () => linked() === buildDir(release) && files().every((f) => text(f.path) === f.content) && active(UNIT)
          && startedAt(UNIT) >= Math.floor(Math.max(lstatSync(LINK).mtimeMs, ...files().map((f) => statSync(f.path).mtimeMs)) / 1000) && healthy(),
        run: async () => {
          const before = { build: linked(), files: files().map((f) => ({ path: f.path, content: text(f.path) })) }
          const start = async (build: string, to: { path: string; content: string }[]) => {
            for (const f of to) { if (f.path === ENV) writeSecret(ENV, f.content); else writeFileSync(f.path, f.content, { mode: 0o644 }) }
            link(build)
            await systemctl('daemon-reload')
            await systemctl('enable', '--quiet', UNIT)
            read(['systemctl', 'reset-failed', UNIT])
            await systemctl('restart', UNIT)
            await until(UNIT, healthy)
          }
          const build = buildDir(release)
          try { await start(build, files()) } catch (error) {
            if (!before.build || !built(before.build) || before.files.some((f) => !f.content)) throw error
            await start(before.build, before.files)
            throw new Error(`${(error as Error).message}. The Hindsight that ran before is back`)
          }
          for (const name of readdirSync('/opt')) if (name.startsWith('learner-hindsight-') && join('/opt', name) !== build) rmSync(join('/opt', name), { recursive: true })
        },
      },
      {
        title: 'the server reads Hindsight\'s vectors through one view',
        ok: () => { const r = asReader(url, 'SELECT count(*) FROM (SELECT 1 FROM public.learner_learning_vectors LIMIT 1) one'); if (r.code !== 0) throw new Error(r.err); return true },
        run: () => { sqlOk(`\\set reader ${READER}\n${shipped('deploy/hindsight/learning-vector-read-view.sql')}`, 'hindsight') },
      },
    ]
  },
}
