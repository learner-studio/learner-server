import { describe, expect, mock, test } from 'bun:test'
import * as auth from '@learner/functions/auth.js'
import * as shared from '@learner/core/lib/db-metadata/_shared.js'
import type { Session } from '@learner/core/runtime/index.js'

// Real requests through Pikku's own HTTP runner over the generated bootstrap: the REGISTERED global and HTTP
// middleware (wirings/middleware.wiring.ts) run in Pikku's order, then Pikku's function runner applies its own
// session and scope rules. No database: the owning user's session (sessionForUser) is mocked, and Better Auth is a
// stand-in that resolves a credential to its user id from a header.
const owners: Record<string, Session | undefined> = {
  'u-admin': { userId: 'u-admin', email: 'a@example.org', scopes: ['admin', 'device:test:mastery'] },
  'u-app': { userId: 'u-app', email: 'b@example.org', scopes: ['device'] },
  'u-td': { userId: 'u-td', email: 'td@devices.learner.invalid', scopes: ['device:test'] },
  'u-ci': { userId: 'u-ci', email: 'ci@devices.learner.invalid', scopes: ['ci-mint'] },
  'u-dev': { userId: 'u-dev', email: 'my-mac@devices.learner.invalid', scopes: ['device'] },
  'u-human': { userId: 'u-human', email: 'h@example.org', scopes: [] },
}
mock.module('@learner/functions/auth.js', () => ({ ...auth, sessionForUser: async (_k: unknown, _c: unknown, userId: string) => owners[userId] }))
// The stored policy row is corrupt (getLearningPolicy parses stored data); every other metadata query finds nothing.
mock.module('@learner/core/lib/db-metadata/_shared.js', () => ({ ...shared, metaDbQuery: async (sql: string) => ({
  rows: sql.includes('learning_policy_settings') ? [{ settings: { injectionRate: 'corrupt' }, updated_at: new Date() }] : [] }) }))
process.env.LEARNING_LOCAL_MVP_ENABLED = 'true'

await import('../.pikku/pikku-bootstrap.gen.js')
await import('../src/services.js') // registers Learner's error classes with Pikku (status mapping)
const { setSingletonServices } = await import('@pikku/core/state')
const { fetch } = await import('@pikku/core/http')
const { CFWorkerSchemaService } = await import('@pikku/schema-cfworker')
const logger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {}, trace: () => {}, setLevel: () => {} }
const betterAuth = async () => ({ api: { getSession: async ({ headers }: { headers: Headers }) => {
  // `<user>+pairing[-expired]`: a pairing session that user approved, just issued or 11 minutes old.
  const [id, pairing] = headers.get('x-test-user')?.split('+') ?? []
  return id ? { user: { id, email: `${id}@example.org` }, session: { id: 's', userId: id, createdAt: new Date(Date.now() - (pairing === 'pairing-expired' ? 11 * 60_000 : 0)),
    ...(pairing ? { pairingClientId: 'my-mac' } : {}) } } : null
} } })
setSingletonServices({
  logger, schema: new CFWorkerSchemaService(logger as never), auth: betterAuth, kysely: {},
  db: { query: async () => ({ rows: [] }) }, config: { role: 'api', adminEmails: ['a@example.org'] }, variables: { get: () => undefined },
} as never)

const request = async (method: string, path: string, user?: string, body?: unknown) =>
  (await fetch(new Request(`http://local${path}`, {
    method, headers: { 'content-type': 'application/json', ...(user ? { 'x-test-user': user } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}),
  }))).status
const rpc = (name: string, user?: string, extra: Record<string, unknown> = {}) => request('POST', `/rpc/${name}`, user, { data: {}, ...extra })
/** Past every access rule: the body ran (and here fails on the stub services) instead of a 401, 403 or 404. */
const admitted = (status: number) => ![401, 403, 404].includes(status)

