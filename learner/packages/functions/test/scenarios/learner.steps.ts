/**
 * Learner's scenario steps: the assertions a single RPC result does not make by itself. Each runs in the scenario
 * CLI, over what earlier steps returned or over the API as its virtual user, never against the database.
 */
import { pikkuScenarioStep } from '#pikku/scenarios'

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)

export const answersTheSameRun = pikkuScenarioStep<{ first: { workflowRunId: string; existing: boolean }; again: { workflowRunId: string; existing: boolean } }, { workflowRunId: string }>({
  name: 'answersTheSameRun',
  description: 'a repeated request answers the run the first one started',
  template: 'the repeat answers the first run',
  default: async (_services, { first, again }) => {
    if (first.existing || !same(again, { workflowRunId: first.workflowRunId, existing: true })) throw new Error(`first ${JSON.stringify(first)}, repeat ${JSON.stringify(again)}`)
    return { workflowRunId: first.workflowRunId }
  },
})
