import { expect, test } from 'bun:test'

// Temporary negative control. Hosted CI must reject this selection even with a passing baseline.
test('hosted negative control for the selected test job', () => {
  expect(process.env.GITHUB_ACTIONS).not.toBe('true')
})
