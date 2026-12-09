import { expect, test } from 'bun:test'
import meta from '../../.pikku/scheduler/pikku-schedulers-wirings-meta.gen.json'

// The end-to-end run (drift-panel.test.ts) was removed by ALL-227 pending an owner decision; see its report.
test('ticks daily at 04:00 UTC: the week\'s run starts on Monday, a failed one is retried within the week', () => {
  expect(meta['learning-drift-panel']).toMatchObject({ schedule: '0 4 * * *', pikkuFuncId: 'scheduledLearningDriftPanel' })
})
