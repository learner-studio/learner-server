/**
 * An operator's background runs, started over the API and read back over it. Replaces the in-process owner tests
 * (lossless-archive-owner, reactive-recovery-owner and run-owner's probe case): what those read off the run row (its
 * wire type and owner) protects who may read the run afterwards, so that is what is asserted here.
 */
import { pikkuFeature, pikkuScenario } from '#pikku/scenarios'

const NEEDS = 'needs the operator and otherOperator virtual users: run it with `bun scripts/scenarios.ts`'

export const sharedRunsScenario = pikkuScenario({
  title: 'A run with no owner is any operator\'s',
  description: 'The worker probe (no owner) and the lossless archive sweep are read by every admin; a repeated recovery request answers its first run.',
  tags: ['runs'],
  func: async (_services, _data, { scenario, virtualUsers }) => {
    if (!virtualUsers?.operator || !virtualUsers.otherOperator) throw new Error(`sharedRunsScenario ${NEEDS}`)
    // The omitted delay is the 5 s one: the probe sleeps, then completes.
    const probe = await scenario.do('starts a worker probe', 'startLearningWorkerProbe', {}, { virtualUser: virtualUsers.operator })
    await scenario.expectEventually('another operator sees the probe complete', 'getLearningWorkerProbe', { runId: probe.runId },
      (r) => r.status === 'completed', { virtualUser: virtualUsers.otherOperator, within: '2m' })

    const archive = await scenario.do('starts a lossless archive backfill', 'startLearningLosslessArchiveSweep', {}, { virtualUser: virtualUsers.operator })
    await scenario.expectEventually('another operator sees the backfill finish', 'getLearningLosslessArchiveSweep', { runId: archive.runId },
      (r) => r.status === 'completed', { virtualUser: virtualUsers.otherOperator, within: '2m' })

    const request = await scenario.given('picks a request id', 'freshId', { of: 'request' })
    const first = await scenario.do('asks for a reactive grading recovery', 'recoverLearningReactiveGrading', { requestId: request.id }, { virtualUser: virtualUsers.operator })
    const again = await scenario.do('asks again with the same request id', 'recoverLearningReactiveGrading', { requestId: request.id }, { virtualUser: virtualUsers.operator })
    await scenario.then('the repeat answers the first run instead of starting a second', 'answersTheSameRun', { first, again })
    return { probe: probe.runId, archive: archive.runId, recovery: first.workflowRunId }
  },
})

export const ownedRunsScenario = pikkuScenario({
  title: 'A run an operator starts is read back by that operator and hidden from another',
  description: 'A semantic index run is owned by whoever started it.',
  tags: ['runs'],
  func: async (_services, _data, { scenario, virtualUsers }) => {
    if (!virtualUsers?.operator || !virtualUsers.otherOperator) throw new Error(`ownedRunsScenario ${NEEDS}`)
    // Nothing is uploaded, so the run freezes no message and embeds nothing.
    const index = await scenario.do('starts a semantic index run', 'startLearningIndex', {}, { virtualUser: virtualUsers.operator })
    await scenario.expectEventually('the operator sees it complete', 'getLearningWorkflowRun', { workflowRunId: index.runId },
      (r) => r.status === 'completed', { virtualUser: virtualUsers.operator, within: '2m' })
    await scenario.expectError('another operator cannot read that run', 'getLearningWorkflowRun', { workflowRunId: index.runId },
      { virtualUser: virtualUsers.otherOperator, matches: 'not found' })
    return { index: index.runId }
  },
})

export const operatorRunsFeature = pikkuFeature({
  name: 'Operator runs',
  description: 'Who may read a background run an operator started',
  tags: ['runs'],
  document: false,
  scenarios: [sharedRunsScenario, ownedRunsScenario],
})
