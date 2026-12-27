import { expect, test } from 'bun:test'
import { macToolSteps } from './mac-tools.js'

test('the plan lists the export import and the hourly fetch as separate parts', () => {
  const ids = (features: string[]) => macToolSteps(features).map((step) => step.id)
  expect(ids([])).toEqual([])
  expect(ids(['imports'])).toEqual(['node', 'ai-vault'])
  expect(ids(['imports', 'chats'])).toEqual(['node', 'ai-vault', 'chat-browser'])
  expect(ids(['chats'])).toEqual(['node', 'ai-vault', 'chat-browser'])
  const [, importer, browser] = macToolSteps(['chats'])
  expect(importer!.detail).toContain('No browser and no sign-in')
  expect(browser!.detail).toContain('~/.ai-vault')
  expect(browser!.detail).toContain('against the consumer terms of both ChatGPT and Claude')
})
