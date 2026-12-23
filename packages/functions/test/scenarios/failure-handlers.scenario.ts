/**
 * A workflow's failure handler (the compensate of its first step, lib/unwind-error.ts) runs once with the failing
 * step's error, also when its worker dies mid-handler. The CLI vector run is the real service; its model call is the
 * `claude` CLI, which the scenario stack points at /bin/false (scripts/scenarios.ts), so the call fails. Tagged
 * `crash-handler`: scripts/scenarios.ts also runs it on a worker held after the handler's effect, before its checkpoint,
 * and kills that worker (SIGKILL, then SIGTERM); the run ends compensated only once the next worker re-runs the handler.
 * Replaces failure-handlers.test.ts's learningCliVectorE2EWorkflow cases.
 */
import { pikkuFeature, pikkuScenario } from '#pikku/scenarios'

export const failureHandlerScenario = pikkuScenario({
  title: 'A run whose model call fails is failed and cleaned by its handler, once',
  description: 'The CLI vector run: prepare, a model call that fails, then the handler records the error and removes the fixture.',
  tags: ['crash-handler'],
  func: async (_services, _data, { scenario, virtualUsers }) => {
    if (!virtualUsers?.operator) throw new Error('failureHandlerScenario needs the operator virtual user: run it with `bun scripts/scenarios.ts`')
    const fresh = await scenario.given('picks a run id', 'freshId', { of: 'run' })
    const session = await scenario.given('picks a session id', 'freshId', { of: 'session' })
    const mark = await scenario.given('picks a marker', 'freshId', { of: 'marker' })
    const started = await scenario.do('starts a CLI vector run', 'startLearningCliVectorE2E',
      { runId: fresh.id, sessionId: session.id, marker: `cli-vector-e2e-${mark.id}` }, { virtualUser: virtualUsers.operator })
    // A killed handler's step is re-run once its lease lapses (60 s) and a recovery pass sees it.
    const workflowRun = await scenario.expectEventually('the run ends', 'getLearningWorkflowRun', { workflowRunId: started.runId },
      (r) => !['running', 'compensating'].includes(r.status), { virtualUser: virtualUsers.operator, within: '5m', interval: '2s' })
    await scenario.then('it was compensated by its one handler step', 'compensatedOnce', { run: workflowRun })
    const run = await scenario.do('reads the CLI vector run', 'getLearningCliVectorE2E', { runId: fresh.id }, { virtualUser: virtualUsers.operator })
    await scenario.then('the handler recorded the model call\'s error once, after one call', 'failedOnTheCall', { run })
    return { runId: fresh.id }
  },
})

export const failureHandlersFeature = pikkuFeature({
  name: 'Failure handlers',
  description: 'A failed run is failed visibly and cleaned up by its handler, once',
  tags: ['crash-handler'],
  document: false,
  scenarios: [failureHandlerScenario],
})
