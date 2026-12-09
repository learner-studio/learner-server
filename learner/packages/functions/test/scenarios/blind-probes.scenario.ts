/**
 * A blind probe, once decided for a turn, is the turn's answer for good (docs/specs/blind-probes.md, "Restarts"): the
 * hook retries a submit it lost the reply to, and the retry must answer the stored decision, even after the policy that
 * made it has changed. With lostReplyScenario, replaces probe-delivery-restart.test.ts; its kill after the decision
 * commits needs a hold no service call reaches (see the ALL-227 report).
 */
import { pikkuFeature, pikkuScenario } from '#pikku/scenarios'

const PROBING = { blindProbes: true, probeRate: 100, probeHops: 5, injectionRate: 100 }

export const blindProbeReplayScenario = pikkuScenario({
  title: 'A retried turn answers the blind probe it was given, after the policy changed',
  description: 'Probing on, a turn gets a blind probe; probing and injection then go off; every retry of that turn still answers the stored probe.',
  tags: ['hook'],
  func: async (_services, _data, { scenario, virtualUsers }) => {
    if (!virtualUsers?.operator) throw new Error('blindProbeReplayScenario needs the operator virtual user: run it with `bun learner/scripts/scenarios.ts`')
    const policy = await scenario.do('reads the learning policy', 'getLearningPolicy', {}, { virtualUser: virtualUsers.operator })
    await scenario.do('turns every blind probe on', 'saveLearningPolicyFunction', PROBING, { virtualUser: virtualUsers.operator })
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

/**
 * The API dies in the middle of a submit, after the feedback write and before the decision write (the crash-submit
 * entry of scripts/scenarios.ts holds otherOperator's submits there on a victim API, and kills it): the hook sends the
 * turn again to the new API, which decides once, and every later retry answers that decision.
 */
export const lostReplyScenario = pikkuScenario({
  title: 'A turn whose submit died mid-way is decided once by the retry',
  description: 'Probing on, the other operator submits a turn on a probed concept; the API may die before the decision; the retry decides it, and a further retry replays it.',
  tags: ['hook', 'crash-submit'],
  func: async (_services, _data, { scenario, virtualUsers }) => {
    if (!virtualUsers?.operator || !virtualUsers.otherOperator) throw new Error('lostReplyScenario needs the operator and otherOperator virtual users: run it with `bun learner/scripts/scenarios.ts`')
    const policy = await scenario.do('reads the learning policy', 'getLearningPolicy', {}, { virtualUser: virtualUsers.operator })
    await scenario.do('turns every blind probe on', 'saveLearningPolicyFunction', PROBING, { virtualUser: virtualUsers.operator })
    const probed = await scenario.given('a concept whose turns get a blind probe', 'getsABlindProbe', { tries: 20 }, { virtualUser: virtualUsers.operator })
    const decided = await scenario.when('submits a turn on it, again while the reply is lost', 'retriesALostReply', { turn: probed.turn }, { virtualUser: virtualUsers.otherOperator })
    const again = await scenario.do('retries the turn once more', 'submitLearningTurnFeedback', decided.turn, { virtualUser: virtualUsers.otherOperator })
    await scenario.then('the retry answers the decision', 'answersTheStoredDecision', { first: decided.submitted, replays: [again] })
    await scenario.do('restores the learning policy', 'saveLearningPolicyFunction',
      { blindProbes: policy.blindProbes, probeRate: policy.probeRate, probeHops: policy.probeHops, injectionRate: policy.injectionRate }, { virtualUser: virtualUsers.operator })
    return { turnId: decided.turn.turnId, attempts: decided.attempts, replayed: decided.submitted.replayed }
  },
})

export const hookFeature = pikkuFeature({
  name: 'Hook turns',
  description: 'What a coding agent\'s hook is told for a turn, and on a retry',
  tags: ['hook'],
  document: false,
  scenarios: [blindProbeReplayScenario, lostReplyScenario],
})
