import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { createHmac, randomBytes, randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { Client } from 'pg'
import { DEVICE_GRANT_TYPE, DeviceCodeResponse, DeviceTokenResponse } from '@learner/contract'
import { database } from '@learner/core/db/handle.js'
import { metaDbQuery } from '@learner/core/lib/db-metadata/_shared.js'
import { graderNoise } from '@learner/core/lib/learning/grader-noise.js'
import { masteryNotifications } from '@learner/core/lib/learning/mastery-notifications.js'
import { ForbiddenError, NotFoundError, TooManyRequestsError, UnauthorizedError, UnprocessableContentError } from '@learner/core/runtime/errors.js'
import type { Session } from '@learner/core/runtime/index.js'
import { CI_MINT_EMAIL, createAuth, deviceEmail, pairingSession, sessionForUser } from '../../auth.js'
import { mintMachineKey } from '../../devices.js'
import { resolveEndpoints } from '../../pairing.js'
import { confirmDeviceKey, decidePairing, exchangeDeviceSession, getLearnerDesktopStatus, getPairingEndpoints, recordAppHeartbeat } from './learner-desktop.function.js'
import { getBaselineStatus, getMasteryNotifications, masteryLearnerFor, recordNotificationFeedback } from './mastery-notifications.function.js'
import { createTestDevice, MAX_LIVE_TEST_DEVICES, MAX_TEST_DEVICES_PER_HOUR, revokeTestDevice, SEED_QUOTE, seedMasteryGain, sweepTestDevices, TEST_DEVICE_GAIN_RULE } from './test-devices.function.js'
import { call } from '../../../test/fixtures/call.js'

// Pairing through Better Auth's device authorization, and CI test devices, end to end on a migrated database
// (docs/specs/server-desktop-pairing.md). Keys, tokens and codes are throwaway, and still never printed: assertions
// compare them, they never show them. The shared learner_test gets new migrations only at deploy; pre-push and CI
// migrate a fresh database.
const migrated = process.env.TEST_DATABASE_URL
  ? (await metaDbQuery<{ present: boolean }>(`SELECT to_regclass('public.device_code') IS NOT NULL AS present`)).rows[0]?.present === true
  : false
describe.skipIf(!migrated)('pairing and CI test devices (learner_test)', () => {
  const db = database()
  const secret = 'test-devices-integration-secret-0123456789'
  const ADMIN = 'td-admin@admins.learner.invalid'
  const authConfig = { baseUrl: 'http://127.0.0.1:3010', adminEmails: [ADMIN], pairingCodeTtlSeconds: 600, endpoints: { web: null } }
  const auth = createAuth(db.kysely, authConfig, secret)
  const logs: string[] = []
  const logger = { info: (o: unknown) => logs.push(JSON.stringify(o)), warn: () => {}, error: () => {}, debug: () => {} }
  const config = { ...authConfig, endpoints: resolveEndpoints({ port: 3010, servesWeb: false, publicApiUrl: 'https://h.example.org/learner-api' }) }
  const services = { db, kysely: db.kysely, config, logger, auth: async () => auth } as never
  const ctx = (session?: Session) => ({ session }) as never
  /** A native function's body is typed `Out | void`; these call it directly with its output always returned. */
  const out = <T>(p: Promise<T | void>) => p as Promise<T>
  const sessionOf = async (key: string) => {
    const verified = await auth.api.verifyApiKey({ body: { key } })
    return verified.valid && verified.key ? sessionForUser(db.kysely, authConfig, verified.key.referenceId) : undefined
  }

  // The device's side, over HTTP as the desktop calls it: no credential until the exchange.
  const http = (path: string, body?: object, headers: Record<string, string> = {}) => auth.handler(new Request(`${authConfig.baseUrl}/api/auth${path}`, body
    ? { method: 'POST', headers: { 'content-type': 'application/json', origin: authConfig.baseUrl, ...headers }, body: JSON.stringify(body) } : { headers }))
  const requestCode = async (clientId: string) => DeviceCodeResponse.parse(await (await http('/device/code', { client_id: clientId })).json())
  /** One poll, as a desktop waiting its interval makes it (the interval itself is Better Auth's). */
  const poll = async (clientId: string, deviceCode: string) => {
    await metaDbQuery(`UPDATE device_code SET last_polled_at = NULL WHERE device_code = $1`, [deviceCode])
    const res = await http('/device/token', { grant_type: DEVICE_GRANT_TYPE, device_code: deviceCode, client_id: clientId })
    return { status: res.status, body: await res.json() as Record<string, string> }
  }
  /** The pairing session a token is, as the session middleware maps it. */
  const asPairing = async (accessToken: string) => pairingSession((await auth.api.getSession({ headers: new Headers({ authorization: `Bearer ${accessToken}` }) }))!)!
  const exchange = (session: Session, clientId: string) => out(call(exchangeDeviceSession, services, { clientId }, ctx(session)))
  const confirm = (session: Session, clientId: string) => out(call(confirmDeviceKey, services, { clientId }, ctx(session)))

  // The approver's side: a signed-in person (a Better Auth session, as the web app's cookie carries it).
  const signedIn = async (email: string) => {
    const user = await db.kysely.selectFrom('user').select('id').where('email', '=', email).executeTakeFirst()
      ?? await db.kysely.insertInto('user').values({ id: randomUUID(), name: email, email, emailVerified: true, createdAt: new Date(), updatedAt: new Date() }).returning('id').executeTakeFirstOrThrow()
    const s = await (await auth.$context).internalAdapter.createSession(user.id)
    return new Headers({ authorization: `Bearer ${s.token}` })
  }
  const decide = async (headers: Headers, userCode: string, verdict: 'approve' | 'deny' = 'approve') => {
    await auth.api.deviceVerify({ query: { user_code: userCode }, headers })
    return verdict === 'approve' ? auth.api.deviceApprove({ body: { userCode }, headers }) : auth.api.deviceDeny({ body: { userCode }, headers })
  }
  let admin: Headers
  let ciMint: Session

  /** The whole flow for one device: a code, the approval, one poll, the exchange, the confirm. */
  const pair = async (clientId: string, approve: (userCode: string) => Promise<unknown>) => {
    const code = await requestCode(clientId)
    await approve(code.user_code)
    const token = DeviceTokenResponse.parse((await poll(clientId, code.device_code)).body)
    const pairing = await asPairing(token.access_token)
    const { apiKey } = await exchange(pairing, clientId)
    await confirm(pairing, clientId)
    return { clientId, key: apiKey, session: (await sessionOf(apiKey))! }
  }
  const pairReal = (clientId: string) => pair(clientId, (userCode) => decide(admin, userCode))
  const testId = (runId: string) => `ci-${runId}-${randomBytes(4).toString('hex')}`
  const approveTest = (userCode: string, ttlMinutes = 30) => out(call(createTestDevice, services, { userCode, ttlMinutes }, ctx(ciMint)))
  const create = async (runId = 'run-1') => {
    let expiresAt = ''
    const paired = await pair(testId(runId), async (userCode) => { expiresAt = (await approveTest(userCode)).expiresAt })
    return { ...paired, expiresAt }
  }
  /** Approved, not exchanged: what createTestDevice alone leaves (the caps count these). */
  const approved = async (runId: string) => approveTest((await requestCode(testId(runId))).user_code, 5)
  const seed = (clientId: string, conceptId?: string) => out(call(seedMasteryGain, services, { clientId, ...(conceptId ? { conceptId } : {}) }, ctx()))
  const userIdOf = async (clientId: string) => (await metaDbQuery<{ id: string }>(`SELECT id FROM "user" WHERE email = $1`, [deviceEmail(clientId)])).rows[0]?.id
  const keysOf = async (clientId: string) => (await metaDbQuery(`SELECT 1 FROM apikey k JOIN "user" u ON u.id = k.reference_id WHERE u.email = $1`, [deviceEmail(clientId)])).rowCount
  /** Every row keyed to a user, as the purge must leave none. */
  const footprint = async (userId: string, clientId: string) => (await metaDbQuery<Record<string, number>>(`SELECT
      (SELECT count(*)::int FROM "user" WHERE id = $1) AS users, (SELECT count(*)::int FROM apikey WHERE reference_id = $1) AS keys,
      (SELECT count(*)::int FROM learning_concept_assessment_runs WHERE user_id = $1) AS runs,
      (SELECT count(*)::int FROM learning_concept_assessment_receipts t JOIN learning_concept_assessment_runs r USING (run_id) WHERE r.user_id = $1) AS receipts,
      (SELECT count(*)::int FROM learning_notification_feedback f JOIN learning_concept_assessment_runs r USING (run_id) WHERE r.user_id = $1) AS feedback,
      (SELECT count(*)::int FROM learning_concept_assessment_replicate_summaries s JOIN learning_concept_assessment_runs r USING (run_id) WHERE r.user_id = $1) AS summaries,
      (SELECT count(*)::int FROM learner_desktop_devices WHERE client_id = $2) AS devices`, [userId, clientId])).rows[0]!
  const beat = (session: Session, clientId: string) => call(recordAppHeartbeat, services, { clientId, appVersion: 't', captureState: 'recording', outboxDepth: 0, detail: {}, pairing: { apiUrlInUse: 'http://127.0.0.1:3010', services: [] } }, ctx(session))
  const removeDevice = async (clientId: string) => {
    const userId = await userIdOf(clientId)
    await metaDbQuery(`DELETE FROM learner_desktop_devices WHERE client_id = $1`, [clientId])
    if (userId) await metaDbQuery(`DELETE FROM "user" WHERE id = $1`, [userId]).then(() => metaDbQuery(`DELETE FROM apikey WHERE reference_id = $1`, [userId]))
  }
  const wipe = async () => {
    await metaDbQuery(`UPDATE learner_test_devices SET expires_at = now() - interval '1 second' WHERE revoked_at IS NULL`)
    await call(sweepTestDevices, services, undefined, ctx())
    await metaDbQuery(`DELETE FROM learner_test_devices`)
    await metaDbQuery(`DELETE FROM device_code`)
  }
  beforeAll(async () => {
    admin = await signedIn(ADMIN)
    ciMint = (await sessionForUser(db.kysely, authConfig, (await mintMachineKey(db.kysely, auth, CI_MINT_EMAIL, 'ci-mint')).userId))!
  })
  beforeEach(async () => { await wipe(); logs.length = 0 })
  afterAll(async () => {
    await wipe()
    for (const email of [ADMIN, CI_MINT_EMAIL]) await metaDbQuery(`DELETE FROM apikey WHERE reference_id IN (SELECT id FROM "user" WHERE email = $1)`, [email])
      .then(() => metaDbQuery(`DELETE FROM "user" WHERE email = $1`, [email]))
  })

  test('a test device: the minter approves its code, it exchanges for a key that works as that device only, confined, never logged', async () => {
    // The longest runId the contract allows: its key name (device:ci-<runId>-<8 hex>, 59 chars) is past Better Auth's default 32.
    expect((await create('a'.repeat(40))).session.scopes).toEqual(['device:test'])
    const d = await create('12345-1')
    expect(/^ci-12345-1-[0-9a-f]{8}$/.test(d.clientId)).toBe(true)
    expect(Date.parse(d.expiresAt) - Date.now()).toBeGreaterThan(29 * 60_000)
    expect(d.session.scopes).toEqual(['device:test'])
    expect(d.session.userId).toBe((await userIdOf(d.clientId))!)
    // As that device and no other.
    await expect(Promise.resolve().then(() => call(getPairingEndpoints, services, { clientId: 'ben-mbp' }, ctx(d.session)))).rejects.toThrow('not ben-mbp')
    expect(logs.length).toBeGreaterThan(0)
    expect(logs.some((line) => line.includes(d.key))).toBe(false)
  })

  test('the key dies at its TTL before any sweep, and the sweep leaves an unexpired device alone', async () => {
    const live = await create(), old = await create()
    await metaDbQuery(`UPDATE learner_test_devices SET expires_at = now() - interval '1 second' WHERE client_id = $1`, [old.clientId])
    expect(await sessionOf(old.key)).toBeUndefined()
    await call(sweepTestDevices, services, undefined, ctx())
    expect(await footprint(old.session.userId, old.clientId)).toEqual({ users: 0, keys: 0, runs: 0, receipts: 0, feedback: 0, summaries: 0, devices: 0 })
    expect((await sessionOf(live.key))?.scopes).toEqual(['device:test'])
    // Tombstones stay a day (the rate limit counts them), then go.
    await metaDbQuery(`UPDATE learner_test_devices SET revoked_at = now() - interval '25 hours' WHERE client_id = $1`, [old.clientId])
    await call(sweepTestDevices, services, undefined, ctx())
    expect((await metaDbQuery(`SELECT client_id FROM learner_test_devices`)).rows).toEqual([{ client_id: live.clientId }])
  })

  test('a test device reads and writes only its own seeded mastery, never another learner\'s', async () => {
    const a = await create('a'), b = await create('b')
    const seeded = await seed(a.clientId)
    const other = await seed(b.clientId)
    expect(await masteryLearnerFor(services, a.session)).toBe(a.session.userId)
    const feed = await masteryNotifications(metaDbQuery, a.session.userId, { since: null, limit: 20 }, TEST_DEVICE_GAIN_RULE)
    expect(feed.map((n) => [n.runId, n.kind, n.conceptId, n.completedAt])).toEqual([[seeded.runId, 'gain', seeded.conceptId, seeded.completedAt]])
    expect(await call(recordNotificationFeedback, services, { runId: other.runId, action: 'opened' }, ctx(a.session))).toMatchObject({ recorded: false })
    expect(await call(recordNotificationFeedback, services, { runId: seeded.runId, action: 'opened' }, ctx(a.session))).toMatchObject({ recorded: true })
    // A second seed takes a concept the device has not read, so it is announced too; a concept it has read is refused.
    expect((await seed(a.clientId)).conceptId).not.toBe(seeded.conceptId)
    await expect(seed(a.clientId, seeded.conceptId)).rejects.toThrow('already has a reading')
  })

  test('MasteryE2E: a seeded 50 % -> 65 % gain passes the real feed, chance gate included, for that device only', async () => {
    const d = await create('mastery'), other = await create('other')
    const noiseBefore = await graderNoise(metaDbQuery)
    const s = await seed(d.clientId)
    const feed = async (since: string | null, session = d.session) => (await call(getMasteryNotifications, services, { since, limit: 20 }, ctx(session))).notifications
    // The feed job's first run: one new, exactly the seeded run, "▲ 50% → 65%", with the fixed synthetic quote.
    expect(await feed(null)).toEqual([{ runId: s.runId, conceptId: s.conceptId, conceptName: expect.any(String), kind: 'gain',
      percent: 65, previousPercent: 50, delta: 15, confidence: 'medium', completedAt: s.completedAt, quote: SEED_QUOTE }])
    expect(await feed(s.completedAt)).toEqual([])
    expect(await feed(null, other.session)).toEqual([])
    // The declared calibration reaches test-device sessions only: the same rows under the owner's scopes stay withheld.
    expect(await feed(null, { ...d.session, scopes: ['admin'] })).toEqual([])
    // The same rows under a real learner's calibration are withheld: the rows do not get past the rule, the declared calibration does.
    expect(await masteryNotifications(metaDbQuery, d.session.userId, { since: null, limit: 20 })).toEqual([])
    const baseline = await call(getBaselineStatus, services, {}, ctx(d.session))
    expect(baseline.learning).toBeObject()
    expect(baseline.coach).toBeNull()
    // Even with a habits database configured, a test device never reads the owner's coach baseline.
    const habitsOn = { db, kysely: db.kysely, logger, config: { ...config, habitsDatabaseUrl: 'postgres://unused' }, learnerDesktopHabits: () => { throw new Error('test device read the habits database') } } as never
    expect((await call(getBaselineStatus, habitsOn, {}, ctx(d.session))).coach).toBeNull()
    const opened = await call(recordNotificationFeedback, services, { runId: s.runId, action: 'opened' }, ctx(d.session))
    expect(opened).toMatchObject({ recorded: true })
    for (const _ of [1, 2]) expect(await call(recordNotificationFeedback, services, { runId: s.runId, action: 'opened' }, ctx(d.session))).toEqual(opened)
    // Seeded replicate gradings never reach the grader-noise estimate every real learner's rule reads.
    expect(await graderNoise(metaDbQuery)).toEqual(noiseBefore)
  })

  test('revoke deletes the device and every row it wrote, and nothing of a real device with a test-shaped id', async () => {
    const d = await create()
    const { runId } = await seed(d.clientId)
    await call(recordNotificationFeedback, services, { runId, action: 'nice' }, ctx(d.session))
    await beat(d.session, d.clientId)
    expect(await footprint(d.session.userId, d.clientId)).toEqual({ users: 1, keys: 1, runs: 14, receipts: 14, feedback: 1, summaries: 14, devices: 1 })
    expect(await call(revokeTestDevice, services, { clientId: d.clientId }, ctx())).toEqual({ revoked: true })
    expect(await footprint(d.session.userId, d.clientId)).toEqual({ users: 0, keys: 0, runs: 0, receipts: 0, feedback: 0, summaries: 0, devices: 0 })
    expect(await sessionOf(d.key)).toBeUndefined()
    // A device user with a test-shaped id but no learner_test_devices row (the exchange never creates a ci- user,
    // so only a purge-then-recreate could make one): it gets no session, and revoke and seed refuse it alike.
    const real = 'ci-real-0badc0de'
    const { userId } = await mintMachineKey(db.kysely, auth, deviceEmail(real), `device:${real}`)
    expect(await sessionForUser(db.kysely, authConfig, userId)).toBeUndefined()
    await metaDbQuery(`INSERT INTO learner_desktop_devices(client_id, user_id, app_version, capture_state, outbox_depth) VALUES ($1, $2, 't', 'recording', 0)`, [real, userId])
    expect(await call(revokeTestDevice, services, { clientId: real }, ctx())).toEqual({ revoked: false })
    expect(await call(revokeTestDevice, services, { clientId: 'ci-nobody-00000000' }, ctx())).toEqual({ revoked: false })
    await expect(seed(real)).rejects.toBeInstanceOf(NotFoundError)
    await expect(seed('ci-nobody-00000000')).rejects.toThrow(`ci-nobody-00000000 is not a live test device`)
    await call(sweepTestDevices, services, undefined, ctx())
    expect(await footprint(userId, real)).toMatchObject({ users: 1, keys: 1, devices: 1 })
    await metaDbQuery(`DELETE FROM learner_desktop_devices WHERE client_id = $1`, [real])
    await metaDbQuery(`DELETE FROM apikey WHERE reference_id = $1`, [userId])
    await metaDbQuery(`DELETE FROM "user" WHERE id = $1`, [userId])
  })

  test('races: a seed after a revoke is refused; a heartbeat that lands after it is purged by the next sweep', async () => {
    const d = await create()
    await call(revokeTestDevice, services, { clientId: d.clientId }, ctx())
    await expect(seed(d.clientId)).rejects.toBeInstanceOf(NotFoundError)
    // The heartbeat's session was resolved before the revoke; its write commits after it.
    await beat(d.session, d.clientId)
    await call(sweepTestDevices, services, undefined, ctx())
    expect((await footprint(d.session.userId, d.clientId)).devices).toBe(0)
  })

  test('B1: a test device revoked between its approval and its exchange gets no key, and a recreated ci- user no session', async () => {
    const clientId = testId('race')
    const code = await requestCode(clientId)
    await approveTest(code.user_code)
    const token = DeviceTokenResponse.parse((await poll(clientId, code.device_code)).body)
    await call(revokeTestDevice, services, { clientId }, ctx())
    await expect(exchange(await asPairing(token.access_token), clientId)).rejects.toBeInstanceOf(NotFoundError)
    expect(await userIdOf(clientId)).toBeUndefined()
    expect(await keysOf(clientId)).toBe(0)
    // Defense in depth: had the user been recreated, its key gets no session, and the sweep removes both.
    const recreated = await mintMachineKey(db.kysely, auth, deviceEmail(clientId), `device:${clientId}`)
    expect(await sessionOf(recreated.key)).toBeUndefined()
    await call(sweepTestDevices, services, undefined, ctx())
    expect(await footprint(recreated.userId, clientId)).toMatchObject({ users: 0, keys: 0 })
  })

  test('S1: an API key over /api/auth reads its session and nothing else', async () => {
    const d = await create()
    const call = (path: string, body?: object) => auth.handler(new Request(`${authConfig.baseUrl}/api/auth${path}`, body
      ? { method: 'POST', headers: { 'x-api-key': d.key, 'content-type': 'application/json', origin: authConfig.baseUrl }, body: JSON.stringify(body) }
      : { headers: { 'x-api-key': d.key } }))
    for (const [path, body] of [['/api-key/create', { name: 'more' }], ['/update-user', { name: 'renamed' }]] as const) {
      const res = await call(path, body)
      expect([path, res.status]).toEqual([path, 403])
      expect(await res.text()).toContain('may only call get-session')
    }
    expect((await call('/get-session')).status).toBe(200)
    expect(await footprint(d.session.userId, d.clientId)).toMatchObject({ keys: 1 })
  })

  test('S2/N1: under the purge GUC the trigger still refuses a real user\'s readings, a live test device\'s, and a revoked row naming a real user', async () => {
    const d = await create()
    const { runId: liveRun } = await seed(d.clientId)
    const client = new Client({ connectionString: process.env.TEST_DATABASE_URL })
    await client.connect()
    try {
      await client.query('BEGIN')
      const realUser = `real-${crypto.randomUUID()}`, realRun = crypto.randomUUID()
      await client.query(`INSERT INTO "user"(id, name, email, email_verified) VALUES ($1, 'real', $2, true)`, [realUser, `${realUser}@example.org`])
      await client.query(`INSERT INTO learning_concept_assessment_runs(run_id, user_id, request_id, concept_id, node_version, input_hash, snapshot)
        VALUES ($1, $2, $1, 'c', 'v', 'h', '{}'::jsonb)`, [realRun, realUser])
      await client.query(`INSERT INTO learning_concept_assessment_receipts(run_id, receipt, completed_at) VALUES ($1, '{"status":"completed"}'::jsonb, now())`, [realRun])
      await client.query(`SELECT set_config('learner.test_device_purge', 'on', true)`)
      const refused = async (sql: string, params: unknown[]) => {
        await client.query('SAVEPOINT s')
        const error = await client.query(sql, params).then(() => null, (e: Error) => e)
        await client.query('ROLLBACK TO SAVEPOINT s')
        return error?.message
      }
      const immutable = 'Learning assessment evidence and receipts are immutable'
      expect(await refused(`DELETE FROM learning_concept_assessment_receipts WHERE run_id = $1`, [realRun])).toBe(immutable)
      expect(await refused(`DELETE FROM learning_concept_assessment_runs WHERE run_id = $1`, [liveRun])).toBe(immutable)
      // Once the device is revoked its rows may be deleted, never updated.
      await client.query(`UPDATE learner_test_devices SET revoked_at = now() WHERE client_id = $1`, [d.clientId])
      expect(await refused(`UPDATE learning_concept_assessment_receipts SET completed_at = now() WHERE run_id = $1`, [liveRun])).toBe(immutable)
      expect(await refused(`DELETE FROM learning_concept_assessment_receipts WHERE run_id = $1`, [liveRun])).toBeUndefined()
      // A revoked test row that names a real user (only a bug could write one) unlocks nothing, and the purge skips it.
      await client.query(`INSERT INTO learner_test_devices(client_id, user_id, run_id, expires_at, revoked_at) VALUES ('ci-poison-0badc0de', $1, 'p', now(), now())`, [realUser])
      expect(await refused(`DELETE FROM learning_concept_assessment_runs WHERE run_id = $1`, [realRun])).toBe(immutable)
    } finally {
      await client.query('ROLLBACK')
      await client.end()
    }
  })

  test('N2: a revoked row naming a real user is skipped by the purge: the user and its key stay', async () => {
    const { userId, key } = await mintMachineKey(db.kysely, auth, 'someone@example.org', 'learner-hook')
    await metaDbQuery(`INSERT INTO learner_test_devices(client_id, user_id, run_id, expires_at, revoked_at) VALUES ('ci-poison-0badc0de', $1, 'p', now(), now())`, [userId])
    await call(sweepTestDevices, services, undefined, ctx())
    expect((await metaDbQuery(`SELECT 1 FROM "user" WHERE id = $1`, [userId])).rowCount).toBe(1)
    expect((await metaDbQuery(`SELECT 1 FROM apikey WHERE reference_id = $1`, [userId])).rowCount).toBe(1)
    await metaDbQuery(`DELETE FROM learner_test_devices WHERE client_id = 'ci-poison-0badc0de'`)
    expect((await sessionOf(key))?.userId).toBe(userId)
    await metaDbQuery(`DELETE FROM apikey WHERE reference_id = $1`, [userId])
    await metaDbQuery(`DELETE FROM "user" WHERE id = $1`, [userId])
  })

  test('S3: the caps hold under concurrent creates, and a seed racing a revoke leaves nothing behind', async () => {
    const codes = await Promise.all(Array.from({ length: 25 }, (_, i) => requestCode(testId(`burst-${i}`))))
    const results = await Promise.allSettled(codes.map((code) => approveTest(code.user_code, 5)))
    expect(results.filter((r) => r.status === 'fulfilled').length).toBe(MAX_LIVE_TEST_DEVICES)
    expect(results.every((r) => r.status === 'fulfilled' || r.reason instanceof TooManyRequestsError)).toBe(true)
    await wipe()
    for (let i = 0; i < 4; i++) {
      const d = await create(`race-${i}`)
      await Promise.allSettled([seed(d.clientId), Bun.sleep(i * 3).then(() => out(call(revokeTestDevice, services, { clientId: d.clientId }, ctx())))])
      // No sweep: the revoke alone must leave no reading, whichever won the row lock.
      expect(await footprint(d.session.userId, d.clientId)).toMatchObject({ users: 0, runs: 0, receipts: 0 })
    }
  })

  test('a leaked ci-mint key is capped: live devices and devices per hour', async () => {
    for (let i = 0; i < MAX_LIVE_TEST_DEVICES; i++) await approved(`cap-${i}`)
    await expect(approved('cap-over')).rejects.toBeInstanceOf(TooManyRequestsError)
    await wipe()
    await metaDbQuery(`INSERT INTO learner_test_devices(client_id, user_id, run_id, expires_at, revoked_at)
      SELECT 'ci-rate-' || i || '-0000000' || (i % 10), 'rate-' || i, 'rate', now(), now() FROM generate_series(1, $1) i`, [MAX_TEST_DEVICES_PER_HOUR])
    await expect(approved('rate-over')).rejects.toThrow('in the last hour')
  })

  test('test devices stay out of the owner\'s device dashboard and every cross-user read\'s predicate', async () => {
    const d = await create()
    await beat(d.session, d.clientId)
    const { devices } = await call(getLearnerDesktopStatus, services, {}, ctx())
    expect(devices.map((x) => x.clientId)).not.toContain(d.clientId)
    expect((await metaDbQuery(`SELECT learner_test_user($1) AS test, learner_test_user('someone') AS other`, [d.session.userId])).rows[0]).toEqual({ test: true, other: false })
  })

  test('pairing: an admin approves, the session exchanges until confirmed, always leaving one key, and pairing again revokes the old key', async () => {
    const first = await pairReal('td-mac')
    expect(first.session.scopes).toEqual(['device'])
    expect(first.session.userId).toBe((await userIdOf('td-mac'))!)
    // Approving the same code twice: the second is refused, and the token is issued once.
    const code = await requestCode('td-mac')
    await decide(admin, code.user_code)
    await expect(decide(admin, code.user_code)).rejects.toMatchObject({ body: { error_description: 'Device code already processed' } })
    const token = DeviceTokenResponse.parse((await poll('td-mac', code.device_code)).body)
    expect((await poll('td-mac', code.device_code)).body.error).toBe('invalid_grant')
    const session = await asPairing(token.access_token)
    expect(session.scopes).toEqual(['pairing'])
    // The session works for its own id only. A repeat (the app died before storing the key) replaces the key with no
    // second approval; the confirm signs the session out, and then nothing replaces the key.
    await expect(exchange(session, 'td-other')).rejects.toBeInstanceOf(ForbiddenError)
    const lost = await exchange(session, 'td-mac')
    const second = await exchange(session, 'td-mac')
    expect(await sessionOf(lost.apiKey)).toBeUndefined()
    await expect(confirm(session, 'td-other')).rejects.toBeInstanceOf(ForbiddenError)
    await confirm(session, 'td-mac')
    await expect(exchange(session, 'td-mac')).rejects.toBeInstanceOf(UnauthorizedError)
    expect(await auth.api.getSession({ headers: new Headers({ authorization: `Bearer ${token.access_token}` }) })).toBeNull()
    expect(await keysOf('td-mac')).toBe(1)
    const paired = await sessionOf(second.apiKey)
    expect(paired?.scopes).toEqual(['device'])
    // The owner's dashboard counts the device's live keys (what e2e:desktop reads through the API), not a disabled one.
    await beat(paired!, 'td-mac')
    const liveKeys = async () => (await call(getLearnerDesktopStatus, services, {}, ctx())).devices.find((d) => d.clientId === 'td-mac')?.liveKeys
    expect(await liveKeys()).toBe(1)
    await metaDbQuery(`UPDATE apikey SET enabled = false WHERE reference_id = $1`, [paired!.userId])
    expect(await liveKeys()).toBe(0)
    expect(await sessionOf(first.key)).toBeUndefined()
    expect(logs.some((line) => line.includes(second.apiKey) || line.includes(token.access_token))).toBe(false)
    await removeDevice('td-mac')
  })

  test('deny and expiry end the poll, and no key is minted', async () => {
    const denied = await requestCode('td-denied')
    expect((await poll('td-denied', denied.device_code)).body.error).toBe('authorization_pending')
    await decide(admin, denied.user_code, 'deny')
    expect((await poll('td-denied', denied.device_code)).body.error).toBe('access_denied')
    const expired = await requestCode('td-expired')
    await metaDbQuery(`UPDATE device_code SET expires_at = now() - interval '1 second' WHERE device_code = $1`, [expired.device_code])
    await expect(decide(admin, expired.user_code)).rejects.toMatchObject({ body: { error: 'expired_token' } })
    expect((await poll('td-expired', expired.device_code)).body.error).toBe('expired_token')
    expect([await keysOf('td-denied'), await keysOf('td-expired')]).toEqual([0, 0])
  })

  test('who approves: an admin for a real device, the minter for a test device, nobody else', async () => {
    const real = await requestCode('td-guarded'), test = await requestCode(testId('guard'))
    const human = await signedIn('td-human@example.org')
    const device = await pairReal('td-device')
    const asKey = new Headers({ 'x-api-key': device.key })
    for (const headers of [human, asKey]) for (const code of [real, test]) await expect(decide(headers, code.user_code)).rejects.toThrow()
    await expect(decide(admin, test.user_code)).rejects.toThrow('Only the CI minter')
    // The minter approves only test devices: a real device's code is refused, and stays pending for its admin.
    await expect(approveTest(real.user_code)).rejects.toBeInstanceOf(ForbiddenError)
    expect((await poll('td-guarded', real.device_code)).body.error).toBe('authorization_pending')
    // A pairing session approves nothing either.
    const pending = await requestCode('td-third')
    const code = await requestCode('td-fourth')
    await decide(admin, code.user_code)
    const pairingHeaders = new Headers({ authorization: `Bearer ${DeviceTokenResponse.parse((await poll('td-fourth', code.device_code)).body).access_token}` })
    await expect(decide(pairingHeaders, pending.user_code)).rejects.toThrow('Only an admin')
    for (const id of ['td-device', 'td-human-unused']) await removeDevice(id)
    await metaDbQuery(`DELETE FROM "user" WHERE email = 'td-human@example.org'`)
  })

  // What the approve page calls behind the shipped gate, where its credential is an admin's API key (deploy/nginx/learner.conf).
  test('an admin\'s API key looks up, approves and denies a real device; no other key does, and never a test device\'s code', async () => {
    const decideAs = (session: Session, userCode: string, action: 'look-up' | 'approve' | 'deny') => out(call(decidePairing, services, { userCode, action }, ctx(session)))
    const keySession = async (email: string) => (await sessionOf((await mintMachineKey(db.kysely, auth, email, 'td-key')).key))!
    const adminKey = await keySession(ADMIN)
    const sessions = async () => (await metaDbQuery(`SELECT 1 FROM session WHERE user_id = $1`, [adminKey.userId])).rowCount
    const before = await sessions()
    const yes = await requestCode('td-yes'), no = await requestCode('td-no'), test = await requestCode(testId('key'))
    expect(await decideAs(adminKey, yes.user_code, 'look-up')).toMatchObject({ status: 'pending', client_id: 'td-yes' })
    for (const other of [await keySession('td-human@example.org'), (await pairReal('td-device')).session, ciMint]) for (const action of ['look-up', 'approve', 'deny'] as const) {
      await expect(decideAs(other, yes.user_code, action)).rejects.toBeInstanceOf(ForbiddenError)
    }
    await expect(decideAs(adminKey, test.user_code, 'approve')).rejects.toBeInstanceOf(ForbiddenError)
    expect(await decideAs(adminKey, yes.user_code, 'approve')).toMatchObject({ status: 'approved', client_id: 'td-yes' })
    expect(await decideAs(adminKey, no.user_code, 'deny')).toMatchObject({ status: 'denied', client_id: 'td-no' })
    expect((await poll('td-yes', yes.device_code)).status).toBe(200)
    expect((await poll('td-no', no.device_code)).body.error).toBe('access_denied')
    // A code the plugin refuses is the caller's mistake (422), in the plugin's words, never "Invalid API key" (401).
    await expect(decideAs(adminKey, 'NOSUCHCD', 'look-up')).rejects.toMatchObject({ status: 422, message: 'Invalid user code' })
    // The one-minute sign-in is gone each time; the one session left is td-yes's pairing session. No code is logged.
    expect(await sessions()).toBe(before + 1)
    expect(logs.some((line) => [yes, no, test].some((c) => line.includes(c.user_code)))).toBe(false)
    await removeDevice('td-device')
    await metaDbQuery(`DELETE FROM apikey WHERE reference_id IN (SELECT id FROM "user" WHERE email = 'td-human@example.org')`)
    await metaDbQuery(`DELETE FROM "user" WHERE email = 'td-human@example.org'`)
  })

  test('/api/auth over HTTP: a bearer token (a pairing session) is refused everywhere; a code cannot be pre-bound to a user', async () => {
    const code = await requestCode('td-bearer')
    await decide(admin, code.user_code)
    const { access_token } = DeviceTokenResponse.parse((await poll('td-bearer', code.device_code)).body)
    for (const [path, body] of [['/get-session', undefined], ['/api-key/create', { name: 'more' }], ['/device/approve', { userCode: 'X' }]] as const) {
      expect([path, (await http(path, body, { authorization: `Bearer ${access_token}` })).status]).toEqual([path, 403])
    }
    const bound = await http('/device/code', { client_id: 'td-bound', user_id: 'someone' })
    expect(bound.status).toBe(400)
    expect((await http('/device/code', { client_id: 'Not A Valid Id' })).status).toBe(400)
  })

  test('mint-api-key: --ci-mint prints only a confined key; ci- device ids are refused', async () => {
    const run = (...extra: string[]) => {
      const proc = Bun.spawnSync(['bun', join(import.meta.dir, '../../../scripts/mint-api-key.ts'), ...extra], {
        env: { ...process.env, DATABASE_URL: process.env.TEST_DATABASE_URL, BETTER_AUTH_SECRET: secret },
      })
      return { code: proc.exitCode, out: proc.stdout.toString().trim(), err: proc.stderr.toString() }
    }
    const ci = run('--ci-mint')
    expect(ci.code).toBe(0)
    expect((await sessionOf(ci.out))?.scopes).toEqual(['ci-mint'])
    expect(ci.err.includes(ci.out)).toBe(false)
    expect(run('--device', 'ci-sneaky-0badc0de', '--out', '/dev/null', '--force').code).not.toBe(0)
    expect(run('--device', 'td-script', '--revoke').code).toBe(0)
    // --revoke deletes a machine user, never a person: refused before the configuration is read or a database opened.
    const person = await signedIn('td-person@example.org')
    const refused = run('td-person@example.org', '--revoke')
    expect(refused.code).not.toBe(0)
    expect(refused.err).toContain('--revoke needs --device <clientId> or --ci-mint')
    expect((await auth.api.getSession({ headers: person }))?.user.email).toBe('td-person@example.org')
    await metaDbQuery(`DELETE FROM "user" WHERE email = 'td-person@example.org'`)
    // Rotating the minter: the old key dies with it.
    expect(run('--ci-mint', '--revoke').code).toBe(0)
    expect(await sessionOf(ci.out)).toBeUndefined()
    ciMint = (await sessionForUser(db.kysely, authConfig, (await mintMachineKey(db.kysely, auth, CI_MINT_EMAIL, 'ci-mint')).userId))!
  })

  // Both calls mint before either revokes (held on the pairing sessions' row locks until every key exists), the order
  // in which each could delete the other's key. The loser answers 503, which the desktop retries.
  for (const sessions of [1, 2]) test(`two exchanges at once, on ${sessions} pairing session(s) of one device, end with one live key, a caller's own`, async () => {
    const old = await pairReal('td-race')
    const pairings: Session[] = []
    for (let i = 0; i < sessions; i++) {
      const code = await requestCode('td-race')
      await decide(admin, code.user_code)
      pairings.push(await asPairing(DeviceTokenResponse.parse((await poll('td-race', code.device_code)).body).access_token))
    }
    const blocker = new Client({ connectionString: process.env.TEST_DATABASE_URL })
    await blocker.connect()
    await blocker.query('BEGIN')
    await blocker.query('SELECT 1 FROM session WHERE id = ANY($1) FOR UPDATE', [pairings.map((p) => p.pairing!.sessionId)])
    const both = Promise.allSettled([exchange(pairings[0]!, 'td-race'), exchange(pairings.at(-1)!, 'td-race')])
    for (let i = 0; (await keysOf('td-race')) < 3; i++) { if (i > 200) throw new Error('the exchanges never minted'); await Bun.sleep(25) }
    await blocker.query('ROLLBACK')
    await blocker.end()
    const results = await both
    expect(await keysOf('td-race')).toBe(1)
    const won = results.flatMap((r) => r.status === 'fulfilled' ? [r.value.apiKey] : [])
    expect(won.length).toBe(1)
    expect((await sessionOf(won[0]!))?.scopes).toEqual(['device'])
    expect(await sessionOf(old.key)).toBeUndefined()
    expect(results.find((r) => r.status === 'rejected')).toMatchObject({ reason: { status: 503 } })
    // The loser's retry works while its pairing session is unconfirmed, and again leaves one key.
    await exchange(pairings[0]!, 'td-race')
    expect(await keysOf('td-race')).toBe(1)
    await removeDevice('td-race')
  }, 30_000)

  // The desktop gave up on a stalled exchange and got its key from a second one: the first, waking up, must not revoke it.
  test('an exchange overtaken before its mint leaves the key the later call returned, through the confirm', async () => {
    const code = await requestCode('td-overtaken')
    await decide(admin, code.user_code)
    const pairing = await asPairing(DeviceTokenResponse.parse((await poll('td-overtaken', code.device_code)).body).access_token)
    const stalled = Promise.withResolvers<void>(), wake = Promise.withResolvers<void>()
    const slow = { ...(services as object), auth: async () => { stalled.resolve(); await wake.promise; return auth } } as never
    const first = out(call(exchangeDeviceSession, slow, { clientId: 'td-overtaken' }, ctx(pairing)))
    await stalled.promise
    const { apiKey } = await exchange(pairing, 'td-overtaken')
    wake.resolve()
    await expect(first).rejects.toMatchObject({ status: 503 })
    await confirm(pairing, 'td-overtaken')
    expect(await keysOf('td-overtaken')).toBe(1)
    expect((await sessionOf(apiKey))?.scopes).toEqual(['device'])
    await removeDevice('td-overtaken')
  }, 30_000)

  test('a pairing session ends 10 minutes after it was issued, however often it is used', async () => {
    const code = await requestCode('td-deadline')
    await decide(admin, code.user_code)
    const { access_token } = DeviceTokenResponse.parse((await poll('td-deadline', code.device_code)).body)
    const { apiKey } = await exchange(await asPairing(access_token), 'td-deadline')
    const id = (await asPairing(access_token)).pairing!.sessionId
    // Better Auth's getSession slid the expiry of the session it read (to days); the deadline does not move with it.
    expect((await metaDbQuery<{ slid: boolean }>(`SELECT expires_at > now() + interval '1 hour' AS slid FROM session WHERE id = $1`, [id])).rows[0]?.slid).toBe(true)
    await metaDbQuery(`UPDATE session SET created_at = now() - interval '10 minutes 1 second' WHERE id = $1`, [id])
    // As the session middleware maps it, before either function runs: 401, never the approver's own session.
    await expect(asPairing(access_token).then((s) => exchange(s, 'td-deadline'))).rejects.toBeInstanceOf(UnauthorizedError)
    await expect(asPairing(access_token).then((s) => confirm(s, 'td-deadline'))).rejects.toBeInstanceOf(UnauthorizedError)
    expect((await sessionOf(apiKey))?.scopes).toEqual(['device'])
    await metaDbQuery(`DELETE FROM session WHERE id = $1`, [id])
    await removeDevice('td-deadline')
  })

  test('the approver is judged on the code the plugin acts on: a request naming a second code is refused', async () => {
    const real = await requestCode('td-named'), test = await requestCode(testId('named'))
    const minter = new Headers({ authorization: `Bearer ${(await (await auth.$context).internalAdapter.createSession(ciMint.userId)).token}` })
    await auth.api.deviceVerify({ query: { user_code: real.user_code }, headers: admin })
    // The minter may approve `test` but not `real`: naming one where the guard could look and the other where the plugin does.
    const mixed = { query: { user_code: test.user_code }, body: { userCode: real.user_code }, headers: minter } as never
    await expect(auth.api.deviceApprove(mixed)).rejects.toMatchObject({ status: 'BAD_REQUEST' })
    await expect(auth.api.deviceDeny(mixed)).rejects.toMatchObject({ status: 'BAD_REQUEST' })
    await expect(auth.api.deviceVerify(mixed)).rejects.toMatchObject({ status: 'BAD_REQUEST' })
    expect((await poll('td-named', real.device_code)).body.error).toBe('authorization_pending')
  })

  test('the sweep deletes abandoned pairing codes an hour past their expiry, and no other', async () => {
    const [live, fresh, old] = [await requestCode('td-live'), await requestCode('td-fresh'), await requestCode('td-old')]
    await metaDbQuery(`UPDATE device_code SET expires_at = now() - interval '1 minute' WHERE device_code = $1`, [fresh.device_code])
    await metaDbQuery(`UPDATE device_code SET expires_at = now() - interval '61 minutes' WHERE device_code = $1`, [old.device_code])
    await call(sweepTestDevices, services, undefined, ctx())
    expect((await metaDbQuery(`SELECT client_id FROM device_code ORDER BY client_id`)).rows).toEqual([{ client_id: 'td-fresh' }, { client_id: 'td-live' }])
    // A desktop still polling just after the expiry is told so.
    expect((await poll('td-fresh', fresh.device_code)).body.error).toBe('expired_token')
    expect((await poll('td-live', live.device_code)).body.error).toBe('authorization_pending')
  })

  // Restart safety (docs/operations/restart-safety.md): the exchange mints, then signs out and revokes in one
  // transaction. Killed between the two (held on the session row's lock, after its key was minted), it leaves the
  // pairing session live and an extra key; the retry ends with exactly one live key, the one it returns.
  for (const signal of ['SIGKILL', 'SIGTERM'] as const) test(`an exchange killed after its mint (${signal}) is finished by the retry with one key`, async () => {
    const old = await pairReal('td-crash')
    const code = await requestCode('td-crash')
    await decide(admin, code.user_code)
    const { access_token } = DeviceTokenResponse.parse((await poll('td-crash', code.device_code)).body)
    const session = await asPairing(access_token)
    const blocker = new Client({ connectionString: process.env.TEST_DATABASE_URL })
    await blocker.connect()
    await blocker.query('BEGIN')
    await blocker.query('SELECT 1 FROM session WHERE id = $1 FOR UPDATE', [session.pairing!.sessionId])
    const app = `td-exchange-${signal}`
    const child = Bun.spawn(['bun', '-e', `
      const { createDatabase } = await import(${JSON.stringify(join(import.meta.dir, '../../../../core/src/db/handle.ts'))})
      const { createAuth } = await import(${JSON.stringify(join(import.meta.dir, '../../auth.ts'))})
      const { exchangeDeviceSession } = await import(${JSON.stringify(join(import.meta.dir, './learner-desktop.function.ts'))})
      const db = createDatabase(process.env.TEST_DATABASE_URL, { max: 1, applicationName: ${JSON.stringify(app)} })
      const auth = createAuth(db.kysely, ${JSON.stringify(authConfig)}, ${JSON.stringify(secret)})
      const logger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} }
      await exchangeDeviceSession.func({ kysely: db.kysely, logger, auth: async () => auth }, { clientId: 'td-crash' }, { session: ${JSON.stringify(session)} })`],
    { env: process.env, stdout: 'ignore', stderr: 'ignore' })
    const waiting = async () => (await metaDbQuery(`SELECT 1 FROM pg_stat_activity WHERE application_name = $1 AND wait_event_type = 'Lock'`, [app])).rowCount > 0
    for (let i = 0; !(await waiting()); i++) { if (i > 300) throw new Error('the exchange never reached the session row'); await Bun.sleep(50) }
    child.kill(signal)
    await child.exited
    await blocker.query('ROLLBACK')
    await blocker.end()
    for (let i = 0; (await metaDbQuery(`SELECT 1 FROM pg_stat_activity WHERE application_name = $1`, [app])).rowCount > 0; i++) { if (i > 200) throw new Error('backend lingered'); await Bun.sleep(50) }
    // The kill left the old key, the killed attempt's key and the live pairing session.
    expect(await keysOf('td-crash')).toBe(2)
    expect((await sessionOf(old.key))?.scopes).toEqual(['device'])
    const { apiKey } = await exchange(await asPairing(access_token), 'td-crash')
    expect(await keysOf('td-crash')).toBe(1)
    expect((await sessionOf(apiKey))?.scopes).toEqual(['device'])
    expect(await sessionOf(old.key)).toBeUndefined()
    await removeDevice('td-crash')
  }, 30_000)

  // Restart safety (docs/operations/restart-safety.md): asApprover signs the approver in for one minute. Killed mid-call
  // (held on the code's row lock, after the plugin read that session), nothing signs it out, so the minute must hold: Better
  // Auth would otherwise slide it to 7 days on that read. decidePairing is held at the approval, createTestDevice at the claim.
  for (const caller of ['decidePairing', 'createTestDevice'] as const) for (const signal of ['SIGKILL', 'SIGTERM'] as const) test(`${caller} killed mid-call (${signal}) leaves no approver session past its minute`, async () => {
    const isTest = caller === 'createTestDevice'
    const approver = isTest ? ciMint : (await sessionOf((await mintMachineKey(db.kysely, auth, ADMIN, 'td-key')).key))!
    const clientId = isTest ? testId('kill') : 'td-kill'
    const code = await requestCode(clientId)
    if (!isTest) await out(call(decidePairing, services, { userCode: code.user_code, action: 'look-up' }, ctx(approver)))
    const known = (await metaDbQuery<{ id: string }>(`SELECT id FROM session WHERE user_id = $1`, [approver.userId])).rows.map((r) => r.id)
    const blocker = new Client({ connectionString: process.env.TEST_DATABASE_URL })
    await blocker.connect()
    await blocker.query('BEGIN')
    await blocker.query('SELECT 1 FROM device_code WHERE device_code = $1 FOR UPDATE', [code.device_code])
    const app = `td-${caller}-${signal}`
    const input = { userCode: code.user_code, ...(isTest ? { ttlMinutes: 5 } : { action: 'approve' }) }
    const child = Bun.spawn(['bun', '-e', `
      const { createDatabase } = await import(${JSON.stringify(join(import.meta.dir, '../../../../core/src/db/handle.ts'))})
      const { createAuth } = await import(${JSON.stringify(join(import.meta.dir, '../../auth.ts'))})
      const { ${caller} } = await import(${JSON.stringify(join(import.meta.dir, isTest ? './test-devices.function.ts' : './learner-desktop.function.ts'))})
      const db = createDatabase(process.env.TEST_DATABASE_URL, { max: 1, applicationName: ${JSON.stringify(app)} })
      const auth = createAuth(db.kysely, ${JSON.stringify(authConfig)}, ${JSON.stringify(secret)})
      const logger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} }
      await ${caller}.func({ db, kysely: db.kysely, logger, auth: async () => auth }, ${JSON.stringify(input)}, { session: ${JSON.stringify(approver)} })`],
    { env: process.env, stdout: 'ignore', stderr: 'ignore' })
    const waiting = async () => (await metaDbQuery(`SELECT 1 FROM pg_stat_activity WHERE application_name = $1 AND wait_event_type = 'Lock'`, [app])).rowCount > 0
    for (let i = 0; !(await waiting()); i++) { if (i > 300) throw new Error(`${caller} never reached the code's row`); await Bun.sleep(50) }
    child.kill(signal)
    await child.exited
    await blocker.query('ROLLBACK')
    await blocker.end()
    for (let i = 0; (await metaDbQuery(`SELECT 1 FROM pg_stat_activity WHERE application_name = $1`, [app])).rowCount > 0; i++) { if (i > 200) throw new Error('backend lingered'); await Bun.sleep(50) }
    // The kill left the sign-in behind, live. A minute later (its clock moved, not waited for) it is refused.
    const left = (await metaDbQuery<{ id: string; token: string }>(`SELECT id, token FROM session WHERE user_id = $1 AND NOT id = ANY($2)`, [approver.userId, known])).rows
    expect(left.length).toBe(1)
    await metaDbQuery(`UPDATE session SET expires_at = expires_at - interval '61 seconds', created_at = created_at - interval '61 seconds', updated_at = updated_at - interval '61 seconds' WHERE id = $1`, [left[0]!.id])
    const headers = new Headers({ authorization: `Bearer ${left[0]!.token}` })
    const next = await requestCode(isTest ? testId('after') : 'td-after')
    await expect(decide(headers, next.user_code)).rejects.toMatchObject({ status: 'FORBIDDEN' })
    expect(await auth.api.getSession({ headers })).toBeNull()
  }, 30_000)

  test('a person\'s sign-in still slides on use, on the approval endpoints too', async () => {
    const token = (await signedIn(ADMIN)).get('authorization')!.slice(7)
    const cookie = `better-auth.session_token=${encodeURIComponent(`${token}.${createHmac('sha256', secret).update(token).digest('base64')}`)}`
    const code = await requestCode('td-slide')
    for (const path of ['/get-session', `/device?user_code=${code.user_code}`]) {
      await metaDbQuery(`UPDATE session SET expires_at = now() + interval '1 hour' WHERE token = $1`, [token])
      expect([path, (await http(path, undefined, { cookie })).status]).toEqual([path, 200])
      expect((await metaDbQuery<{ slid: boolean }>(`SELECT expires_at > now() + interval '6 days' AS slid FROM session WHERE token = $1`, [token])).rows[0]?.slid).toBe(true)
    }
    await metaDbQuery(`DELETE FROM session WHERE token = $1`, [token])
  })

  // Restart safety (docs/operations/restart-safety.md): revoke and sweep are one transaction with no outside
  // effect. Killed mid-purge (held on the user row's lock, after the readings were deleted inside it), the
  // process leaves the device whole and live; the next run deletes it, once.
  for (const signal of ['SIGKILL', 'SIGTERM'] as const) test(`a revoke killed mid-purge (${signal}) rolls back whole, and the next run completes it`, async () => {
    const d = await create()
    await seed(d.clientId)
    const blocker = new Client({ connectionString: process.env.TEST_DATABASE_URL })
    await blocker.connect()
    await blocker.query('BEGIN')
    await blocker.query('SELECT 1 FROM "user" WHERE id = $1 FOR UPDATE', [d.session.userId])
    const app = `td-crash-${signal}`
    const child = Bun.spawn(['bun', '-e', `
      const { createDatabase } = await import(${JSON.stringify(join(import.meta.dir, '../../../../core/src/db/handle.ts'))})
      const { revokeTestDevices } = await import(${JSON.stringify(join(import.meta.dir, '../../devices.ts'))})
      await revokeTestDevices(createDatabase(process.env.TEST_DATABASE_URL, { max: 1, applicationName: ${JSON.stringify(app)} }), ${JSON.stringify(d.clientId)})`],
    { env: process.env, stdout: 'ignore', stderr: 'ignore' })
    const waiting = async () => (await metaDbQuery(`SELECT 1 FROM pg_stat_activity WHERE application_name = $1 AND wait_event_type = 'Lock'`, [app])).rowCount > 0
    for (let i = 0; !(await waiting()); i++) { if (i > 200) throw new Error('the revoke never reached the user row'); await Bun.sleep(50) }
    child.kill(signal)
    await child.exited
    await blocker.query('ROLLBACK')
    await blocker.end()
    for (let i = 0; (await metaDbQuery(`SELECT 1 FROM pg_stat_activity WHERE application_name = $1`, [app])).rowCount > 0; i++) { if (i > 200) throw new Error('backend lingered'); await Bun.sleep(50) }
    expect(await footprint(d.session.userId, d.clientId)).toMatchObject({ users: 1, keys: 1, runs: 14, receipts: 14 })
    expect((await sessionOf(d.key))?.scopes).toEqual(['device:test'])
    expect(await call(revokeTestDevice, services, { clientId: d.clientId }, ctx())).toEqual({ revoked: true })
    expect(await footprint(d.session.userId, d.clientId)).toEqual({ users: 0, keys: 0, runs: 0, receipts: 0, feedback: 0, summaries: 0, devices: 0 })
    expect(await call(revokeTestDevice, services, { clientId: d.clientId }, ctx())).toEqual({ revoked: false })
  }, 30_000)
})
