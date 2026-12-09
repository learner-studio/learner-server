/**
 * A blind probe, once decided for a turn, is the turn's answer for good (docs/specs/blind-probes.md, "Restarts"): the
 * hook retries a submit it lost the reply to, and the retry must answer the stored decision, even after the policy that
 * made it has changed. Replaces probe-delivery-restart.test.ts, without its process kill: see the ALL-227 report.
 */
import { pikkuFeature, pikkuScenario } from '#pikku/scenarios'

export const blindProbeReplayScenario = pikkuScenario({
  title: 'A retried turn answers the blind probe it was given, after the policy changed',
  description: 'Probing on, a turn gets a blind probe; probing and injection then go off; every retry of that turn still answers the stored probe.',
  tags: ['hook'],
  func: async (_services, _data, { scenario, virtualUsers }) => {
    if (!virtualUsers?.operator) throw new Error('blindProbeReplayScenario needs the operator virtual user: run it with `bun learner/scripts/scenarios.ts`')
    const policy = await scenario.do('reads the learning policy', 'getLearningPolicy', {}, { virtualUser: virtualUsers.operator })
    await scenario.do('turns every blind probe on', 'saveLearningPolicyFunction', { blindProbes: true, probeRate: 100, probeHops: 5, injectionRate: 100 }, { virtualUser: virtualUsers.operator })
    const probed = await scenario.given('a turn was answered with a blind probe', 'getsABlindProbe', { tries: 20 }, { virtualUser: virtualUsers.operator })
    const retried = await scenario.do('retries that turn', 'submitLearningTurnFeedback', probed.turn, { virtualUser: virtualUsers.operator })
    await scenario.do('turns probes and injection off', 'saveLearningPolicyFunction', { blindProbes: false, injectionRate: 0 }, { virtualUser: virtualUsers.operator })
    const late = await scenario.do('retries the turn again', 'submitLearningTurnFeedback', probed.turn, { virtualUser: virtualUsers.operator })
    await scenario.then('both retries answer the stored probe', 'answersTheStoredDecision', { first: probed.submitted, replays: [retried, late] })
    await scenario.do('restores the learning policy', 'saveLearningPolicyFunction',
      { blindProbes: policy.blindProbes, probeRate: policy.probeRate, probeHops: policy.probeHops, injectionRate: policy.injectionRate }, { virtualUser: virtualUsers.operator })
    return { turnId: probed.turn.turnId }
  },
})

export const hookFeature = pikkuFeature({
  name: 'Hook turns',
  description: 'What a coding agent\'s hook is told for a turn, and on a retry',
  tags: ['hook'],
  document: false,
  scenarios: [blindProbeReplayScenario],
})
