/**
 * A person's data purge through the API (docs/specs/memory-upgrade-plan.md, upgrade 6). Tagged `crash-purge`:
 * scripts/scenarios.ts also runs it on a worker that pauses after the purge's first step (its deletes committed, its
 * checkpoint not written), kills that worker (SIGKILL, then SIGTERM) and starts a new one; the healthy run is the plain case.
 */
import { pikkuFeature, pikkuScenario } from '#pikku/scenarios'

export const userDataPurgeScenario = pikkuScenario({
  title: 'A purge of a person\'s learning data completes, removing each row once, even when its worker is killed mid-step',
  description: 'The leaver has one live turn and asks for their data to be purged; the purge completes on its own and records one live turn removed.',
  tags: ['crash-purge'],
  func: async (_services, _data, { scenario, virtualUsers }) => {
    if (!virtualUsers?.leaver) throw new Error('userDataPurgeScenario needs the leaver virtual user: run it with `bun scripts/scenarios.ts`')
    await scenario.given('a learner with one live turn', 'hasALiveTurn', { message: 'Please help me with this code.' }, { virtualUser: virtualUsers.leaver })
    const purge = await scenario.do('has their own learning data purged', 'purgeLearningUserData', {}, { virtualUser: virtualUsers.leaver })
    const done = await scenario.expectEventually('the purge completes on its own', 'getLearningUserDataPurge', { purgeId: purge.purgeId },
      (r) => r.status === 'completed', { virtualUser: virtualUsers.leaver, within: '5m', interval: '2s' })
    await scenario.then('the turn was removed once', 'purgedOnce', { purge: done, liveTurns: 1 })
    return done.counts
  },
})

export const userDataPurgeFeature = pikkuFeature({
  name: 'User data purge',
  description: 'A person\'s learning data can be removed, and the removal survives its worker being killed',
  tags: ['crash-purge'],
  document: false,
  scenarios: [userDataPurgeScenario],
})
