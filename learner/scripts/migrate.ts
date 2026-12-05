// `pikku db migrate` on one database: applies learner/db/postgres (ledger `sql_migrations`). The CLI reads the
// database from the project config (LEARNER_DATABASE_URL ?? DATABASE_URL), so both are set to the target.
//   bun learner/scripts/migrate.ts            DATABASE_URL
//   bun learner/scripts/migrate.ts --test     TEST_DATABASE_URL
//   bun learner/scripts/migrate.ts --sim      learner_sim on DATABASE_URL's server (docs/specs/simulated-learner-experiment.md)
// A database the old runner (`learner_migrations`) migrated is baselined once instead: CLAUDE.md, "Migrations".
import { join } from 'node:path'

const PROJECT = join(import.meta.dirname, '..')
const CLI = join(PROJECT, '../node_modules/@pikku/cli/dist/bin/pikku.js')

export async function migrate(url: string): Promise<void> {
  const env = { ...process.env, DATABASE_URL: url, LEARNER_DATABASE_URL: url, PIKKU_SKIP_TYPE_IDENTITY_CHECK: '1' }
  const proc = Bun.spawn(['bun', CLI, 'db', 'migrate', '--inspector', 'go'], { cwd: PROJECT, env, stdout: 'pipe', stderr: 'pipe' })
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited])
  if (code !== 0) throw new Error(`pikku db migrate failed (${code}):\n${(out + err).split('\n').filter((l) => !l.startsWith('Could not convert Zod schema')).join('\n')}`)
}

if (import.meta.main) {
  const flag = process.argv[2]
  const url = flag === '--test' ? process.env.TEST_DATABASE_URL : process.env.DATABASE_URL
  if (!url) throw new Error('DATABASE_URL (or TEST_DATABASE_URL with --test) is required')
  await migrate(flag === '--sim' ? Object.assign(new URL(url), { pathname: '/learner_sim' }).toString() : url)
}
