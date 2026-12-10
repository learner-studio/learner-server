export const WorkerIdentity = z.object({ pid: z.number(), role: z.string() })
export const WorkerRuntime = z.object({ processes: z.array(z.object({ role: z.string(), pid: z.number(), revision: z.string(), queues: z.array(z.string()), observedAt: z.string(), live: z.boolean(), health: z.unknown() })) })
import { pikkuFunc, pikkuSessionlessFunc } from '#pikku/function'
import { z } from 'zod'
import { readFile } from 'node:fs/promises'
import { runtimeRole, workerRuntimeDirectory } from '@learner/core/lib/learning/learning-worker-runtime.js'
import { WorkflowRunStatus, getRunUserId } from '@learner/core/lib/workflow/workflow-runs.js'
import { NotFoundError } from '@learner/core/runtime/errors.js'
// No fields. Loose, so its type is an open record of unknown rather than Record<string, never>, which
// the schema generator cannot follow (PKU492) when it reads a shared function's input from its type.
export const Empty = z.looseObject({})
export const learningWorkerIdentityStep = pikkuSessionlessFunc({
  input: Empty, output: WorkerIdentity,
  func: async (): Promise<z.infer<typeof WorkerIdentity>> => {
    if (runtimeRole() !== 'learning-worker') throw new Error('Learning step executed outside its owner')
    return { pid: process.pid, role: runtimeRole() }
  },
})
export const getLearningWorkerRuntime = pikkuFunc({
  title: 'Read separate API and Learning worker liveness', expose: true, readonly: true, scopes: ['admin'],
  input: Empty, output: WorkerRuntime,
  func: async () => {
    const processes = []
    for (const role of ['api', 'learning-worker']) {
      const data = await readFile(`${workerRuntimeDirectory()}/${role}.json`, 'utf8').then(JSON.parse).catch(() => null)
      if (!data) continue
      let live = Date.now() - Date.parse(data.observedAt) < 20000
      try { process.kill(data.pid, 0) } catch { live = false }
      processes.push({ ...data, live })
    }
    return { processes }
  },
})


export const WorkerProbeRun = z.object({ runId: z.string() })
export const WorkerProbeStatus = z.object({ status: z.string(), sleeping: z.boolean(), output: z.unknown().optional() })
export const StartWorkerProbe = z.object({ delay: z.enum(['5s', '30s']).default('5s') })
export const startLearningWorkerProbe = pikkuFunc({
  title: 'Start a no-model Learning worker isolation probe', expose: true, scopes: ['admin'],
  input: StartWorkerProbe, output: WorkerProbeRun,
  func: async (_services, data, { rpc }) => {
    const { runId } = await rpc.startWorkflow('learningWorkerProbeWorkflow', data, { wire: { type: 'rpc' } })
    return { runId }
  },
})
export const getLearningWorkerProbe = pikkuFunc({
  title: 'Read the durable worker isolation probe', expose: true, readonly: true, scopes: ['admin'],
  input: WorkerProbeRun, output: WorkerProbeStatus,
  func: async ({ workflowRunService }, { runId }) => {
    const run = await workflowRunService.getRun(runId)
    if (!run || run.workflow !== 'learningWorkerProbeWorkflow') throw new Error('Worker probe not found')
    const steps = await workflowRunService.getRunSteps(runId)
    return { status: run.status, sleeping: steps.some(step => step.status === 'scheduled'), output: run.output }
  },
})

export const WorkflowRunId = z.object({ workflowRunId: z.string().uuid() })
export const WorkflowRunState = z.object({ workflow: z.string(), status: WorkflowRunStatus, output: z.unknown(),
  steps: z.array(z.object({ stepName: z.string(), status: z.string(), attemptCount: z.number(), error: z.unknown() })) })
/**
 * A workflow run's state, output and steps (attempts, error): how a scenario sees that a killed step ran again, or why
 * a run failed. A run with an owner is its owner's alone, as every owned run's own reader has it.
 */
export const getLearningWorkflowRun = pikkuFunc({
  title: 'Read a workflow run and its steps (an owned run: its owner only)', expose: true, readonly: true, scopes: ['admin'],
  input: WorkflowRunId, output: WorkflowRunState,
  func: async ({ workflowRunService }, { workflowRunId }, { session }) => {
    const run = await workflowRunService.getRun(workflowRunId)
    const owner = run && getRunUserId(run)
    if (!run || (owner && owner !== session.userId)) throw new NotFoundError('Workflow run not found')
    const steps = await workflowRunService.getRunSteps(workflowRunId)
    return { workflow: run.workflow, status: run.status, output: run.output, steps: steps.map(({ stepName, status, attemptCount, error }) => ({ stepName, status, attemptCount, error })) }
  },
})
