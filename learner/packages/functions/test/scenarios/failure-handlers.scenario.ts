/**
 * A workflow's failure handler (the compensate of its first step, lib/unwind-error.ts) runs once with the failing
 * step's error, also when its worker dies mid-handler. The CLI vector run here is the scenario stack's stub
 * (stub-platform-services.fixture.ts): its model call fails and only the handler records anything. Tagged `crash-handler`:
 * scripts/scenarios.ts also runs it on a worker held after the handler's effect, before its checkpoint, and kills
 * that worker (SIGKILL, then SIGTERM); the next worker re-runs the handler to the same single effect.
 * Replaces failure-handlers.test.ts's learningCliVectorE2EWorkflow cases.
 */
import { pikkuFeature, pikkuScenario } from '#pikku/scenarios'

export const failureHandlerScenario = pikkuScenario({
  title: 'A run whose model call fails is failed and cleaned by its handler, once',
  description: 'The CLI vector run: prepare, a model call that fails, then the handler records the error and removes the fixture.',
  tags: ['crash-handler'],
  func: async (_services, _data, { scenario, virtualUsers }) => {
    if (!virtualUsers?.operator) throw new Error('failureHandlerScenario needs the operator virtual user: run it with `bun learner/scripts/scenarios.ts`')
    const runId = crypto.randomUUID()
    const started = await scenario.do('starts a CLI vector run', 'startLearningCliVectorE2E',
      { runId, sessionId: crypto.randomUUID(), marker: `cli-vector-e2e-${crypto.randomUUID()}` }, { virtualUser: virtualUsers.operator })
    // A killed handler's step is re-run once its lease lapses (60 s) and a recovery pass sees it.
    const workflowRun = await scenario.expectEventually('the run ends', 'getLearningWorkflowRun', { workflowRunId: started.runId },
      (r) => !['running', 'compensating'].includes(r.status), { virtualUser: virtualUsers.operator, within: '5m', interval: '2s' })
    await scenario.then('it was compensated by its one handler step', 'compensatedOnce', { run: workflowRun })
    const run = await scenario.do('reads the CLI vector run', 'getLearningCliVectorE2E', { runId }, { virtualUser: virtualUsers.operator })
    const failed = await scenario.then('the handler recorded the model call\'s error once, after one call', 'failedOnTheCall', { run })
    // After a kill mid-handler, scripts/scenarios.ts checks that the handler ran again (twice in all) to that one effect.
    return { runId, handlerRuns: failed.handlerRuns }
  },
})

export const failureHandlersFeature = pikkuFeature({
  name: 'Failure handlers',
  description: 'A failed run is failed visibly and cleaned up by its handler, once',
  tags: ['crash-handler'],
  document: false,
  scenarios: [failureHandlerScenario],
})
