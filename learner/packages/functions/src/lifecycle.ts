import { pikkuServerLifecycle } from '@pikku/core/lifecycle'
import { pikkuState } from '@pikku/core/state'
import { DEFAULT_STEP_RETRIES } from '@pikku/core/workflow'
import { acquireRuntimeRole, publishRuntimeState, releaseRuntimeRole } from '@learner/core/lib/learning/learning-worker-runtime.js'
import { sweepAttemptDirectories, WRAPPER_COMMAND } from '@learner/llm/lib/cli/durable-cli-call.js'
import { registerTelemetryOutbox } from '@learner/llm/lib/llm/learning-experiment-langfuse-transport.js'
import type { SingletonServices } from './application-types.js'

// The standalone release binary is also the durable model-call wrapper (durable-cli-call.ts): `<binary>
// durable-cli-wrapper <dir>` runs one call and exits here, before the entry builds config or services (the entry
// imports this module first). Under `pikku dev`/`serve` the wrapper is the .ts file and this never matches.
if (process.argv[2] === WRAPPER_COMMAND) await import('@learner/llm/lib/cli/durable-cli-wrapper.js')

let heartbeat: ReturnType<typeof setInterval> | undefined

/**
 * What a learner process does around the server `pikku dev`, `pikku serve` and the standalone build start. Both roles
 * run the same server; LEARNER_RUNTIME_ROLE (config.role) picks the work:
 *  - `api` serves RPCs, enqueues and starts runs; workflow recovery is off for it (config.ts).
 *  - `learning-worker` takes the role's singleton fence; the platform module (platform-services.ts) then drains the
 *    pg-boss queues and runs the schedules when LEARNER_SCHEDULES_ENABLED=true, and the runtime starts recovery.
 * Both publish a heartbeat file (learning-worker-runtime.ts), which the deploy and the gate read.
 */
export const serverLifecycle = pikkuServerLifecycle<SingletonServices>({
  // Before the platform module (platform-services.ts) starts the worker's queues in its afterStart.
  beforeStart: async (services) => {
    const { config, workflowService, workflowRunService } = services
    if (config.role !== 'learning-worker') return
    if (config.sim) await prepareSimWorker()
    await acquireRuntimeRole()
    // The one gap in Pikku's recovery (core 0.12.157): a step's retry is two writes (workflow-step-retry.js
    // setStepError, then createRetryAttempt), and a process that dies between them leaves it `failed` with attempts
    // left; replay then fails the run. Under the fence every such row is a dead holder's, so it gets its retry here,
    // before the queues start and recovery resumes the run. Remove once Pikku's replay takes back a failed step with attempts left.
    for (let offset = 0, page; (page = await workflowRunService.listRuns({ status: 'running', limit: 500, offset })).length; offset += 500) {
      for (const run of page) for (const step of await workflowRunService.getRunSteps(run.id)) {
        if (step.status === 'failed' && step.attemptCount <= (step.retries ?? DEFAULT_STEP_RETRIES)) await workflowService.createRetryAttempt(step.stepId, 'pending')
      }
    }
  },
  afterStart: async ({ config, logger }) => {
    if (config.role === 'learning-worker') {
      // Detached model-call results (durable-cli-call.ts) are removed when their receipt is written; this drops the
      // ones whose receipt never came, a week after their last write. At boot only: every deploy restarts the worker.
      const swept = sweepAttemptDirectories()
      if (swept) logger.info({ event: 'llm-attempt-sweep', removed: swept })
    }
    const beat = () => { try { publishRuntimeState(config.role === 'api' ? [] : [...pikkuState(null, 'queue', 'registrations').keys()], { ok: true }) } catch { /* runtime dir optional */ } }
    beat()
    heartbeat = setInterval(beat, 10_000)
    logger.info({ event: `${config.role}-started` })
  },
  // Then the platform module drains pg-boss (30 s graceful stop; a step still running is handed off, not lost:
  // docs/operations/restart-safety.md), so nothing enqueues telemetry onto a stopped queue.
  beforeStop: () => { clearInterval(heartbeat); registerTelemetryOutbox(undefined) },
  // The runtime stops every singleton service between the two hooks. Then the fence goes.
  afterStop: () => releaseRuntimeRole(),
})

/** The sim worker (LEARNER_SIM=true, config.ts) runs only on learner_sim, with its own CLI governor and no Langfuse. */
async function prepareSimWorker() {
  const { SIM_MAX_CONCURRENCY } = await import('@learner/core/lib/learning/learning-sim-run.js')
  const { assertSimDatabase } = await import('@learner/core/lib/learning/learning-sim-experiment.js')
  const { enableCliGovernor } = await import('@learner/llm/lib/llm/llm-limits.js')
  if (await assertSimDatabase() !== 'learner_sim') throw new Error('Refusing: the sim worker runs only on learner_sim')
  enableCliGovernor({ max: SIM_MAX_CONCURRENCY, min: 2 })
  // Simulated calls are recorded in learning_sim_calls; they never reach the owner's Langfuse traces.
  registerTelemetryOutbox(undefined)
}
