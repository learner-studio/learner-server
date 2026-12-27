import { describe, expect, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { bindDatabase, createDatabase } from '@learner/core/db/handle.js'
import { ownTestDatabaseUrl } from '@learner/core/db/own-test-database.js'
import { metaDbQuery as q } from '@learner/core/lib/db-metadata/_shared.js'
import { PROFILE_SESSION } from '@learner/core/lib/learning/learning-learner-profile.js'
import { settleLearningReactivePassStep } from './learning-reactive-consolidation.function.js'

// What starts the profile: the reactive concept workflow's settle step (its body replays after a kill).
const url = await ownTestDatabaseUrl('profile')
if (url) bindDatabase(createDatabase(url, { max: 2, applicationName: 'learner-test-profile-settle' }))
describe.skipIf(!url)('the reactive settle step and the profile lane', () => {
  test('a settled pass marks the learner\'s profile due once, replayed or not, and a failing profile dispatch never fails the settle', async () => {
    const pass = { userId: `profile-${randomUUID()}`, sessionId: randomUUID(), dispatchId: randomUUID(), runId: randomUUID(), generation: 1 }
    const invoked: string[] = [], logged: unknown[] = []
    const services = { locks: { withLock: (_site: string, _key: string, fn: () => Promise<unknown>) => fn() }, logger: { error: (e: unknown) => logged.push(e) } }
    const wire = { rpc: { invoke: async (name: string) => { invoked.push(name); throw new Error('queue down') } } }
    for (const _replay of [1, 2]) expect(await settleLearningReactivePassStep.func(services as never, pass, wire as never)).toEqual({ started: 0 })
    expect((await q('SELECT session_id, requested_generation::int AS requested, captured_generation::int AS captured FROM learning_learner_profile_admission WHERE user_id=$1', [pass.userId])).rows)
      .toEqual([{ session_id: PROFILE_SESSION, requested: 1, captured: 0 }])
    expect(invoked).toEqual(['dispatchLearningLearnerProfileStep', 'dispatchLearningLearnerProfileStep'])
    expect(logged).toHaveLength(2)
    await q('DELETE FROM learning_learner_profile_admission WHERE user_id=$1', [pass.userId])
  })
})
