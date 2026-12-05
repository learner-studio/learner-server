import { expect, mock, test } from 'bun:test'
import { ForbiddenError } from '@learner/core/runtime/errors.js'
import { call } from '../../../test/fixtures/call.js'

let db = 'learner'
mock.module('@learner/core/lib/db-metadata/_shared.js', () => ({ metaDbQuery: async () => ({ rows: [{ db }] }) }))
const { startSpacedRepetitionExperiment } = await import('./learning-spaced-repetition-experiment.function.js')

test('the experiment starts only on a test database', async () => {
  const rpc = { startWorkflow: async () => ({ runId: 'wf-1' }) }
  const run = () => call(startSpacedRepetitionExperiment, {} as never, { runId: crypto.randomUUID(), export: false }, { session: { userId: 'u' }, rpc } as never)
  await expect(run()).rejects.toBeInstanceOf(ForbiddenError)
  db = 'learner_test'
  expect(await run()).toEqual({ workflowRunId: 'wf-1' })
})
