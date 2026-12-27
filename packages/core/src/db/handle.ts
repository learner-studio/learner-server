import { CompiledQuery, type Kysely } from 'kysely'
import { PikkuKysely } from '@pikku/kysely-postgres'
import postgres from 'postgres'
import type { DB } from './db.types.js'

/**
 * The one database handle every Learning module uses.
 *
 * Two views of ONE pool, kept from the original host because the ported code
 * depends on both:
 *  - `kysely` runs through CamelCasePlugin: typed query-builder code (services)
 *    reads `firstSeenAt`.
 *  - `query` / `withClient` are raw parameterised SQL with NO plugin: the raw
 *    SQL modules read rows exactly as Postgres names them (`first_seen_at`).
 * Do not "unify" them: every raw reader would silently get `undefined`.
 *
 * The runtime's handle is built in packages/functions/src/services.ts on the connection Pikku opened, and bound
 * once with `bindDatabase`; nothing in this repo reads DATABASE_URL by itself.
 */
export interface QueryResult<R> { rows: R[]; rowCount: number }
export interface QueryFn {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  <R = any>(sql: string, params?: ReadonlyArray<unknown>): Promise<QueryResult<R>>
}
export interface RawClient { query: QueryFn }
export interface DatabaseHandle {
  readonly url: string
  readonly kysely: Kysely<DB>
  readonly snake: Kysely<DB>
  readonly query: QueryFn
  withClient<T>(fn: (client: RawClient) => Promise<T>): Promise<T>
  close(): Promise<void>
}

const toResult = <R>(res: { rows: readonly R[]; numAffectedRows?: bigint }): QueryResult<R> => ({
  rows: res.rows as R[],
  rowCount: res.numAffectedRows != null ? Number(res.numAffectedRows) : res.rows.length,
})

/**
 * postgres.js's json/jsonb serializer, except that a JavaScript string is refused. Bound to a json/jsonb parameter
 * (an uncast column, or `$1::jsonb`), node-postgres stores the JSON the string holds and postgres.js stores a JSON
 * string, so on the release driver it lands double-encoded and reads back as a string. Throwing makes every such
 * write fail in tests and scripts; bind JSON as `$1::text::jsonb` or through `jsonbValue` instead.
 */
const REFUSE_JSON_TEXT = {
  to: 114, from: [114, 3802], parse: JSON.parse,
  serialize: (value: unknown) => {
    if (typeof value === 'string') throw new TypeError('A string bound as json/jsonb is double-encoded by postgres.js (the release driver): cast the parameter `::text::jsonb` or bind it with jsonbValue')
    return JSON.stringify(value)
  },
}

/**
 * A handle on its own connection (scripts, tests, a second database); the runtime's comes from `databaseOf`. It is
 * the connection the release build opens (`@pikku/deploy-standalone`: `PikkuKysely`, postgres.js), so tests run on
 * the driver that ships. `pikku dev` / `pikku serve` open node-postgres instead (CLEANUP #34): code that must hold on
 * both binds JSON through `jsonbValue` / `jsonbText` (`@pikku/kysely-postgres`), never a bare `JSON.stringify`.
 */
export function createDatabase(url: string, options: { max?: number; applicationName?: string } = {}): DatabaseHandle {
  const sql = postgres(url, { max: options.max ?? 20, connection: { application_name: options.applicationName ?? 'learner' }, onnotice: () => {}, types: { json: REFUSE_JSON_TEXT } })
  const quiet = { info: () => {}, warn: () => {}, error: (...args: unknown[]) => console.error(...args), debug: () => {} }
  const handle = databaseOf(url, new PikkuKysely(quiet as never, sql).kysely)
  // PikkuKysely never ends a client it was given: without this a script's process stays alive on its open pool.
  return { ...handle, async close() { await handle.close(); await sql.end() } }
}

/**
 * Both views over the connection of `base`, e.g. the one the Pikku runtime opened. `base` runs through
 * CamelCasePlugin (Pikku's does) and IS the handle's `kysely`, so services hand back the runtime's own instance.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function databaseOf(url: string, base: Kysely<any>): DatabaseHandle {
  const snake = base.withoutPlugins() as Kysely<DB>
  const kysely = base as Kysely<DB>
  const query: QueryFn = async (text, params = []) =>
    toResult(await snake.executeQuery(CompiledQuery.raw(text, params as unknown[])))
  return {
    url, kysely, snake, query,
    withClient: (fn) => snake.connection().execute((conn) => fn({
      query: async (text, params = []) => toResult(await conn.executeQuery(CompiledQuery.raw(text, params as unknown[]))),
    })),
    async close() { await base.destroy().catch(() => undefined) },
  }
}

let bound: DatabaseHandle | undefined
export function bindDatabase(handle: DatabaseHandle): DatabaseHandle { bound = handle; return handle }
export function database(): DatabaseHandle {
  if (!bound) throw new Error('No database bound: the process entry point must call bindDatabase()')
  return bound
}
export const isDatabaseBound = () => bound !== undefined
