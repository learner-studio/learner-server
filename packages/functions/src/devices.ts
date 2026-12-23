import { randomUUID } from 'node:crypto'
import { APIError } from 'better-auth/api'
import { CompiledQuery, type Kysely } from 'kysely'
import type { DB } from '@learner/core/db/db.types.js'
import type { DatabaseHandle } from '@learner/core/db/handle.js'
import { ForbiddenError, NotFoundError } from '@learner/core/runtime/errors.js'
import type { Auth } from './auth.js'

/**
 * Machine credentials and test devices (docs/specs/server-desktop-pairing.md, round 2).
 * The one place a device or CI key is minted (mint-api-key.ts, exchangeDeviceSession)
 * and the one place a test device and everything it wrote is deleted.
 */

/**
 * One more API key for a machine user (`<clientId>@devices…` or the CI minter), creating the user when absent
 * unless `create` is false: a test device's user must already exist, or a sweep that purged it before this
 * mint would see it recreated as a plain device user (spec, round 2).
 */
export async function mintMachineKey(kysely: Kysely<DB>, auth: Pick<Auth, 'api'>, email: string, keyName: string, create = true) {
  let user = await kysely.selectFrom('user').select('id').where('email', '=', email).executeTakeFirst()
  if (!user && !create) throw new NotFoundError(`${email} no longer exists (revoked or expired before its key was minted)`)
  if (!user) {
    const now = new Date()
    user = await kysely.insertInto('user').values({ id: randomUUID(), name: keyName, email, emailVerified: true, createdAt: now, updatedAt: now })
      .returning('id').executeTakeFirstOrThrow()
  }
  const created = await auth.api.createApiKey({ body: { userId: user.id, name: keyName } })
  return { userId: user.id, keyId: created.id, key: created.key }
}

type SessionStore = Pick<Awaited<Auth['$context']>['internalAdapter'], 'createSession' | 'deleteSession'>

/**
 * Run Better Auth's approval endpoints as `userId`. They approve only for a session read from a cookie or bearer, never
 * an API key, so this signs the user in for one minute, server-side, and signs it out after; a kill in between leaves
 * only the rest of that minute (auth.ts keeps Better Auth from extending it). Who may approve which code is still the
 * guard's decision (auth.ts assertDeviceApprover): its refusal is a 403, not the 401 every other Better Auth error maps
 * to in services.ts.
 */
export async function asApprover<T>(auth: { $context: Promise<{ internalAdapter: SessionStore }> }, userId: string, body: (headers: Headers) => Promise<T>): Promise<T> {
  const internal = (await auth.$context).internalAdapter
  const { token } = await internal.createSession(userId, false, { expiresAt: new Date(Date.now() + 60_000) }, true)
  try {
    return await body(new Headers({ authorization: `Bearer ${token}` }))
  } catch (error) {
    throw error instanceof APIError && error.status === 'FORBIDDEN' ? new ForbiddenError(error.body?.message ?? 'forbidden') : error
  } finally {
    await internal.deleteSession(token)
  }
}

/**
 * Everything revoked test devices wrote ($1: one client id, or null for every tombstone), keyed ONLY by
 * the users whose email is the device's own (`<client_id>@devices…`: the one created with the row, or one
 * recreated after it, which never gets a session) and by the row's user id once that user is gone. A row
 * naming any other user unlocks nothing. Idempotent: the sweep runs it each tick, which also removes a
 * heartbeat row or key that landed after the revoke. Deletes run in FK order.
 */
const PURGE = [
  `SELECT d.client_id, u.id AS user_id FROM learner_test_devices d JOIN "user" u ON u.email = d.client_id || '@devices.learner.invalid'
    WHERE d.revoked_at IS NOT NULL AND ($1::text IS NULL OR d.client_id = $1)
    UNION SELECT d.client_id, d.user_id FROM learner_test_devices d
    WHERE d.revoked_at IS NOT NULL AND ($1::text IS NULL OR d.client_id = $1) AND NOT EXISTS (SELECT 1 FROM "user" u WHERE u.id = d.user_id)`,
  `DELETE FROM learning_notification_feedback WHERE run_id IN (SELECT run_id FROM learning_concept_assessment_runs WHERE user_id IN (SELECT user_id FROM t))`,
  `DELETE FROM learning_concept_assessment_receipts WHERE run_id IN (SELECT run_id FROM learning_concept_assessment_runs WHERE user_id IN (SELECT user_id FROM t))`,
  `DELETE FROM learning_concept_assessment_runs WHERE user_id IN (SELECT user_id FROM t)`,
  `DELETE FROM apikey WHERE reference_id IN (SELECT user_id FROM t)`,
  `DELETE FROM learner_desktop_devices d USING t WHERE d.client_id = t.client_id AND d.user_id = t.user_id`,
  `DELETE FROM "user" u USING t WHERE u.id = t.user_id`,
]

/**
 * Revoke one test device (`clientId`) or every expired one (null), then purge what every revoked
 * one wrote, in one transaction. Marking first takes the row lock a concurrent seed holds, so a
 * seed either lands before (and is purged) or sees the row revoked. Returns the ids revoked now.
 */
export async function revokeTestDevices(db: DatabaseHandle, clientId: string | null): Promise<string[]> {
  return db.snake.transaction().execute(async (trx) => {
    const q = <R>(text: string) => trx.executeQuery<R>(CompiledQuery.raw(text, [clientId]))
    const marked = await q<{ client_id: string }>(`UPDATE learner_test_devices SET revoked_at = now()
      WHERE revoked_at IS NULL AND (client_id = $1 OR ($1::text IS NULL AND expires_at <= now())) RETURNING client_id`)
    const [select, ...deletes] = PURGE
    // The assessment tables' immutability trigger admits these deletes only for a revoked test device's runs (0040).
    await trx.executeQuery(CompiledQuery.raw(`SELECT set_config('learner.test_device_purge', 'on', true)`))
    for (const statement of deletes) await q(`WITH t AS (${select}) ${statement}`)
    return marked.rows.map((r) => r.client_id)
  })
}
