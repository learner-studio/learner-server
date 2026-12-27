import { addGlobalMiddleware, addHTTPMiddleware } from '#pikku/middleware'
import { defineScope } from '#pikku/scopes'
import { appOrigins, externalAccess, learnerCallScope, learnerSession } from '../middleware/learner.middleware.js'

/**
 * The scopes a function may require (auth.ts sessionForUser grants them). A grant satisfies its own scope and every
 * scope below it, so a device (`device`) reaches what a test device (`device:test`) reaches, and both reach the
 * mastery feed (`device:test:mastery`), which admins also hold. `ci-mint`, `device:test` and `pairing` are confined
 * (learner.middleware.ts CONFINED_SCOPES).
 */
defineScope({
  admin: { description: 'An operator (LEARNER_ADMIN_EMAILS)' },
  device: {
    description: 'A paired learner-desktop device',
    scopes: {
      test: {
        description: 'A CI test device: its heartbeat, endpoints, coach design, feed and feedback only',
        scopes: { mastery: { description: 'The mastery feed, baseline and notification feedback (admins hold it too)' } },
      },
    },
  },
  'ci-mint': { description: 'The CI minter: creates, seeds and revokes test devices only' },
  pairing: { description: 'A pairing session (device authorization): exchanges itself for its device key, nothing else' },
})

addGlobalMiddleware([learnerSession, learnerCallScope])
addHTTPMiddleware('*', [appOrigins, externalAccess])
