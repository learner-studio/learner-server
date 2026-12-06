// `pikku db migrate` on one database: applies learner/db/postgres and records each file in `sql_migrations`.
//   bun learner/scripts/migrate.ts            DATABASE_URL
//   bun learner/scripts/migrate.ts --test     TEST_DATABASE_URL
//   bun learner/scripts/migrate.ts --sim      learner_sim on DATABASE_URL's server (docs/specs/simulated-learner-experiment.md)
// A database the old runner migrated (ledger `learner_migrations`, before ALL-41) adopts that ledger first, once, in
// one transaction: every name it recorded goes into `sql_migrations` with its file's hash, and the old ledger is
// dropped. So any old-runner database, at any commit, migrates with this one command; `pikku db migrate` then
// applies only what the old runner never ran.
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Client } from 'pg'

const PROJECT = join(import.meta.dirname, '..')
const MIGRATIONS = join(PROJECT, 'db/postgres')
const CLI = join(PROJECT, '../node_modules/@pikku/cli/dist/bin/pikku.js')

/** The old ledger's names recorded in `sql_migrations` (the table as @pikku/migrator-sql creates it); [] when there is none. */
export async function adoptOldLedger(url: string): Promise<string[]> {
  const client = new Client({ connectionString: url })
  await client.connect()
  try {
    await client.query('BEGIN')
    await client.query(`SELECT pg_advisory_xact_lock(hashtext('learner-adopt-old-ledger'))`)
    if (!(await client.query(`SELECT to_regclass('learner_migrations') IS NOT NULL AS old`)).rows[0].old) { await client.query('ROLLBACK'); return [] }
    const names = (await client.query<{ name: string }>('SELECT name FROM learner_migrations ORDER BY name')).rows.map((r) => `${r.name}.sql`)
    const missing = names.filter((name) => !existsSync(join(MIGRATIONS, name)))
    if (missing.length) throw new Error(`learner_migrations records ${missing.join(', ')}, which db/postgres does not hold; nothing was changed`)
    await client.query('CREATE TABLE IF NOT EXISTS sql_migrations (name TEXT PRIMARY KEY, hash TEXT NOT NULL, applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW())')
    for (const name of names) {
      const hash = createHash('sha256').update(readFileSync(join(MIGRATIONS, name))).digest('hex')
      await client.query('INSERT INTO sql_migrations (name, hash) VALUES ($1, $2) ON CONFLICT (name) DO NOTHING', [name, hash])
    }
    await client.query('DROP TABLE IF EXISTS learner_migrations, learner_migrations_lock')
    await client.query('COMMIT')
    return names
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {})
    throw error
  } finally {
    await client.end()
  }
}

export async function migrate(url: string): Promise<void> {
  // One migrate at a time per database, adoption and `pikku db migrate` both: a second waits here instead of applying
  // the same pending file and failing on the ledger's primary key. A session lock, released when this client ends.
  const lock = new Client({ connectionString: url })
  await lock.connect()
  // `db migrate` writes generated db types too; they go to a temporary directory (CLEANUP #32), never learner/.pikku.
  const out = mkdtempSync(join(tmpdir(), 'learner-migrate-'))
  try {
    await lock.query(`SELECT pg_advisory_lock(hashtext('learner-migrate'))`)
    const adopted = await adoptOldLedger(url)
    if (adopted.length) console.info(`migrate: adopted the old runner's ledger (${adopted.length} migrations) into sql_migrations`)
    // The CLI loads createConfig, which with LEARNER_SIM=true points DATABASE_URL at learner_sim: never inherited here.
    const { LEARNER_SIM: _sim, ...inherited } = process.env
    const env = { ...inherited, DATABASE_URL: url, PIKKU_SKIP_TYPE_IDENTITY_CHECK: '1' }
    const proc = Bun.spawn(['bun', CLI, 'db', 'migrate', '--inspector', 'go', '-o', out], { cwd: PROJECT, env, stdout: 'pipe', stderr: 'pipe' })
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
