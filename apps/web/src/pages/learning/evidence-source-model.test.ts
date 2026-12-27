import { expect, test } from 'bun:test'
import { aroundQuote, citedChunk, sourceThread, type IndexHit, type IndexSource } from './evidence-source-model'

const hit = (chunkId: string, messageId: string, snippet: string): IndexHit => ({ chunkId, messageId, conversationId: 'c', snippet, score: null })
const message = (messageId: string, observedAt: string) => ({ messageId, conversationId: 'c', role: 'user' as const, observedAt, text: messageId })

test('the cited chunk is the cited message\'s chunk that holds the quote, and nothing when the search missed the message', () => {
  const hits = [hit('other', 'm0', 'a quote here'), hit('first', 'm1', 'unrelated'), hit('second', 'm1', 'has  a quote\nhere in it')]
  expect(citedChunk(hits, 'm1', 'a quote here')).toBe('second')
  expect(citedChunk(hits, 'm1', 'reworded')).toBe('first')
  expect(citedChunk(hits, 'm9', 'a quote here')).toBeNull()
})

test('the cited message sits between its neighbours, oldest first, with its quote marked', () => {
  const source: IndexSource = { ...message('m3', '2026-01-01T00:00:02.000Z'), chunkId: 'x', chunkText: 'm3',
    neighbors: [message('m1', '2026-01-01T00:00:00.000Z'), message('m2', '2026-01-01T00:00:02.000Z'), message('m4', '2026-01-01T00:00:03.000Z')] }
  expect(sourceThread(source).map((item) => [item.messageId, item.cited])).toEqual([['m1', false], ['m2', false], ['m3', true], ['m4', false]])
  expect(aroundQuote('before quoted after', 'quoted')).toEqual(['before ', 'quoted', ' after'])
  expect(aroundQuote('no match', 'quoted')).toEqual(['no match', '', ''])
})
