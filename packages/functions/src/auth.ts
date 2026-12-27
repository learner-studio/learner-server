import { betterAuth } from 'better-auth'
import { APIError, createAuthMiddleware, getSessionFromCtx, setShouldSkipSessionRefresh } from 'better-auth/api'
import { bearer, deviceAuthorization } from 'better-auth/plugins'
import { apiKey } from '@better-auth/api-key'
import { TestClientId } from '@learner/contract'
import { sql, type Kysely } from 'kysely'
import { VIRTUAL_USER_SIGN_IN_OPT_IN_ENV, pikkuVirtualUser } from '@pikku/better-auth'
import { pikkuBetterAuth } from '#pikku/auth'
import { virtualUserList } from '#pikku/scenarios/pikku-virtual-users.gen.js'
import type { DB } from '@learner/core/db/db.types.js'
import { UnauthorizedError } from '@learner/core/runtime/errors.js'
import type { Session } from '@learner/core/runtime/index.js'

/**
 * Better Auth with the API-key plugin for machine callers (`x-api-key`, metadata on, rate limit off). Human
 * sign-in is Google OAuth when the GOOGLE_OAUTH secret is set.
 *
 * Privilege comes from the OWNING USER, never from the key: `admin` is granted
 * to the emails in LEARNER_ADMIN_EMAILS, so a minted key cannot self-elevate.
 */
export interface AuthConfig {
  baseUrl: string
  adminEmails: readonly string[]
  /** How long a pairing code (device authorization) stays approvable, in seconds. */
  pairingCodeTtlSeconds: number
  /** The web app's root (`<origin>/learner/`), where the approve page is; null when this server publishes none. */
  endpoints: { web: string | null }
}
export interface GoogleProvider { clientId: string; clientSecret: string }

/**
 * A pairing session's life, from its creation: time for a desktop restart to finish the exchange and confirm. Enforced in
 * `pairingSession`, because Better Auth's getSession slides the stored expiry (to its 7-day default) when it reads one.
 */
const PAIRING_SESSION_MS = 10 * 60_000
/**
 * A device web session's life, from its creation (createWebSession): the app opens a new one at half of it. Enforced in
 * `deviceWebSession`, for the same reason.
 */
export const WEB_SESSION_MS = 60 * 60_000
/** All a device web session may do under /api/auth: read itself and sign out; never mint a key or list its owner's sessions. */
const WEB_SESSION_PATHS = new Set(['/get-session', '/sign-out'])
const DEVICE_APPROVAL_PATHS = new Set(['/device', '/device/approve', '/device/deny'])

/**
 * Who may claim, approve or deny a pairing code (docs/specs/server-desktop-pairing.md): an admin for a real device,
 * the CI minter (createTestDevice, server-side) for a `ci-` test device, nobody else. The caller is read here from its
 * bearer token or cookie: the hook runs before `bearer` has turned the one into the other. An API key never gets here:
 * the plugin does not accept its session, so a key's owner decides through `decidePairing`, which signs it in for a minute.
 */
async function assertDeviceApprover(ctx: Parameters<Parameters<typeof createAuthMiddleware>[0]>[0], kysely: Kysely<DB>, config: AuthConfig) {
  // The one field this endpoint acts on; a request that also names a code in the other would be judged on the wrong one.
  const [named, other] = ctx.path === '/device' ? [ctx.query?.user_code, ctx.body?.userCode] : [ctx.body?.userCode, ctx.query?.user_code]
  if (other !== undefined) throw new APIError('BAD_REQUEST', { message: 'Name one user code' })
  const userCode = String(named ?? '')
  // The code as the plugin will find it: exact, else upper-cased without separators (its default alphabet).
  const code = await kysely.selectFrom('deviceCode').select('clientId')
    .where('userCode', 'in', [userCode, userCode.replace(/[^a-zA-Z0-9]/g, '').toUpperCase()]).executeTakeFirst()
  if (!code) return // the plugin answers an unknown code
  const token = /^bearer\s+([^.\s]+)/i.exec(ctx.headers?.get('authorization') ?? '')?.[1]
  const caller = token ? await ctx.context.internalAdapter.findSession(token) : await getSessionFromCtx(ctx)
  const live = caller && new Date(caller.session.expiresAt) > new Date() && !(caller.session as { pairingClientId?: string }).pairingClientId
  const scopes = live ? (await sessionForUser(kysely, config, caller.user.id))?.scopes ?? [] : []
  const test = TestClientId.safeParse(code.clientId).success
  if (test ? !scopes.includes('ci-mint') : !scopes.includes('admin') || code.clientId?.startsWith('ci-')) {
    throw new APIError('FORBIDDEN', { message: test ? 'Only the CI minter approves a test device' : 'Only an admin approves a desktop' })
  }
}

