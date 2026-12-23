/**
 * A blind probe, once decided for a turn, is the turn's answer for good (docs/specs/blind-probes.md, "Restarts"): the
 * hook retries a submit it lost the reply to, and the retry must answer the stored decision, even after the policy that
 * made it has changed. With the two lost-reply scenarios below, replaces probe-delivery-restart.test.ts.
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

const NEEDS = 'needs the operator and otherOperator virtual users: run it with `bun learner/scripts/scenarios.ts`'

/**
 * The API dies in the middle of a submit (scripts/scenarios.ts, crash-submit-before: the decision write never reaches
 * Postgres): the hook sends the turn again to the new API, which finds the feedback stored and decides once.
 */
export const lostReplyScenario = pikkuScenario({
  title: 'A turn whose submit died before its decision is decided once by the retry',
  description: 'Probing on, the other operator submits a turn on a probed concept; the API may die before the decision; the retry decides it, and a further retry replays it.',
  tags: ['hook', 'crash-submit-before'],
  func: async (_services, _data, { scenario, virtualUsers }) => {
    if (!virtualUsers?.operator || !virtualUsers.otherOperator) throw new Error(`lostReplyScenario ${NEEDS}`)
    const policy = await scenario.do('reads the learning policy', 'getLearningPolicy', {}, { virtualUser: virtualUsers.operator })
    await scenario.do('turns every blind probe on', 'saveLearningPolicyFunction', PROBING, { virtualUser: virtualUsers.operator })
    const probed = await scenario.given('a concept whose turns get a blind probe', 'getsABlindProbe', { tries: 20 }, { virtualUser: virtualUsers.operator })
    const decided = await scenario.when('submits a turn on it, again while the reply is lost', 'retriesALostReply', { turn: probed.turn, probesOffAfterLoss: false }, { virtualUser: virtualUsers.otherOperator })
    const again = await scenario.do('retries the turn once more', 'submitLearningTurnFeedback', decided.turn, { virtualUser: virtualUsers.otherOperator })
    await scenario.then('the retry answers the decision', 'answersTheStoredDecision', { first: decided.submitted, replays: [again] })
    await scenario.do('restores the learning policy', 'saveLearningPolicyFunction',
      { blindProbes: policy.blindProbes, probeRate: policy.probeRate, probeHops: policy.probeHops, injectionRate: policy.injectionRate }, { virtualUser: virtualUsers.operator })
    return { turnId: decided.turn.turnId, attempts: decided.attempts, replayed: decided.submitted.replayed }
  },
})

/**
 * The API dies after the decision committed and before its reply (crash-submit-after): probing then goes off, and the
 * hook's resend must still answer the probe that was decided, not a new decision.
 */
export const lostDecisionReplyScenario = pikkuScenario({
  title: 'A turn whose decision committed but whose reply was lost answers that decision, after the policy changed',
  description: 'Probing on, the other operator submits a turn on a probed concept; the API may die after the decision commits; probing goes off; the resend answers the stored probe.',
  tags: ['hook', 'crash-submit-after'],
  func: async (_services, _data, { scenario, virtualUsers }) => {
    if (!virtualUsers?.operator || !virtualUsers.otherOperator) throw new Error(`lostDecisionReplyScenario ${NEEDS}`)
    const policy = await scenario.do('reads the learning policy', 'getLearningPolicy', {}, { virtualUser: virtualUsers.operator })
    await scenario.do('turns every blind probe on', 'saveLearningPolicyFunction', PROBING, { virtualUser: virtualUsers.operator })
    const probed = await scenario.given('a concept whose turns get a blind probe', 'getsABlindProbe', { tries: 20 }, { virtualUser: virtualUsers.operator })
    const decided = await scenario.when('submits a turn on it, probes going off once a reply is lost', 'retriesALostReply', { turn: probed.turn, probesOffAfterLoss: true }, { virtualUser: virtualUsers.otherOperator })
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
  scenarios: [blindProbeReplayScenario, lostReplyScenario, lostDecisionReplyScenario],
})