describe('access over real HTTP, through the registered middleware', () => {
  test('/rpc: a native admin function needs a session (401) and the scope (403); confined credentials are refused', async () => {
    expect(await rpc('selectLearningDriftPanel')).toBe(401)
    expect(await rpc('selectLearningDriftPanel', 'u-app')).toBe(403)
    expect(await rpc('selectLearningDriftPanel', 'u-td')).toBe(403)
    expect(await rpc('selectLearningDriftPanel', 'u-ci')).toBe(403)
    expect(admitted(await rpc('selectLearningDriftPanel', 'u-admin'))).toBe(true)
  })

  test('/rpc: an unexposed step, a workflow, an unknown or versioned name is not found; the body cannot rename the target', async () => {
    for (const name of ['planLearningDriftPanelWeekStep', 'learningDriftPanelWorkflow', 'noSuchFunction', 'selectLearningDriftPanel@v1']) {
      expect(await rpc(name, 'u-admin')).toBe(404)
    }
    // A body `rpcName` that differs from the path is refused (Pikku merges path and body and rejects the conflict).
    expect(await rpc('selectLearningDriftPanel', 'u-admin', { rpcName: 'planLearningDriftPanelWeekStep' })).toBe(422)
  })

  test('/rpc: confined admission and the ci-mint opt-in (shared or native alike)', async () => {
    expect(admitted(await rpc('getPairingEndpoints', 'u-td'))).toBe(true)
    expect(await rpc('recordHabitEvents', 'u-td')).toBe(403)
    expect(admitted(await rpc('createTestDevice', 'u-ci'))).toBe(true)
    expect(await rpc('createTestDevice', 'u-admin')).toBe(403)
  })

  test('/rpc: only an admin decides a pairing: no session 401; a scopeless sign-in, a device, a test device and the minter 403', async () => {
    const extra = { data: { userCode: 'ABCDEFGH', action: 'approve' } }
    expect(await rpc('decidePairing', undefined, extra)).toBe(401)
    for (const user of ['u-human', 'u-dev', 'u-td', 'u-ci']) expect([user, await rpc('decidePairing', user, extra)]).toEqual([user, 403])
    expect(admitted(await rpc('decidePairing', 'u-admin', extra))).toBe(true)
  })

  test('CORS: only the app\'s own origins, for a bearer and never a cookie; a refusal still carries it', async () => {
    const send = (method: string, origin: string) => fetch(new Request('http://local/rpc/getMasteryProgress', { method, headers: { origin, 'content-type': 'application/json' }, ...(method === 'POST' ? { body: '{"data":{}}' } : {}) }))
    for (const origin of ['tauri://localhost', 'http://tauri.localhost']) {
      const preflight = await send('OPTIONS', origin)
      expect([preflight.status, preflight.headers.get('access-control-allow-origin'), preflight.headers.get('access-control-allow-credentials')]).toEqual([204, origin, null])
      expect(preflight.headers.get('access-control-allow-headers')).toBe('Content-Type, Authorization, x-learner-webhook-test')
      const refused = await send('POST', origin)
      expect([refused.status, refused.headers.get('access-control-allow-origin')]).toEqual([401, origin])
    }
    expect((await send('OPTIONS', 'https://example.org')).headers.get('access-control-allow-origin')).toBeNull()
  })

  test('/rpc: only a paired device opens a web session: no session 401; every other credential 403', async () => {
    const extra = { data: { clientId: 'my-mac' } }
    expect(await rpc('createWebSession', undefined, extra)).toBe(401)
    for (const user of ['u-human', 'u-td', 'u-ci', 'u-admin', 'u-admin+pairing']) expect([user, await rpc('createWebSession', user, extra)]).toEqual([user, 403])
    expect(admitted(await rpc('createWebSession', 'u-dev', extra))).toBe(true)
    expect(await rpc('createWebSession', 'u-dev', { data: { clientId: 'another-mac' } })).toBe(403)
  })

  test('/rpc: a pairing session past its deadline is a 401, even an admin\'s: it never falls back to the approver\'s own session', async () => {
    expect(await rpc('exchangeDeviceSession', 'u-admin+pairing-expired')).toBe(401)
    expect(await rpc('selectLearningDriftPanel', 'u-admin+pairing-expired')).toBe(401)
    expect(admitted(await rpc('exchangeDeviceSession', 'u-admin+pairing', { data: { clientId: 'my-mac' } }))).toBe(true)
    expect(await rpc('selectLearningDriftPanel', 'u-admin+pairing')).toBe(403)
  })

  test('/rpc: the Learning hook transport admits an admin and a paired device; refuses anonymous, a test device, the minter and a scopeless sign-in', async () => {
    for (const name of ['beginLearningFeedbackTurn', 'submitLearningTurnFeedback', 'getLearningFeedbackCatalog', 'getLearningHookContext',
      'recordLearningFeedbackTrace', 'recordLearningHookHealth', 'notifyLearningTranscriptChanged']) {
      expect(await rpc(name)).toBe(401)
      expect(await rpc(name, 'u-td')).toBe(403)
      expect(await rpc(name, 'u-ci')).toBe(403)
      expect(admitted(await rpc(name, 'u-admin'))).toBe(true)
      expect(admitted(await rpc(name, 'u-dev'))).toBe(true)
      // No scope at all passes the access rules (these functions list none) and is refused where the learner is chosen,
      // the first thing each body does. 422 is input validation running before the body on the empty input.
      expect([403, 422]).toContain(await rpc(name, 'u-human'))
    }
  })

  test('/rpc: a device\'s own functions refuse no session (401); a scopeless sign-in never reaches the body', async () => {
    expect(await rpc('getPairingEndpoints', 'u-human')).toBe(403)
    for (const name of ['getPairingEndpoints', 'uploadTranscript', 'getTranscriptUploadState']) {
      expect(await rpc(name)).toBe(401)
      // The upload functions name no scope: their body refuses (403), after input validation (422) on the empty input.
      expect([403, 422]).toContain(await rpc(name, 'u-human'))
      expect(admitted(await rpc(name, 'u-dev'))).toBe(true)
    }
  })

  test('/rpc: input only a body\'s own Zod parse refuses (a .refine, parseInput) is a 422, not a 500 a client retries', async () => {
    expect(await rpc('getTranscriptUploadState', 'u-dev', { data: { provider: 'claude', clientId: 'my-mac', paths: ['notes.txt'] } })).toBe(422)
  })

  test('/rpc: stored data that fails its schema is the server\'s fault: a 500, never "invalid input"', async () => {
    expect(await rpc('getLearningPolicy', 'u-admin')).toBe(500)
  })

  test('the machine route refuses no session, a session without a machine key and a confined credential', async () => {
    const route = '/api/internal/hindsight/v1/chat/completions'
    expect(await request('POST', route)).toBe(401)
    for (const user of ['u-app', 'u-td']) expect([user, admitted(await request('POST', route, user))]).toEqual([user, false])
  })

  test('the health route and Pikku\'s own /api/auth routes are open to every credential, confined ones included', async () => {
    expect(await request('GET', '/api/health')).toBe(200)
    expect(await request('GET', '/api/health', 'u-ci')).toBe(200)
    for (const user of ['u-td', 'u-ci']) expect(admitted(await request('GET', '/api/auth/get-session', user))).toBe(true)
  })

  test('a valid credential whose user has no Learner session (a revoked test device) is refused, not served anonymously', async () => {
    expect(await request('GET', '/api/health', 'u-revoked')).toBe(401)
    expect(await rpc('getPairingEndpoints', 'u-revoked')).toBe(401)
  })
})
