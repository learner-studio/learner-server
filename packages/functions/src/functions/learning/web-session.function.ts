import { makeSignature } from 'better-auth/crypto'
import { pikkuFunc } from '#pikku/function'
import { CreateWebSessionInput, CreateWebSessionOutput } from '@learner/contract'
import { NotFoundError, UnauthorizedError } from '@learner/core/runtime/errors.js'
import { WEB_SESSION_MS } from '../../auth.js'
import { parseInput } from '../../lib/parse-input.js'
import { assertDeviceClient } from './learner-desktop.function.js'
import { masteryLearnerFor } from './mastery-notifications.function.js'

/**
 * The web UI inside the app (docs/specs/server-desktop-pairing.md): a paired device's key traded for a short web session
 * as the device's owner, the learner whose mastery the device already reads (`masteryLearnerFor`). The session row names
 * the key, so it ends with it (`deviceWebSession`, and the row's foreign key). Restart-proof: one insert; a reply lost is
 * a session nobody holds, gone within the hour.
 */
export const createWebSession = pikkuFunc({
  title: 'Open a short web session as the device\'s owner, for the web UI inside the app',
  description: 'A real device\'s key only, for itself; never a test device, the CI minter or a pairing session. The session lasts an hour, ends when the key is revoked, and approves no device. The cookie is returned once and never logged.',
  expose: true, scopes: ['device'],
  input: CreateWebSessionInput, output: CreateWebSessionOutput,
  func: async ({ config, kysely, logger, auth }, raw, { session, http }) => {
    const { clientId } = parseInput(CreateWebSessionInput, raw)
    assertDeviceClient(session, clientId)
    if (!config.endpoints.web) throw new NotFoundError('This server publishes no web UI')
    const authApi = await auth()
    const verified = await authApi.api.verifyApiKey({ body: { key: http?.request?.header('x-api-key') ?? '' } })
    if (!verified.valid || verified.key?.referenceId !== session.userId) throw new UnauthorizedError('A web session is opened with the device\'s own key')
    const ownerId = await masteryLearnerFor({ config, kysely }, session)
    const { internalAdapter, authCookies, secret } = await authApi.$context
    await kysely.deleteFrom('session').where('deviceKeyId', '=', verified.key.id).where('createdAt', '<', new Date(Date.now() - WEB_SESSION_MS)).execute()
    const expiresAt = new Date(Date.now() + WEB_SESSION_MS)
    const { token } = await internalAdapter.createSession(ownerId, false, { deviceKeyId: verified.key.id, expiresAt }, true)
    logger.info({ event: 'web-session-opened', clientId, expiresAt: expiresAt.toISOString() })
    return { cookie: { name: authCookies.sessionToken.name, value: encodeURIComponent(`${token}.${await makeSignature(token, secret)}`) }, expiresAt: expiresAt.toISOString() }
  },
})
