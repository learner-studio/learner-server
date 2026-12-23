/**
 * The deterministic experiments an operator runs on a test server, end to end through the API: started, run on the
 * worker's queue, read back. Replaces spaced-repetition-experiment.test.ts.
 */
import { pikkuFeature, pikkuScenario } from '#pikku/scenarios'


export const spacedRepetitionScenario = pikkuScenario({
  title: 'The spaced-repetition experiment passes every prompt and removes its fixture learners',
  description: 'Every fixture case gets the review the policy predicts, at every hop distance, and the run cleans up after itself.',
  tags: ['experiments'],
  func: async (_services, _data, { scenario, virtualUsers }) => {
    if (!virtualUsers?.operator) throw new Error('spacedRepetitionScenario needs the operator virtual user: run it with `bun scripts/scenarios.ts`')
    const fresh = await scenario.given('picks a run id', 'freshId', { of: 'run' })
    const started = await scenario.do('starts the spaced-repetition experiment', 'startSpacedRepetitionExperiment', { runId: fresh.id }, { virtualUser: virtualUsers.operator })
    const run = await scenario.expectEventually('the experiment finishes', 'getSpacedRepetitionExperiment', started,
      (r) => !['running', 'suspended', 'compensating'].includes(r.status), { virtualUser: virtualUsers.operator, within: '5m', interval: '2s' })
    await scenario.then('it passed every case and removed its fixture rows', 'showsNoProblems', { run })
    return started
  },
})

export const experimentsFeature = pikkuFeature({
  name: 'Experiments',
  description: 'Operator-run experiments on a test server',
  tags: ['experiments'],
  document: false,
  scenarios: [spacedRepetitionScenario],
})
