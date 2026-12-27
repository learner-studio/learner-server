/** The Postgres 17 on this Mac's port 5432: Homebrew's or Postgres.app's, both of which make the user its superuser. Imports as in host.ts. */
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir, userInfo } from 'node:os'
import { dirname, join } from 'node:path'
import { read, sh } from '../steps.js'
import { portFree } from './host.js'
import { fetchInto } from './launchd.js'

/** Homebrew's program; an app started from the Finder does not have it on its PATH. */
export const brew = () => ['/opt/homebrew/bin/brew', '/usr/local/bin/brew'].find((path) => existsSync(path))
/** Homebrew's Postgres 17, installed or not; undefined without Homebrew. */
export const formula = () => { const program = brew(); return program && join(dirname(dirname(program)), 'opt/postgresql@17') }
export const NO_POSTGRES = 'Learner needs Postgres 17, and there is none on this Mac. It can install one with Homebrew, but Homebrew is not here either. Install Homebrew (https://brew.sh; it asks for your password) or Postgres.app with Postgres 17 (https://postgresapp.com), then try again. Or name a database elsewhere with --database-url-file'

export async function startPostgres() {
  if (!(await portFree(5432))) return
  const program = brew()
  if (!program) throw new Error(NO_POSTGRES)
  // It must not upgrade or clean up what else this Mac has from Homebrew.
  const env = { NONINTERACTIVE: '1', HOMEBREW_NO_INSTALL_UPGRADE: '1', HOMEBREW_NO_INSTALLED_DEPENDENTS_CHECK: '1', HOMEBREW_NO_INSTALL_CLEANUP: '1', HOMEBREW_NO_ENV_HINTS: '1' }
  if (!existsSync(formula()!)) await sh([program, 'install', 'postgresql@17'], { env })
  await sh([program, 'services', 'start', 'postgresql@17'], { env })
  for (const deadline = Date.now() + 60_000; await portFree(5432); await Bun.sleep(500)) if (Date.now() > deadline) throw new Error('Postgres 17 is installed but does not start: `brew services info postgresql@17` names its log')
}

const client = () => [join(formula() ?? '/', 'bin/psql'), '/Applications/Postgres.app/Contents/Versions/17/bin/psql', '/Applications/Postgres.app/Contents/Versions/latest/bin/psql'].find((path) => existsSync(path)) ?? 'psql'
/** SQL as the superuser, or as the role of `url`. It goes to stdin, and a password to the environment: neither is in an argument list. */
export function psql(sql: string, to: { database?: string; url?: string } = {}) {
  const url = to.url ? new URL(to.url) : undefined
  return read([client(), '-X', '-v', 'ON_ERROR_STOP=1', '-Atq'], { input: sql, env: {
    PGHOST: url?.hostname ?? '127.0.0.1', PGPORT: url?.port || '5432', PGUSER: url?.username ?? userInfo().username, PGPASSWORD: url?.password, PGDATABASE: url?.pathname.slice(1) ?? to.database ?? 'postgres', PGCONNECT_TIMEOUT: '5',
  } })
}
export const sqlOk = (sql: string, database?: string) => { const r = psql(sql, database ? { database } : {}); if (r.code !== 0) throw new Error(`psql: ${r.err}`); return r.out }

const PGVECTOR = { url: 'https://github.com/pgvector/pgvector/archive/refs/tags/v0.8.7.tar.gz', sha256: 'cac0b10c360f05b2d521200105ba3697e773d4cd3731f5a915a7e37ebe0bea85' }
/** Can the Postgres that runs do vector search (pgvector)? Postgres.app brings it; Homebrew's own pgvector is for newer Postgres only. */
export const hasPgvector = () => psql("SELECT 1 FROM pg_available_extensions WHERE name = 'vector'").out === '1'
/** Compile pgvector for the Postgres that runs, where it has none, and add it to `database`. */
export async function addPgvector(database: string) {
  if (!hasPgvector()) {
    const bin = sqlOk("SELECT setting FROM pg_config WHERE name = 'BINDIR'"), dir = mkdtempSync(join(tmpdir(), 'learner-pgvector-'))
    try {
      await fetchInto(dir, PGVECTOR)
      // The SDK this Mac has, not the one that Postgres was built with.
      const make = ['make', '-s', `PG_CONFIG=${join(bin, 'pg_config')}`, `PG_SYSROOT=${read(['xcrun', '--show-sdk-path']).out}`, 'with_llvm=no']
      await sh(make, { cwd: dir })
      await sh([...make, 'install'], { cwd: dir })
    } finally { rmSync(dir, { recursive: true, force: true }) }
  }
  sqlOk('CREATE EXTENSION IF NOT EXISTS vector', database)
}
