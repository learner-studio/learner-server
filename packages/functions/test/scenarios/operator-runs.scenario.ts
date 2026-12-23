/**
 * An operator's background runs, started over the API and read back over it. Replaces the in-process owner tests
 * (hindsight-consolidation-owner, transcript-archive-owner, lossless-archive-owner, reactive-recovery-owner and
 * run-owner's probe case): what those read off the run row (its wire type and owner) protects who may read the run
 * afterwards, so that is what is asserted here.
 */
import { pikkuFeature, pikkuScenario } from '#pikku/scenarios'

const NEEDS = 'needs the operator and otherOperator virtual users: run it with `bun scripts/scenarios.ts`'

export const ownedRunsScenario = pikkuScenario({
  title: 'A run an operator starts is read back by that operator and hidden from another',
  description: 'The Hindsight consolidation checkpoint and the transcript archive sweep are owned by whoever started them.',
  tags: ['runs'],
  func: async (_services, _data, { scenario, virtualUsers }) => {
    if (!virtualUsers?.operator || !virtualUsers.otherOperator) throw new Error(`ownedRunsScenario ${NEEDS}`)
    const checkpoint = await scenario.do('starts a Hindsight consolidation checkpoint', 'startLearningHindsightRealtimeConsolidation',
      { bankId: 'scenario-bank', scope: ['scenario'], sequence: 1, watermark: 'w', pendingFacts: 0, oldestPendingAt: null }, { virtualUser: virtualUsers.operator })
    await scenario.expectEventually('the checkpoint completes: consolidation is off on this server', 'getLearningHindsightRealtimeConsolidation',
      { runId: checkpoint.runId }, (r: { status: string; result: { state: string } | null }) => r.status === 'completed' && r.result?.state === 'disabled',
      { virtualUser: virtualUsers.operator, within: '2m' })
    await scenario.expectError('another operator cannot read that checkpoint', 'getLearningHindsightRealtimeConsolidation', { runId: checkpoint.runId },
      { virtualUser: virtualUsers.otherOperator, matches: 'not found' })

    // Its omitted scan mode is the periodic one; the server's transcript roots are empty.
    const sweep = await scenario.do('starts a transcript archive sweep', 'startLearningTranscriptArchiveSweep', {}, { virtualUser: virtualUsers.operator })
    await scenario.expectEventually('the sweep completes, a periodic scan of nothing', 'getLearningTranscriptArchiveSweep', { runId: sweep.runId },
      (r: { status: string; result: { scanMode: string; sourcesDiscovered: number } | null }) => r.status === 'completed' && r.result?.scanMode === 'periodic' && r.result.sourcesDiscovered === 0,
      { virtualUser: virtualUsers.operator, within: '2m' })
    await scenario.expectError('another operator cannot read that sweep', 'getLearningTranscriptArchiveSweep', { runId: sweep.runId },
      { virtualUser: virtualUsers.otherOperator, matches: 'not found' })
    await scenario.expectError('nor read it as a workflow run', 'getLearningWorkflowRun', { workflowRunId: sweep.runId },
      { virtualUser: virtualUsers.otherOperator, matches: 'not found' })
    return { checkpoint: checkpoint.runId, sweep: sweep.runId }
  },
})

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

export const operatorRunsFeature = pikkuFeature({
  name: 'Operator runs',
  description: 'Who may read a background run an operator started',
  tags: ['runs'],
  document: false,
  scenarios: [ownedRunsScenario, sharedRunsScenario],
})
