import { afterAll, describe, expect, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { metaDbQuery } from '@learner/core/lib/db-metadata/_shared.js'
import { call } from '../../../test/fixtures/call.js'
import { assertLearningReactiveMovingStep, measureLearningReactiveHealthStep } from './learning-reactive-health.function.js'

/**
 * learningReactiveStallCheckWorkflow's two steps, in its order: measure every enabled owner, then fail with the reason
 * when one has stalled (that step has no retries, so the run fails with it). Fixture owners have their own ids and are
 * removed after; no shared row is truncated.
 */
describe.skipIf(!process.env.TEST_DATABASE_URL)('reactive stall check (learner_test)', () => {
  const stalled = `stall-check-red-${randomUUID()}`, idle = `stall-check-idle-${randomUUID()}`
  const logger = { error: () => {}, warn: () => {} }
  afterAll(async () => {
    await metaDbQuery('DELETE FROM learning_reactive_admission WHERE user_id=ANY($1)', [[stalled, idle]])
    await metaDbQuery('DELETE FROM learning_reactive_settings WHERE user_id=ANY($1)', [[stalled, idle]])
  })
  const owner = (userId: string, activatedHoursAgo = 0) => metaDbQuery(`INSERT INTO learning_reactive_settings(user_id,enabled,activated_at,config,revision)
    VALUES($1,true,now()-make_interval(hours=>$2::int),'{"enabled":true,"assessmentEnabled":true,"concurrency":4}','stall-check-fixture')`, [userId, activatedHoursAgo])
  const check = async (userId: string) => call(assertLearningReactiveMovingStep, { logger } as never, await call(measureLearningReactiveHealthStep, {} as never, { userId }, {} as never), {} as never)

  test('a concept waiting past the bound with no settled pass fails the check with its reason', async () => {
    // Switched on before the concept began waiting (7 h): health floors its waiting rules at the switch-on.
    await owner(stalled, 8)
    await metaDbQuery(`INSERT INTO learning_reactive_admission(user_id,session_id,requested_generation,captured_generation,attempts,last_notified_at)
      VALUES($1,$2,1,0,0,now()-interval '7 hours')`, [stalled, randomUUID()])
    const failure = await check(stalled).then(() => null, (error: Error) => error.message)
    // Arrivals are global: other files' fixtures in the window may add a routing message, so the two are checked apart.
    expect(failure).toContain(`Reactive grading stalled: ${stalled}: `)
    expect(failure).toContain('Grading stalled: 1 concepts waiting since')
  })

  test('an idle owner passes green', async () => {
    await owner(idle)
    expect(await check(idle)).toEqual({ checked: 1, status: 'ok', messages: [] })
  })
})
