// `pikku db migrate` on one database: applies db/postgres and records each file in `sql_migrations`.
//   bun scripts/migrate.ts            DATABASE_URL
//   bun scripts/migrate.ts --test     TEST_DATABASE_URL
//   bun scripts/migrate.ts --sim      learner_sim on DATABASE_URL's server (docs/specs/simulated-learner-experiment.md)
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Client } from 'pg'
import { PIKKU_CLI } from './pikku.js'

const PROJECT = join(import.meta.dirname, '..')

export async function migrate(url: string): Promise<void> {
  // One migrate at a time per database: a second waits here instead of applying the same pending file and failing on the ledger's primary key. A session lock, released when this client ends.
  const lock = new Client({ connectionString: url })
  await lock.connect()
  // `db migrate` writes generated db types too; they go to a temporary directory (CLEANUP #32), never .pikku.
  const out = mkdtempSync(join(tmpdir(), 'learner-migrate-'))
  try {
    await lock.query(`SELECT pg_advisory_lock(hashtext('learner-migrate'))`)
    // The CLI loads createConfig, which with LEARNER_SIM=true points DATABASE_URL at learner_sim: never inherited here.
    const { LEARNER_SIM: _sim, ...inherited } = process.env
    const env = { ...inherited, DATABASE_URL: url, PIKKU_SKIP_TYPE_IDENTITY_CHECK: '1' }
    const proc = Bun.spawn(['bun', PIKKU_CLI, 'db', 'migrate', '--inspector', 'go', '-o', out], { cwd: PROJECT, env, stdout: 'pipe', stderr: 'pipe' })
    const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited])
    if (code !== 0) throw new Error(`pikku db migrate failed (${code}):\n${stdout}${stderr}`)
  } finally {
    rmSync(out, { recursive: true, force: true })
    await lock.end()
  }
}

if (import.meta.main) {
  const flag = process.argv[2]
  const url = flag === '--test' ? process.env.TEST_DATABASE_URL : process.env.DATABASE_URL
  if (!url) throw new Error('DATABASE_URL (or TEST_DATABASE_URL with --test) is required')
  await migrate(flag === '--sim' ? Object.assign(new URL(url), { pathname: '/learner_sim' }).toString() : url)
}
