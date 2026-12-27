import { expect, test } from 'bun:test'
import { reviewButton, reviewSummary, type Setup } from './setup'

const setup = (state: Setup['work']['state'], server: Setup['answers']['server'] = 'ssh', installed = false): Setup => ({
  screen: 'review', os: 'linux', coachingBlocked: null, installed, parts: [{ id: 'hindsight', name: 'Hindsight', cost: '', without: '' }, { id: 'growthbook', name: 'GrowthBook', cost: '', without: '' }], afterwards: [], approval: { state: '', message: '' },
  work: { state, steps: [], notes: [], problem: '', log: [] },
  answers: { server, sshHost: 'me@server.example.org', adminEmail: 'admin@example.org', publicUrl: '', existingUrl: 'https://learner.example.org/learner-api', grading: false, without: [], deviceName: 'laptop', hookClaude: true, hookAgy: false, uploader: true, coaching: false },
})

test('the review button asks for the plan again when there is none, and cannot be pressed while setup works', () => {
  expect(reviewButton(setup('ready'))).toEqual({ label: 'Install now', action: 'run', busy: false })
  expect(reviewButton(setup('ready', 'existing')).label).toBe('Connect')
  expect(reviewButton(setup('blocked'))).toEqual({ label: 'Try again', action: 'plan', busy: false })
  expect(reviewButton(setup('failed'))).toEqual({ label: 'Try again', action: 'run', busy: false })
  expect(reviewButton(setup('running')).busy).toBe(true)
})

test('the summary says what will be installed where, and never that nothing changed after an install', () => {
  expect(reviewSummary(setup('ready'))).toContain('on me@server.example.org, over SSH, with Hindsight and GrowthBook')
  const ready = setup('ready')
  expect(reviewSummary({ ...ready, answers: { ...ready.answers, without: ['growthbook'] } })).toContain(', with Hindsight, without GrowthBook.')
  expect(reviewSummary({ ...setup('ready', 'local'), os: 'macos', parts: [] })).toContain('on this Mac. Its')
  expect(reviewSummary(setup('ready'))).toContain('Nothing has changed yet')
  expect(reviewSummary(setup('ready', 'ssh', true))).not.toContain('Nothing has changed yet')
  expect(reviewSummary(setup('ready', 'existing'))).toContain('Nothing is installed on the server')
})
