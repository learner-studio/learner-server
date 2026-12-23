import { expect, test } from 'bun:test'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

// The comparison `pikku db check` and `pikku db generate` make for db/tables.ts against the migrations in
// db/postgres. It replays them in a throwaway PGlite database, or on
// PIKKU_SCRATCH_DATABASE_URL when set, and never opens the app's database. Not exported by @pikku/cli, hence the path.
const cli = fileURLToPath(new URL('../node_modules/@pikku/cli/dist/src/functions/db/local-db.js', import.meta.url))
const ROOT = fileURLToPath(new URL('.', import.meta.url)).replace(/\/db\/$/, '')

test('db/tables.ts matches the schema the migrations build: generate would write nothing', async () => {
  const { computeDeclaredTablesDrift } = await import(cli)
  const drift = await computeDeclaredTablesDrift({
    dialect: 'postgres', mode: 'pglite', rootDir: ROOT, outDir: join(ROOT, 'packages/functions/.pikku'), pgliteExtensions: [],
    migrationsDir: join(ROOT, 'db/postgres'), tablesFile: join(ROOT, 'db/tables.ts'),
  })
  expect(drift).toEqual({ pending: false, refusals: [], destructive: [], notes: [] })
}, 120_000)
