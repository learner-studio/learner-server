/**
 * The people Learner's scenarios run as (test/scenarios, `pikku scenario run local`). One `defineVirtualUsers` for the
 * project; each address is `<id>@scenario.learner.invalid` (pikku.config.json `scenarios.emailDomain`).
 *
 * Nobody here holds a privilege of their own: Learner's scopes come from `sessionForUser` (auth.ts). All three
 * are admins only where the scenario stack (scripts/scenarios.ts) lists them in LEARNER_ADMIN_EMAILS, and every
 * virtual-user sign-in exists only under `pikku dev` or the explicit opt-in (auth.ts), never in production.
 */
import { defineVirtualUsers } from '#pikku/scopes/pikku-virtual-users.gen.js'

defineVirtualUsers({
  operator: {
    name: 'Operator',
    jobTitle: 'operator who also learns with it',
    description: 'The learner of a Learner server is its first admin: their coding agent\'s hook reports each turn, and they run the background work',
    account: {},
  },
  otherOperator: {
    name: 'Other operator',
    jobTitle: 'A second operator of the same server',
    description: 'Exists so a run its owner may read is shown to be hidden from another admin',
    account: {},
  },
  leaver: {
    name: 'Leaver',
    jobTitle: 'An operator who has their own learning data purged',
    description: 'Exists so a purge removes a person\'s rows while no other scenario is reading them',
    account: {},
  },
})
