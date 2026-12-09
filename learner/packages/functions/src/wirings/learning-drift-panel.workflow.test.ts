import { expect, test } from 'bun:test'
import meta from '../../.pikku/scheduler/pikku-schedulers-wirings-meta.gen.json'

// The step sequence is proved end to end in packages/functions/test/drift-panel.test.ts.
test('ticks daily at 04:00 UTC: the week\'s run starts on Monday, a failed one is retried within the week', () => {
  expect(meta['learning-drift-panel']).toMatchObject({ schedule: '0 4 * * *', pikkuFuncId: 'scheduledLearningDriftPanel' })
})
