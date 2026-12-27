import { describe, expect, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { canonicalSemanticMessage, semanticHash, tokenizeSemanticText } from './learning-semantic-index.js'
import { fixtureVocabulary } from './embedding.fixture.js'
import type { ExposureObservation } from './learning-exposure-schemas.js'

const observation = (text: string): ExposureObservation => ({
  schemaVersion: 1, observationId: randomUUID(), hook: 'test.canonical-index', observedAt: '2026-09-06T10:00:00.000Z',
  logicalMessageKey: `test:${randomUUID()}`, direction: 'user_to_model', stage: 'received', authorship: 'human', visibility: 'intended',
  correlation: { codexThreadId: 'canonical-real-conversation' }, parts: [{ ordinal: 0, type: 'text', text, captureStatus: 'embedded' }], gaps: [],
})

describe('canonical semantic index source identity', () => {
  test('preserves long text beyond the canonical query preview ceiling and role provenance', () => {
    const text = 'Original user context. '.repeat(600) + 'Unique final learning claim.'
    const input = observation(text)
    const message = canonicalSemanticMessage(input, randomUUID())
    expect(message.text).toBe(text)
    expect(message.text.length).toBeGreaterThan(8192)
    expect(message.role).toBe('user')
    expect(message.conversationId).toBe('canonical-real-conversation')
    expect(message.sourceSha256).toBe(semanticHash(text))
    expect(canonicalSemanticMessage(input, message.rawVersionId).messageId).toBe(message.messageId)
    expect(canonicalSemanticMessage({ ...input, parts: [{ ...input.parts[0]!, text: `${text} revised` }] }, message.rawVersionId).messageId).not.toBe(message.messageId)
    expect(canonicalSemanticMessage({ ...input, direction: 'model_to_user', authorship: 'agent' }, message.rawVersionId).role).toBe('assistant')
  })
  test('keeps part offsets and flags omitted payloads instead of silently indexing previews', () => {
    const input = observation('🙂 first')
    input.parts.push({ ordinal: 3, type: 'text', text: 'second\n', captureStatus: 'embedded' })
    const message = canonicalSemanticMessage(input, randomUUID())
    expect(message.parts.map(part => message.text.slice(part.startOffset, part.endOffset))).toEqual(['🙂 first', 'second\n'])
    expect(canonicalSemanticMessage({ ...input, parts: [{ ordinal: 0, type: 'text', textOmitted: true, textLength: 10000, captureStatus: 'embedded' }] }, randomUUID()).unsupported).toBe(true)
  })
})

test('chunks a long Unicode message into slices of at most 480 tokens that cover it exactly', () => {
  fixtureVocabulary(['naive', 'code', 'with', 'key', '{', '"', ':', '}', '_', '中', '文', 'final', 'source', 'tail', '.'])
  const text = '🙂 naïve 中文 code_with_underscores {"key":123} '.repeat(400) + '\n\t  Final source tail.  '
  const result = tokenizeSemanticText(text)
  expect(result.tokenizerSha256).toMatch(/^[a-f0-9]{64}$/)
  expect(result.chunks.length).toBeGreaterThan(10)
  // Cut back to a token start, so a full chunk holds 479: the 477 tokens before the boundary and the two special ones.
  expect(result.chunks.slice(0, -1).every(chunk => chunk.tokenCount === 479)).toBe(true)
  expect(result.chunks.map(chunk => text.slice(chunk.startOffset, chunk.endOffset)).join('')).toBe(text)
  expect(result.chunks.every(chunk => !/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/.test(text.slice(chunk.startOffset, chunk.endOffset)))).toBe(true)
  // Under the token ceiling the character ceiling cuts: 2500 code points, an astral one counting once.
  expect(tokenizeSemanticText('😀'.repeat(2600)).chunks.map(chunk => chunk.endOffset - chunk.startOffset)).toEqual([5000, 200])
})
