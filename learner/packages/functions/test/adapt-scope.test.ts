import { expect, test } from 'bun:test'
import { currentCliContext } from '@learner/llm/lib/cli/cli-telemetry.js'
import { learnerCallScope } from '../src/middleware/learner.middleware.js'

// A queue job (no workflowStep) that runs a durable child inline: Pikku invokes the child's step with
// wire.workflowStep, nested in the job's async context. The step's model calls must carry the child's run and the
// step's name (lease rows, Langfuse session, parentRunId); a nested call inside that step keeps the step's scope.
test('an inline child step under a queue job opens its own scope; a call nested in the step keeps it', async () => {
  const seen: Array<{ label?: string; jobId?: string }> = []
  const see = () => { const { label, jobId } = currentCliContext(); seen.push({ label, jobId }) }
  const services = { logger: console } as never
  const call = (functionId: string, wire: Record<string, unknown>, body: () => Promise<void>) =>
    learnerCallScope(services, { functionId, ...wire } as never, body)
  const step = { workflowStep: { runId: 'child-run', invocationId: 'i', stepId: 's' } }
  await call('queueJobFn', { queue: { queueName: 'q', jobId: 'j' } }, async () => {
    see()
    await call('innerStep', step, async () => { see(); await call('nestedFn', {}, async () => see()) })
  })
  expect(seen).toEqual([{ label: 'queueJobFn', jobId: undefined }, { label: 'innerStep', jobId: 'child-run' }, { label: 'innerStep', jobId: 'child-run' }])
})
