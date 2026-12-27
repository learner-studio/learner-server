import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { database } from '@learner/core/db/handle.js'
import { metaDbQuery } from '@learner/core/lib/db-metadata/_shared.js'
import { ForbiddenError, UnauthorizedError } from '@learner/core/runtime/errors.js'
import type { Session } from '@learner/core/runtime/index.js'
import { createAuth, deviceEmail, deviceWebSession, sessionForUser, WEB_SESSION_MS } from '../../auth.js'
import { mintMachineKey } from '../../devices.js'
import { resolveEndpoints } from '../../pairing.js'
import { decidePairing } from './learner-desktop.function.js'
import { createWebSession } from './web-session.function.js'
import { call } from '../../../test/fixtures/call.js'

// The web UI inside the app (docs/specs/server-desktop-pairing.md): what the token createWebSession returns is worth,
// through Better Auth and the session middleware's own mapping, on a migrated database. Who may call it at all is in
// test/access.test.ts and test/http-access.test.ts. Keys and tokens are throwaway and still never printed.
const migrated = process.env.TEST_DATABASE_URL
  ? (await metaDbQuery(`SELECT 1 FROM information_schema.columns WHERE table_name = 'session' AND column_name = 'device_key_id'`)).rowCount === 1
  : false
describe.skipIf(!migrated)('a device\'s web session (learner_test)', () => {
  const db = database()
  const OWNER = 'web-session-owner@admins.learner.invalid', ID = 'web-session-mac', BASE = 'http://127.0.0.1:3010'
  const config = { baseUrl: BASE, adminEmails: [OWNER], pairingCodeTtlSeconds: 600, endpoints: resolveEndpoints({ port: 3010, servesWeb: true }) }
  const auth = createAuth(db.kysely, config, 'web-session-integration-secret-0123456789')
  const logs: string[] = []
  const logger = { info: (o: unknown) => logs.push(JSON.stringify(o)), warn: () => {}, error: () => {}, debug: () => {} }
  const services = { db, kysely: db.kysely, config, logger, auth: async () => auth } as never
  let ownerId = ''

  const device = async () => {
    const { key, keyId, userId } = await mintMachineKey(db.kysely, auth, deviceEmail(ID), `device:${ID}`)
    return { key, keyId, session: (await sessionForUser(db.kysely, config, userId))! }
  }
  type Device = Awaited<ReturnType<typeof device>>
  const wire = (session: Session, key?: string) => ({ session, http: { request: { header: (name: string) => name === 'x-api-key' ? key : undefined } } }) as never
  const open = (d: Device) => call(createWebSession, services, { clientId: ID }, wire(d.session, d.key))
  /** What the session middleware makes of a bearer token: null when Better Auth finds no session. */
  const mapped = async (token: string) => {
    const found = await auth.api.getSession({ headers: new Headers({ authorization: `Bearer ${token}` }) })
    return found && deviceWebSession(db.kysely, config, found as unknown as Parameters<typeof deviceWebSession>[2])
  }
  const clean = async () => {
    await metaDbQuery(`DELETE FROM apikey WHERE reference_id IN (SELECT id FROM "user" WHERE email = ANY($1))`, [[OWNER, deviceEmail(ID)]])
    await metaDbQuery(`DELETE FROM "user" WHERE email = ANY($1)`, [[OWNER, deviceEmail(ID)]])
  }
  beforeAll(async () => {
    await clean()
    ownerId = (await db.kysely.insertInto('user').values({ id: randomUUID(), name: 'Owner', email: OWNER, emailVerified: true, createdAt: new Date(), updatedAt: new Date() }).returning('id').executeTakeFirstOrThrow()).id
  })
  afterAll(clean)

  test('is the owner\'s, marked with the device, for an hour whatever its row says; neither key nor token is logged', async () => {
    const d = await device(), web = await open(d)
    expect(await mapped(web.token)).toEqual({ userId: ownerId, email: OWNER, scopes: ['admin', 'device:test:mastery'], webDevice: ID })
    expect(Math.abs(Date.parse(web.expiresAt) - Date.now() - WEB_SESSION_MS)).toBeLessThan(60_000)
    expect(logs.length).toBeGreaterThan(0)
    for (const secret of [d.key, web.token]) expect(logs.some((line) => line.includes(secret))).toBe(false)
    await metaDbQuery(`UPDATE session SET created_at = now() - interval '61 minutes', expires_at = now() + interval '7 days' WHERE device_key_id = $1`, [d.keyId])
    await expect(mapped(web.token)).rejects.toBeInstanceOf(UnauthorizedError)
  })

  test('ends with the key that opened it: revoked or disabled', async () => {
    const revoked = await device(), first = await open(revoked)
    const other = await device(), second = await open(other)
    await metaDbQuery(`DELETE FROM apikey WHERE id = $1`, [revoked.keyId])
    expect(await mapped(first.token)).toBeNull()
    expect(await mapped(second.token)).toMatchObject({ webDevice: ID })
    await metaDbQuery(`UPDATE apikey SET enabled = false WHERE id = $1`, [other.keyId])
    await expect(mapped(second.token)).rejects.toBeInstanceOf(UnauthorizedError)
  })

  test('cannot outlive its key: it reaches nothing under /api/auth, as a bearer or a cookie, and approves no device', async () => {
    const { token } = await open(await device())
    const create = (headers: Record<string, string>) => auth.handler(new Request(`${BASE}/api/auth/api-key/create`,
      { method: 'POST', headers: { ...headers, origin: BASE, 'content-type': 'application/json' }, body: JSON.stringify({ name: 'escape' }) }))
    expect((await create({ authorization: `Bearer ${token}` })).status).toBe(403)
    expect((await create({ cookie: `better-auth.session_token=${token}` })).status).toBe(401)
    const session = (await mapped(token))!
    await expect(Promise.resolve().then(() => call(decidePairing, services, { userCode: 'ABCDEFGH', action: 'approve' }, { session } as never))).rejects.toBeInstanceOf(ForbiddenError)
  })

  test('needs the device\'s own key and its own client id', async () => {
    const d = await device()
    const attempt = (clientId: string, key?: string) => Promise.resolve().then(() => call(createWebSession, services, { clientId }, wire(d.session, key)))
    const owners = (await auth.api.createApiKey({ body: { userId: ownerId, name: 'owner' } })).key
    await expect(attempt('another-mac', d.key)).rejects.toBeInstanceOf(ForbiddenError)
    await expect(attempt(ID)).rejects.toBeInstanceOf(Error)
    await expect(attempt(ID, owners)).rejects.toBeInstanceOf(UnauthorizedError)
  })
})