/** The options the runtime and the key-minting script share, so both read and write one set of auth rows. */
function authOptions(kysely: Kysely<DB>, config: AuthConfig, secret: string) {
  if (!secret) throw new Error('BETTER_AUTH_SECRET is required')
  return {
    secret,
    baseURL: config.baseUrl,
    database: { db: kysely, type: 'postgres' as const },
    trustedOrigins: [config.baseUrl],
    session: { additionalFields: {
      pairingClientId: { type: 'string' as const, required: false, input: false },
      deviceKeyId: { type: 'string' as const, required: false, input: false },
    } },
    plugins: [
      apiKey({ enableMetadata: true, enableSessionForAPIKeys: true, rateLimit: { enabled: false }, maximumNameLength: 80 }),
      // A pairing session is a bearer token (the desktop has no cookie jar); bearer is the one way it is presented.
      bearer({ requireSignature: false }),
      deviceAuthorization({
        expiresIn: `${config.pairingCodeTtlSeconds}s`,
        validateClient: (clientId) => CLIENT_ID_PATTERN.test(clientId),
        ...(config.endpoints.web ? { verificationUri: new URL('device', config.endpoints.web).toString() } : {}),
      }),
    ],
    databaseHooks: {
      session: {
        create: {
          // The token endpoint's session is a pairing session: bound to the client id it was approved for, confined to
          // exchangeDeviceSession and confirmDeviceKey (pairingSession), and short-lived. Every other session is untouched.
          before: async (session: { expiresAt: Date }, ctx?: { path?: string; body?: { client_id?: string } } | null) => ctx?.path === '/device/token'
            ? { data: { ...session, pairingClientId: ctx.body?.client_id, expiresAt: new Date(Math.min(+session.expiresAt, Date.now() + PAIRING_SESSION_MS)) } }
            : undefined,
        },
      },
    },
    hooks: {
      before: createAuthMiddleware(async (ctx) => {
        // An API key is a machine credential for the RPCs; over /api/auth/* it may only read its session,
        // never mint keys, rename its user or anything else Better Auth would let any session do.
        if (ctx.headers?.get('x-api-key') && ctx.path !== '/get-session') throw new APIError('FORBIDDEN', { message: 'An API key may only call get-session on /api/auth' })
        // A bearer token over HTTP is a pairing session (people sign in with a cookie): it is for /rpc/exchangeDeviceSession and
        // /rpc/confirmDeviceKey only. The server's own calls (createTestDevice's approval, the session middleware) carry no request.
        if (ctx.request && ctx.headers?.get('authorization')) throw new APIError('FORBIDDEN', { message: 'A bearer token may not call /api/auth' })
        // A web session a device opened (createWebSession) lives in the app's cookie jar. Reading it never extends it, and it
        // reaches nothing here that would outlive the device's key.
        const cookie = await ctx.getSignedCookie(ctx.context.authCookies.sessionToken.name, ctx.context.secret)
        if (cookie && ((await ctx.context.internalAdapter.findSession(cookie))?.session as { deviceKeyId?: string | null } | undefined)?.deviceKeyId) {
          await setShouldSkipSessionRefresh(true)
          if (!WEB_SESSION_PATHS.has(ctx.path ?? '')) throw new APIError('FORBIDDEN', { message: 'A device\'s web session may only read itself and sign out on /api/auth' })
        }
        // A device code is never bound to a user before an approver claims it.
        if (ctx.path === '/device/code' && ctx.body?.user_id) throw new APIError('BAD_REQUEST', { message: 'user_id is not accepted' })
        if (DEVICE_APPROVAL_PATHS.has(ctx.path ?? '')) {
          // The server's own call (asApprover) signs in for one minute. Reading that session must not slide it to 7 days, or a
          // kill before its sign-out would leave it live. For this call only: a person's request still slides theirs.
          if (!ctx.request) await setShouldSkipSessionRefresh(true)
          await assertDeviceApprover(ctx, kysely, config)
        }
      }),
    },
  }
}

/** Better Auth without sign-in providers: the key-minting script and tests, which only mint and read keys. */
export function createAuth(kysely: Kysely<DB>, config: AuthConfig, secret: string) {
  return betterAuth(authOptions(kysely, config, secret))
}
export type Auth = ReturnType<typeof createAuth>

/**
 * A desktop client signs in as its own device user, `<clientId>@devices.learner.invalid`.
 * The `.invalid` TLD can never complete a Google sign-in, so only a pairing
 * (exchangeDeviceSession) creates one. A device user holds the `device` scope
 * and nothing else, and its clientId is fixed by its email.
 */
export const DEVICE_EMAIL_DOMAIN = 'devices.learner.invalid'
export const CLIENT_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,62}$/
export const deviceEmail = (clientId: string): string => `${clientId}@${DEVICE_EMAIL_DOMAIN}`
/** The clientId a session's device user is bound to; `undefined` for a human. */
export function deviceClientId(session: Pick<Session, 'email'> | undefined): string | undefined {
  const [local, domain] = (session?.email ?? '').toLowerCase().split('@')
  return domain === DEVICE_EMAIL_DOMAIN && local && CLIENT_ID_PATTERN.test(local) ? local : undefined
}

/**
 * The CI minter (`mint-api-key.ts --ci-mint`): scope `ci-mint`, confined to creating, seeding and
 * revoking test devices. `.invalid`, so no sign-in can reach it.
 */
export const CI_MINT_EMAIL = 'ci-mint@ci.learner.invalid'

