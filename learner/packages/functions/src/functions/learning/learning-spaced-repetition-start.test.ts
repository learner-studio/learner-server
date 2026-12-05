import { expect, mock, test } from 'bun:test'
import { ForbiddenError } from '@learner/core/runtime/errors.js'
import { call } from '../../../test/fixtures/call.js'

let db = 'learner'
let prior: { workflow_run_id: string } | undefined
mock.module('@learner/core/lib/db-metadata/_shared.js', () => ({ metaDbQuery: async (sql: string) => ({ rows: sql.includes('current_database') ? [{ db }] : prior ? [prior] : [] }) }))
const { startSpacedRepetitionExperiment } = await import('./learning-spaced-repetition-experiment.function.js')

test('the experiment starts only on a test database, once per runId', async () => {
  let started = 0
  const rpc = { startWorkflow: async () => ({ runId: `wf-${++started}` }) }
  const locks = { withLock: (_scope: string, _key: string, fn: () => Promise<unknown>) => fn() }
  const run = () => call(startSpacedRepetitionExperiment, { locks } as never, { runId: crypto.randomUUID(), export: false }, { session: { userId: 'u' }, rpc } as never)
  for (const name of ['learner', 'learner_sim', 'latest', 'contest']) {
    db = name
    await expect(run()).rejects.toBeInstanceOf(ForbiddenError)
  }
  for (const name of ['learner_test', 'learner_sr_test_0a1b2c3d']) {
    db = name
    prior = undefined
    const first = await run()
    expect(first).toEqual({ workflowRunId: `wf-${started}` })
    // A retried call finds the run it started and starts no second one.
    prior = { workflow_run_id: first.workflowRunId }
    expect(await run()).toEqual(first)
  }
  expect(started).toBe(2)
})
