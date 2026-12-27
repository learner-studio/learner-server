/**
 * The `habits` database of a server: habit events and calls from learner-desktop, apart from `learner` because
 * GrowthBook reads it. The installers make it in the Postgres they put `learner` in, with a role of its own that owns it;
 * a server whose DATABASE_URL is elsewhere, or that has a LEARNER_HABITS_DATABASE_URL of its own, is left as it is.
 */
import { randomBytes } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { Client } from 'pg'
import { ownHabits } from './components/host.js'
import type { Step } from './steps.js'

export const HABITS_SQL = 'db/habits'
const ROLE = 'learner_habits'

/** Its key in learner.env, made once. `databaseUrl`: what db.env holds now. */
export const habitsSettings = (current: Record<string, string>, databaseUrl: string | undefined, elsewhere: boolean): Record<string, string> =>
  (current.LEARNER_HABITS_DATABASE_URL || elsewhere || !/@127\.0\.0\.1:5432\/learner$|^$/.test(databaseUrl ?? '') ? {} : { LEARNER_HABITS_DATABASE_URL: `postgres://${ROLE}:${randomBytes(24).toString('hex')}@127.0.0.1:5432/habits` })

async function asOwner<T>(url: string, work: (client: Client) => Promise<T>): Promise<T> {
  const client = new Client({ connectionString: url, connectionTimeoutMillis: 5000 })
  try { await client.connect(); return await work(client) } finally { await client.end().catch(() => {}) }
}

/** `admin` runs one statement as a Postgres administrator and returns the first value of its answer, or ''. */
export function habitsSteps(url: string | undefined, release: string, admin: (sql: string) => string | Promise<string>): Step[] {
  if (!url || !ownHabits(url)) return []
  return [{
    title: 'database `habits`, for the habit events and calls that the desktop app sends',
    ok: () => asOwner(url, async (client) => (await client.query("SELECT to_regclass('habit_events') IS NOT NULL AND to_regclass('call_transcripts') IS NOT NULL AS there")).rows[0].there),
    run: async () => {
      const owner = await admin("SELECT pg_get_userbyid(datdba) FROM pg_database WHERE datname = 'habits'")
      if (owner && owner !== ROLE) throw new Error('Postgres already has a database `habits` that is not this installer\'s: name it, or another one, as LEARNER_HABITS_DATABASE_URL in learner.env')
      if (!(await admin(`SELECT 1 FROM pg_roles WHERE rolname = '${ROLE}'`))) await admin(`CREATE ROLE ${ROLE}`)
      await admin(`ALTER ROLE ${ROLE} LOGIN PASSWORD '${new URL(url).password}'`)
      if (!owner) await admin(`CREATE DATABASE habits OWNER ${ROLE} ENCODING 'UTF8' TEMPLATE template0`)
      const dir = join(release, HABITS_SQL)
      await asOwner(url, async (client) => { for (const file of readdirSync(dir).sort()) await client.query(readFileSync(join(dir, file), 'utf8')) })
    },
  }]
}
