import { expect, test } from 'bun:test'
import { gradingBlocked, reviewButton, reviewSummary, type Setup } from './setup'

const part = (name: string) => ({ id: name.toLowerCase(), name, cost: '', needs: '', without: '' })
const none = { needs: [], base: null, parts: [], unavailable: [], grading: { requires: ['embeddings'] } }
const setup = (state: Setup['work']['state'], server: Setup['answers']['server'] = 'ssh', installed = false): Setup => ({
  screen: 'review', os: 'linux', helperBlocked: null, candidate: false, installed, leftOut: [], offers: { ssh: { ...none, parts: [part('Embeddings'), part('GrowthBook')] }, local: none, existing: none }, chatTools: [], afterwards: [], approval: { state: '', message: '' },
  work: { state, steps: [], notes: [], problem: '', log: [] },
  answers: { server, sshHost: 'me@server.example.org', adminEmail: 'admin@example.org', publicUrl: '', existingUrl: 'https://learner.example.org/learner-api', grading: false, without: [], deviceName: 'laptop', hookClaude: true, hookAgy: false, uploader: true, coaching: false, chatImports: false, chats: false },
})

test('the review button asks for the plan again when there is none, and cannot be pressed while setup works', () => {
  expect(reviewButton(setup('ready'))).toEqual({ label: 'Install now', action: 'run', busy: false })
  expect(reviewButton(setup('ready', 'existing')).label).toBe('Connect')
  expect(reviewButton(setup('blocked'))).toEqual({ label: 'Try again', action: 'plan', busy: false })
  expect(reviewButton(setup('failed'))).toEqual({ label: 'Try again', action: 'run', busy: false })
  expect(reviewButton(setup('running')).busy).toBe(true)
})

test('the summary says what will be installed where, and never that nothing changed after an install', () => {
  expect(reviewSummary(setup('ready'))).toContain('on me@server.example.org, over SSH, with Embeddings and GrowthBook')
  const ready = setup('ready')
  expect(reviewSummary({ ...ready, answers: { ...ready.answers, without: ['growthbook'] } })).toContain(', with Embeddings, without GrowthBook.')
  expect(reviewSummary({ ...setup('ready', 'local'), os: 'macos' })).toContain('on this Mac. Its')
  expect(reviewSummary(setup('ready'))).toContain('Nothing has changed yet')
  expect(reviewSummary(setup('ready', 'ssh', true))).not.toContain('Nothing has changed yet')
  expect(reviewSummary(setup('ready', 'existing'))).toContain('Nothing is installed on the server')
})

test('grading says why it cannot be on without the part it needs', () => {
  const { answers, ...rest } = setup('ready')
  expect(gradingBlocked(rest, answers)).toBeUndefined()
  expect(gradingBlocked(rest, { ...answers, without: ['embeddings'] })).toContain('left out')
  expect(gradingBlocked(rest, { ...answers, server: 'local' })).toContain('cannot have')
})
