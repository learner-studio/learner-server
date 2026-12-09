/**
 * The people Learner's scenarios run as (test/scenarios, `pikku scenario run local`). One `defineVirtualUsers` for the
 * project; each address is `<id>@scenario.learner.invalid` (pikku.config.json `scenarios.emailDomain`).
 *
 * Nobody here holds a privilege of their own: Learner's scopes come from `sessionForUser` (auth.ts). The two operators
 * are admins only where the scenario stack (scripts/scenarios.ts) lists them in LEARNER_ADMIN_EMAILS, and every
 * virtual-user sign-in exists only under `pikku dev` or the explicit opt-in (auth.ts), never in production.
 */
import { defineVirtualUsers } from '#pikku/scopes/pikku-virtual-users.gen.js'

defineVirtualUsers({
  operator: {
    name: 'Operator',
    jobTitle: 'Runs the Learner server',
    description: 'Starts and watches the background runs, sets the learning policy and reads the health pages',
    account: {},
  },
  otherOperator: {
    name: 'Other operator',
    jobTitle: 'A second operator of the same server',
    description: 'Exists so a run its owner may read is shown to be hidden from another admin',
    account: {},
  },
  learner: {
    name: 'Learner',
    jobTitle: 'A developer learning while they code',
    description: 'Talks to a coding agent whose hook asks Learner for guidance and reports each turn back',
    account: {},
  },
  otherLearner: {
    name: 'Other learner',
    jobTitle: 'A second developer on the same server',
    description: 'Exists so "you see yours, not theirs" is testable',
    account: {},
  },
})
