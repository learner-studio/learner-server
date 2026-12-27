import { expect, test } from 'bun:test'
import { LearnerDesktopHabitsStore } from './learner-desktop-habits-store.js'

test('habit events bind their metadata as text: the release driver refuses a string bound as jsonb', async () => {
  let sql = ''
  const store = new LearnerDesktopHabitsStore((async (text: string) => { sql = text; return { rows: [{}], rowCount: 1 } }) as never)
  const event = { eventId: crypto.randomUUID(), sessionId: 's', timestamp: '2026-01-01T00:00:00Z', habitType: 'h', treatmentArm: 'a', turnDurationSec: 1, breached30s: false, breached60s: false, wasRewarded: false, metadata: {} }
  expect(await store.recordHabitEvents('c', [event])).toEqual({ accepted: 1, duplicates: 0 })
  expect(sql).toContain('$16::text::jsonb')
})
