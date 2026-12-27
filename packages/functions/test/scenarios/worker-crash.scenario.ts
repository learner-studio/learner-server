/**
 * Restart safety through the API (docs/operations/restart-safety.md): a run whose worker dies mid-step finishes on
 * the next worker by itself. Tagged `crash-probe`: scripts/scenarios.ts runs it on a worker that pauses after the probe's
 * identity step (its side effect done, its checkpoint not written), kills that worker (SIGKILL, then SIGTERM) and
 * starts a new one; the healthy run is the plain case. It also checks the pid the probe reports is not one of the killed worker's: the step ran again.
 * Replaces restart-recovery's probe cases (the step re-run after a kill, the sleep woken on the new worker).
 */
import { pikkuFeature, pikkuScenario } from '#pikku/scenarios'

export const workerCrashScenario = pikkuScenario({
  title: 'A run whose worker is killed mid-step completes on the next worker',
  description: 'The worker probe: identity step, a 5 s durable sleep, identity step. Run by scripts/scenarios.ts, which kills the worker mid-step.',
  tags: ['crash-probe'],
  func: async (_services, _data, { scenario, virtualUsers }) => {
    if (!virtualUsers?.operator || !virtualUsers.otherOperator) throw new Error('workerCrashScenario needs the operator and otherOperator virtual users: run it with `bun scripts/scenarios.ts`')
    const probe = await scenario.do('starts a worker probe', 'startLearningWorkerProbe', { delay: '5s' }, { virtualUser: virtualUsers.operator })
    // A killed worker's step is re-run once its lease lapses (60 s; 15 s on the runner's servers) and a recovery pass sees it.
    // The probe has no owner: another operator reads it.
    const done = await scenario.expectEventually('another operator sees the probe complete on its own', 'getLearningWorkerProbe', { runId: probe.runId },
      (r) => r.status === 'completed' || r.status === 'failed', { virtualUser: virtualUsers.otherOperator, within: '5m', interval: '2s' })
    await scenario.then('the probe completed on one live worker', 'completedOnOneWorker', { run: done })
    return done.output
  },
})

export const restartFeature = pikkuFeature({
  name: 'Restart safety',
  description: 'Work survives its worker being killed at any instant',
  tags: ['crash-probe'],
  document: false,
  scenarios: [workerCrashScenario],
})
