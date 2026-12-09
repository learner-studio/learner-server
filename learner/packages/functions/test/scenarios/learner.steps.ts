/**
 * Learner's scenario steps: the assertions a single RPC result does not make by itself. Each runs in the scenario
 * CLI, over what earlier steps returned or over the API as its virtual user, never against the database.
 */
import { pikkuScenarioStep } from '#pikku/scenarios'

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)

export const completedOnOneWorker = pikkuScenarioStep<{ run: { status: string; output?: unknown } }, { pid: number }>({
  name: 'completedOnOneWorker',
  description: 'a worker probe completed, both identity steps on the same learning worker',
  template: 'the probe completed on one worker',
  default: async (_services, { run }) => {
    const output = run.output as { before?: { pid: number; role: string }; after?: { pid: number } } | undefined
    if (run.status !== 'completed' || !output?.before || !output.after) throw new Error(`probe ${JSON.stringify(run)}`)
    if (output.before.role !== 'learning-worker' || output.before.pid !== output.after.pid) throw new Error(`probe ran on ${JSON.stringify(output)}`)
    return { pid: output.before.pid }
  },
})

export const answersTheSameRun = pikkuScenarioStep<{ first: { workflowRunId: string; existing: boolean }; again: { workflowRunId: string; existing: boolean } }, { workflowRunId: string }>({
  name: 'answersTheSameRun',
  description: 'a repeated request answers the run the first one started',
  template: 'the repeat answers the first run',
  default: async (_services, { first, again }) => {
    if (first.existing || !same(again, { workflowRunId: first.workflowRunId, existing: true })) throw new Error(`first ${JSON.stringify(first)}, repeat ${JSON.stringify(again)}`)
    return { workflowRunId: first.workflowRunId }
  },
})
