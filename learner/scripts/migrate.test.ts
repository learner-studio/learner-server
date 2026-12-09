import { afterAll, beforeEach, describe, expect, test } from 'bun:test'
import { createHash, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { Client } from 'pg'
import { adoptOldLedger } from './migrate.js'

/** The old runner's ledger is adopted into `sql_migrations` once, in a schema of its own on the test database. */
const base = process.env.TEST_DATABASE_URL
describe.skipIf(!base)('adoptOldLedger', () => {
  const schema = `adopt_${randomUUID().slice(0, 8)}`
  // Built on first use: Bun evaluates a skipped suite's body too, where `base` is undefined.
  let built: string | undefined
  const urlOf = () => (built ??= Object.assign(new URL(base!), { search: `?options=${encodeURIComponent(`-c search_path=${schema}`)}` }).toString())
  const q = async (sql: string) => {
    const db = new Client({ connectionString: urlOf() })
    await db.connect()
    try { return (await db.query(sql)).rows } finally { await db.end() }
  }
  const oldLedger = (names: string[]) => q(`CREATE TABLE learner_migrations (name varchar(255) PRIMARY KEY, timestamp varchar(255));
    CREATE TABLE learner_migrations_lock (id varchar(255) PRIMARY KEY);
    INSERT INTO learner_migrations VALUES ${names.map((n) => `('${n}', 'x')`).join(', ')}`)
  const tables = async () => (await q(`SELECT table_name FROM information_schema.tables WHERE table_schema='${schema}' ORDER BY 1`)).map((r) => r.table_name)

  beforeEach(() => q(`DROP SCHEMA IF EXISTS ${schema} CASCADE; CREATE SCHEMA ${schema}`))
  afterAll(() => q(`DROP SCHEMA IF EXISTS ${schema} CASCADE`))

  test('records each old name with its file hash, drops the old ledger, and is a no-op after', async () => {
    await oldLedger(['0001_baseline', '0002_workflows'])
    expect(await adoptOldLedger(urlOf())).toEqual(['0001_baseline.sql', '0002_workflows.sql'])
    const hash = (name: string) => createHash('sha256').update(readFileSync(join(import.meta.dirname, '../db/postgres', name))).digest('hex')
    expect(await q('SELECT name, hash FROM sql_migrations ORDER BY name')).toEqual(
      ['0001_baseline.sql', '0002_workflows.sql'].map((name) => ({ name, hash: hash(name) })))
    expect(await tables()).toEqual(['sql_migrations'])
    expect(await adoptOldLedger(urlOf())).toEqual([])
  })

  test('refuses a name db/postgres does not hold, and changes nothing', async () => {
    await oldLedger(['0001_baseline', '9999_gone'])
    await expect(adoptOldLedger(urlOf())).rejects.toThrow('9999_gone.sql')
    expect(await tables()).toEqual(['learner_migrations', 'learner_migrations_lock'])
  })
})
