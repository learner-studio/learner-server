import { betterAuth } from 'better-auth'
import { APIError, createAuthMiddleware } from 'better-auth/api'
import { apiKey } from '@better-auth/api-key'
import { sql, type Kysely } from 'kysely'
import { VIRTUAL_USER_SIGN_IN_OPT_IN_ENV, pikkuVirtualUser } from '@pikku/better-auth'
import { pikkuBetterAuth } from '#pikku/auth'
import { virtualUserList } from '#pikku/scenarios/pikku-virtual-users.gen.js'
import type { DB } from '@learner/core/db/db.types.js'
import type { Session } from '@learner/core/runtime/index.js'

/**
 * Better Auth with the API-key plugin, configured as the previous host had it
 * for machine callers (`x-api-key`, metadata on, rate limit off). Human
 * sign-in is Google OAuth when the GOOGLE_OAUTH secret is set.
 *
 * Privilege comes from the OWNING USER, never from the key: `admin` is granted
 * to the emails in LEARNER_ADMIN_EMAILS, so a minted key cannot self-elevate.
 */
export interface AuthConfig { baseUrl: string; adminEmails: readonly string[] }
export interface GoogleProvider { clientId: string; clientSecret: string }

/** The options the runtime and the key-minting script share, so both read and write one set of auth rows. */
function authOptions(kysely: Kysely<DB>, config: AuthConfig, secret: string) {
  if (!secret) throw new Error('BETTER_AUTH_SECRET is required')
  return {
    secret,
    baseURL: config.baseUrl,
    database: { db: kysely, type: 'postgres' as const },
    trustedOrigins: [config.baseUrl],
    plugins: [apiKey({ enableMetadata: true, enableSessionForAPIKeys: true, rateLimit: { enabled: false }, maximumNameLength: 80 })],
    // An API key is a machine credential for the RPCs; over /api/auth/* it may only read its session,
    // never mint keys, rename its user or anything else Better Auth would let any session do.
    hooks: {
      before: createAuthMiddleware(async (ctx) => {
        if (ctx.headers?.get('x-api-key') && ctx.path !== '/get-session') throw new APIError('FORBIDDEN', { message: 'An API key may only call get-session on /api/auth' })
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
 * The `.invalid` TLD can never complete a Google sign-in, so only
 * `mint-api-key.ts --device` creates one. A device user holds the `device` scope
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
  // after its purge (createTestDevice mints without creating, mint-api-key and pairDesktop refuse ci- ids): no session either.
  if (!user || user.test === false || (user.test === null && deviceClientId(user)?.startsWith('ci-'))) return undefined
  const email = user.email.toLowerCase()
  const scopes = config.adminEmails.includes(email) ? ['admin', 'device:test:mastery'] : email === CI_MINT_EMAIL ? ['ci-mint']
    : deviceClientId(user) ? [user.test ? 'device:test' : 'device'] : []
  return { userId: user.id, email: user.email, scopes }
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
