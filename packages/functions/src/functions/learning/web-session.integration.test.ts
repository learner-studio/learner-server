import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { database } from '@learner/core/db/handle.js'
import { metaDbQuery } from '@learner/core/lib/db-metadata/_shared.js'
import { ForbiddenError, NotFoundError, UnauthorizedError } from '@learner/core/runtime/errors.js'
import type { Session } from '@learner/core/runtime/index.js'
import { createAuth, deviceEmail, deviceWebSession, sessionForUser, WEB_SESSION_MS } from '../../auth.js'
import { mintMachineKey } from '../../devices.js'
import { resolveEndpoints } from '../../pairing.js'
import { decidePairing } from './learner-desktop.function.js'
import { createWebSession } from './web-session.function.js'
import { call } from '../../../test/fixtures/call.js'

// The web UI inside the app (docs/specs/server-desktop-pairing.md): what the cookie createWebSession returns is worth,
// through Better Auth and the session middleware's own mapping, on a migrated database. Who may call it at all is in
// test/access.test.ts and test/http-access.test.ts. Keys and cookies are throwaway and still never printed.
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
  const open = async (d: Device) => {
    const { cookie, expiresAt } = await call(createWebSession, services, { clientId: ID }, wire(d.session, d.key))
    return { header: `${cookie.name}=${cookie.value}`, value: cookie.value, expiresAt }
  }
  /** What the session middleware makes of a cookie: null when Better Auth finds no session. */
  const mapped = async (cookie: string) => {
    const found = await auth.api.getSession({ headers: new Headers({ cookie }) })
    return found && deviceWebSession(db.kysely, config, found as unknown as Parameters<typeof deviceWebSession>[2])
  }
  /** The same cookie on Better Auth's own routes, as a page in the app could send it. */
  const http = (path: string, cookie: string, body?: object) => auth.handler(new Request(`${BASE}/api/auth${path}`,
    { method: body ? 'POST' : 'GET', headers: { cookie, origin: BASE, 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) }))
  const clean = async () => {
    await metaDbQuery(`DELETE FROM apikey WHERE reference_id IN (SELECT id FROM "user" WHERE email = ANY($1))`, [[OWNER, deviceEmail(ID)]])
    await metaDbQuery(`DELETE FROM "user" WHERE email = ANY($1)`, [[OWNER, deviceEmail(ID)]])
  }
  beforeAll(async () => {
    await clean()
    ownerId = (await db.kysely.insertInto('user').values({ id: randomUUID(), name: 'Owner', email: OWNER, emailVerified: true, createdAt: new Date(), updatedAt: new Date() }).returning('id').executeTakeFirstOrThrow()).id
  })
  afterAll(clean)

  test('is the owner\'s, marked with the device, for an hour; neither the key nor the cookie is logged', async () => {
    const d = await device()
    const web = await open(d)
    expect(await mapped(web.header)).toEqual({ userId: ownerId, email: OWNER, scopes: ['admin', 'device:test:mastery'], webDevice: ID })
    expect(Math.abs(Date.parse(web.expiresAt) - Date.now() - WEB_SESSION_MS)).toBeLessThan(60_000)
    const [token] = decodeURIComponent(web.value).split('.')
    expect(logs.length).toBeGreaterThan(0)
    for (const secret of [d.key, web.value, token!]) expect(logs.some((line) => line.includes(secret))).toBe(false)
  })

  test('ends with the key that opened it: revoked, replaced or disabled', async () => {
    const revoked = await device(), first = await open(revoked)
    const other = await device(), second = await open(other)
    await metaDbQuery(`DELETE FROM apikey WHERE id = $1`, [revoked.keyId])
    expect(await mapped(first.header)).toBeNull()
    expect(await mapped(second.header)).toMatchObject({ webDevice: ID })
    await metaDbQuery(`UPDATE apikey SET enabled = false WHERE id = $1`, [other.keyId])
    await expect(mapped(second.header)).rejects.toBeInstanceOf(UnauthorizedError)
  })

  test('is never extended: reading it leaves its expiry, and past its hour it is refused whatever the row says', async () => {
    const d = await device()
    const web = await open(d)
    const read = await http('/get-session', web.header)
    expect((await read.json() as { user: { email: string } }).user.email).toBe(OWNER)
    expect(read.headers.getSetCookie()).toEqual([])
    await mapped(web.header)
    const row = (await metaDbQuery<{ expires_at: Date }>(`SELECT expires_at FROM session WHERE device_key_id = $1`, [d.keyId])).rows[0]!
    expect(row.expires_at.toISOString()).toBe(web.expiresAt)
    await metaDbQuery(`UPDATE session SET created_at = now() - interval '61 minutes', expires_at = now() + interval '7 days' WHERE device_key_id = $1`, [d.keyId])
    await expect(mapped(web.header)).rejects.toBeInstanceOf(UnauthorizedError)
    await open(d) // and the next one clears it away
    expect((await metaDbQuery(`SELECT 1 FROM session WHERE device_key_id = $1`, [d.keyId])).rowCount).toBe(1)
  })

  test('mints and approves nothing that would outlive the key: no API key, no list of sessions, no other device', async () => {
    const web = await open(await device())
    expect((await http('/api-key/create', web.header, { name: 'escape' })).status).toBe(403)
    expect((await http('/list-sessions', web.header)).status).toBe(403)
    expect((await http('/update-user', web.header, { name: 'x' })).status).toBe(403)
    expect((await http('/device/approve', web.header, { userCode: 'ABCDEFGH' })).status).toBe(403)
    const session = (await mapped(web.header))!
    await expect(Promise.resolve().then(() => call(decidePairing, services, { userCode: 'ABCDEFGH', action: 'approve' }, { session } as never))).rejects.toBeInstanceOf(ForbiddenError)
    expect((await http('/sign-out', web.header, {})).status).toBe(200)
    expect(await mapped(web.header)).toBeNull()
  })

  test('needs the device\'s own key, its own client id and a published web UI', async () => {
    const d = await device()
    const attempt = (clientId: string, key?: string, with_ = services) => Promise.resolve().then(() => call(createWebSession, with_, { clientId }, wire(d.session, key)))
    const owners = (await auth.api.createApiKey({ body: { userId: ownerId, name: 'owner' } })).key
    await expect(attempt('another-mac', d.key)).rejects.toBeInstanceOf(ForbiddenError)
    await expect(attempt(ID)).rejects.toBeInstanceOf(Error)
    await expect(attempt(ID, owners)).rejects.toBeInstanceOf(UnauthorizedError)
    await expect(attempt(ID, d.key, { ...(services as object), config: { ...config, endpoints: { ...config.endpoints, web: null } } } as never)).rejects.toBeInstanceOf(NotFoundError)
  })
})