/**
 * The session for a user: identity, plus its scopes (wirings/scopes.wiring.ts): `admin` (and
 * `device:test:mastery`, the mastery feed a device reads) for an admin email, `ci-mint` for the CI
 * minter, `device` for a device user and `device:test` for a live test device. A test device whose
 * row is expired or revoked has no session at all, whether or not the sweep has run.
 */
export async function sessionForUser(kysely: Kysely<DB>, config: Pick<AuthConfig, 'adminEmails'>, userId: string): Promise<Session | undefined> {
  const user = (await sql<{ id: string; email: string; test: boolean | null }>`SELECT u.id, u.email, t.revoked_at IS NULL AND t.expires_at > now() AS test
    FROM "user" u LEFT JOIN learner_test_devices t ON t.user_id = u.id WHERE u.id = ${userId}`.execute(kysely)).rows[0]
  // test === false: an expired or revoked test device. A `ci-` device with no test row at all can only be one recreated
  // after its purge (exchangeDeviceSession mints a test device's key without creating its user): no session either.
  if (!user || user.test === false || (user.test === null && deviceClientId(user)?.startsWith('ci-'))) return undefined
  const email = user.email.toLowerCase()
  const scopes = config.adminEmails.includes(email) ? ['admin', 'device:test:mastery'] : email === CI_MINT_EMAIL ? ['ci-mint']
    : deviceClientId(user) ? [user.test ? 'device:test' : 'device'] : []
  return { userId: user.id, email: user.email, scopes }
}

/**
 * A pairing session (the device token endpoint's) as a Learner session: only the confined `pairing` scope, for the
 * client id it was approved for, whoever approved it. Undefined for any other session, which is its user's; a pairing
 * session past its deadline throws (401), so a caller can never fall back to the approver's own session.
 */
export function pairingSession({ user, session }: { user: { id: string }; session: { id: string; createdAt: Date | string; pairingClientId?: string | null } }): Session | undefined {
  if (!session.pairingClientId) return undefined
  if (!(Date.now() < +new Date(session.createdAt) + PAIRING_SESSION_MS)) throw new UnauthorizedError('This pairing session has expired: pair again')
  return { userId: user.id, email: null, scopes: ['pairing'], pairing: { clientId: session.pairingClientId, sessionId: session.id } }
}

/**
 * A web session a paired device opened (createWebSession) as a Learner session: its owner's own, marked with the device,
 * while the key that opened it is live and still a real device's. Undefined for any other session. One past its hour, or
 * whose key was revoked or disabled, throws (401), so a caller can never fall back to the owner's plain session.
 */
export async function deviceWebSession(kysely: Kysely<DB>, config: Pick<AuthConfig, 'adminEmails'>, { user, session }: { user: { id: string }; session: { createdAt: Date | string; deviceKeyId?: string | null } }): Promise<Session | undefined> {
  if (!session.deviceKeyId) return undefined
  const key = Date.now() < +new Date(session.createdAt) + WEB_SESSION_MS
    ? await kysely.selectFrom('apikey').select('referenceId').where('id', '=', session.deviceKeyId).where('enabled', '=', true)
      .where((eb) => eb.or([eb('expiresAt', 'is', null), eb('expiresAt', '>', new Date())])).executeTakeFirst()
    : undefined
  const device = key && await sessionForUser(kysely, config, key.referenceId)
  const owner = device?.scopes.includes('device') ? await sessionForUser(kysely, config, user.id) : undefined
  if (!owner) throw new UnauthorizedError('This web session has ended')
  return { ...owner, webDevice: deviceClientId(device) }
}

/**
 * Better Auth for the runtime, from the SAME options as the key minting script (`authOptions`), so both read and
 * write one set of `user`/`session`/`apikey` rows. The CLI generates the `/api/auth/**` routes from this export.
 * Google sign-in is on when the GOOGLE_OAUTH secret (`{ clientId, clientSecret }`) is set.
 */
export const auth = pikkuBetterAuth(async ({ kysely, config, secrets, variables }) => {
  const google = await secrets.hasSecret('GOOGLE_OAUTH') ? (await secrets.getSecret<GoogleProvider>('GOOGLE_OAUTH')).reveal() : undefined
  const options = authOptions(kysely, config, (await secrets.getSecret('BETTER_AUTH_SECRET')).reveal() as string)
  return betterAuth({
    ...options,
    // Scenario sign-in (`pikku scenario run`, test/scenarios): the plugin registers its endpoints only under `pikku dev`
    // or PIKKU_ALLOW_VIRTUAL_USER_SIGN_IN, and signs in only `virtualUser` rows, which only it creates. Production sets
    // neither, so it has no such route. The scopes are still sessionForUser's.
    plugins: [...options.plugins, pikkuVirtualUser({
      verifyKey: await variables.get('VIRTUAL_USER_VERIFY_KEY'),
      allowSignIn: await variables.get(VIRTUAL_USER_SIGN_IN_OPT_IN_ENV),
      virtualUserSignIn: { virtualUsers: virtualUserList },
    })],
    ...(google ? { socialProviders: { google } } : {}),
  })
})
