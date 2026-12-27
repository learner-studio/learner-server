import { createHash } from 'node:crypto'
import { z } from 'zod'
import { LearningIndexStatus } from '@learner/contract/learning/learning-index-status.js'
import type { ExposureObservation } from './learning-exposure-schemas.js'
import { embeddingTokenizerSha256, tokenize } from './embedding.js'

export const LEARNING_SEMANTIC_BANK = 'learning-live-archive-v1'
export const semanticHash = (text: string) => createHash('sha256').update(text).digest('hex')
/**
 * The text Hindsight keeps for a retained document. Since 0.9.2 it strips control characters and
 * lone surrogates at ingress (vendor/hindsight/hindsight_api/engine/llm_wrapper.py `_UNSAFE_TEXT_RE`,
 * applied in memory_engine.py retain), so a chunk holding one (a form feed in a pasted PDF) could
 * never verify byte-for-byte and its operation blocked the whole index lane. Python matches that
 * class on code points, hence the `u` flag: a valid surrogate pair (an emoji) is kept, only a
 * lone half is dropped. Tab, newline and carriage return survive.
 */
export const hindsightStoredForm = (text: string) => text.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]|\p{Cs}/gu, '')
const HindsightIndexOperationStatus = z.object({ status: z.enum(['pending', 'processing', 'completed', 'failed', 'cancelled', 'not_found']) })
export async function readHindsightIndexOperationStatus(response: Response) {
  if (response.status === 404) return 'not_found' as const
  if (!response.ok) throw new Error(`Hindsight operation lookup HTTP ${response.status}`)
  return HindsightIndexOperationStatus.parse(await response.json()).status
}
export const semanticOperationId = (chunkId: string) => {
  const hash = semanticHash(`learning-semantic-index-v1:${chunkId}`)
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-4${hash.slice(13, 16)}-a${hash.slice(17, 20)}-${hash.slice(20, 32)}`
}

/**
 * Claude-format keys are `claude:<sessionId>:<role>:<native>` and carry no
 * conversation field, so the session in the key is the conversation. Without
 * it every Claude message was its own conversation and no reply could pair.
 */
export function nativeConversationOf(logicalMessageKey: string): string | undefined {
  const [provider, thread] = logicalMessageKey.split(':')
  return provider === 'claude' && thread ? `claude:${thread}` : undefined
}

export function canonicalSemanticMessage(observation: ExposureObservation, rawVersionId: string) {
  const parts: Array<{ ordinal: number; startOffset: number; endOffset: number }> = []
  let text = ''
  for (const part of observation.parts.filter(part => part.type === 'text')) {
    if (parts.length) text += '\n'
    const startOffset = text.length
    text += part.text ?? ''
    parts.push({ ordinal: part.ordinal, startOffset, endOffset: text.length })
  }
  const correlation = observation.correlation
  const conversation = ['conversationId', 'codexThreadId', 'sessionId', 'sessionKey', 'threadId', 'nativeConversationId']
    .map(key => correlation[key]).find(value => typeof value === 'string' && value.length)
  const logicalMessageKey = observation.logicalMessageKey ?? observation.observationId
  return { messageId: semanticHash(`${logicalMessageKey}:${observation.direction}:${semanticHash(JSON.stringify(observation))}`),
    observationId: observation.observationId, logicalMessageKey, rawVersionId,
    conversationId: typeof conversation === 'string' ? conversation : nativeConversationOf(logicalMessageKey) ?? `unlinked:${logicalMessageKey}`,
    role: observation.direction === 'user_to_model' ? 'user' as const : 'assistant' as const,
    observedAt: observation.observedAt, text, sourceSha256: semanticHash(text), parts,
    mediaCount: observation.parts.filter(part => part.type === 'media').length,
    unsupported: observation.parts.some(part => part.textOmitted || (part.type === 'text' && part.text === undefined)),
  }
}

export const SemanticTokenization = z.object({ tokenizerSha256: z.string(), chunks: z.array(z.object({
  startOffset: z.number().int().nonnegative(), endOffset: z.number().int().positive(), tokenCount: z.number().int().max(480),
})) })
/** A chunk's ceiling in tokens, [CLS] and [SEP] included. */
const SEMANTIC_CHUNK_TOKENS = 480
/** A chunk's ceiling in characters (code points), whatever its token count. */
const SEMANTIC_CHUNK_CHARS = 2500
/**
 * Cuts each text into consecutive chunks that cover it exactly: at most SEMANTIC_CHUNK_CHARS characters, then cut
 * back to the start of a token until the slice, tokenized on its own, is within SEMANTIC_CHUNK_TOKENS (a slice is
 * re-tokenized because a cut can change the word pieces around it). Offsets are UTF-16 code units into the text.
 */
export function tokenizeSemanticTexts(texts: string[]): z.infer<typeof SemanticTokenization>[] {
  const tokenizerSha256 = embeddingTokenizerSha256()
  return texts.map((text) => {
    const chunks: z.infer<typeof SemanticTokenization>['chunks'] = []
    for (let start = 0; start < text.length;) {
      let end = start
      for (let chars = 0; end < text.length && chars < SEMANTIC_CHUNK_CHARS; chars++) end += text.codePointAt(end)! > 0xffff ? 2 : 1
      let { offsets } = tokenize(text.slice(start, end))
      while (offsets.length + 2 > SEMANTIC_CHUNK_TOKENS) {
        // The start of the last token that still leaves the chunk under the ceiling.
        const boundary = offsets.slice(0, SEMANTIC_CHUNK_TOKENS - 2).findLast(offset => offset > 0)
        if (boundary === undefined) throw new Error('No safe tokenizer boundary')
        end = start + boundary
        offsets = tokenize(text.slice(start, end)).offsets
      }
      chunks.push({ startOffset: start, endOffset: end, tokenCount: offsets.length + 2 })
      start = end
    }
    return { tokenizerSha256, chunks }
  })
}
export const tokenizeSemanticText = (text: string) => tokenizeSemanticTexts([text])[0]!

export const LearningSemanticSource = z.object({
  messageId: z.string(), observationId: z.string(), logicalMessageKey: z.string(), rawVersionId: z.string(),
  conversationId: z.string(), role: z.enum(['user', 'assistant']), observedAt: z.string(), text: z.string(),
})
export const LearningSemanticHit = LearningSemanticSource.omit({ text: true }).extend({
  chunkId: z.string(), snippet: z.string(), score: z.number().nullable(), startOffset: z.number(), endOffset: z.number(),
})
export const LearningSemanticHydration = LearningSemanticSource.extend({
  chunkId: z.string(), chunkText: z.string(), startOffset: z.number(), endOffset: z.number(), neighbors: z.array(LearningSemanticSource),
})
export { LearningIndexStatus }
export const LearningIndexRunInput = z.object({ runId: z.string().uuid() })
export const LearningIndexBatch = z.object({ runId: z.string().uuid(), pending: z.number(), errors: z.number(), processed: z.number() })
export const LearningIndexOperationInput = z.object({ runId: z.string().uuid(), operationId: z.string().uuid().nullable() })
export const LearningIndexOperationOutput = LearningIndexBatch.extend({ operationPending: z.boolean() })
export const LearningIndexPlan = z.object({ runId: z.string().uuid(), firstOperationId: z.string().uuid().nullable(), operationIds: z.array(z.string().uuid()), pollPasses: z.array(z.number()) })
export const LearningIndexFreezeInput = z.object({ runId: z.string().uuid(), maxMessages: z.number().int().min(1).max(100).optional() })

/** Recorded (status stays `indexed`) on a chunk WITH text the bank holds no vector for: never emptied, its arrival is held and alarms. */
export const VECTORLESS_WITH_CONTENT_REASON = 'Has text but the bank holds no vector for it; not graded until an operator accepts it (acceptLearningVectorlessChunks)'
/** Recorded when an operator accepts a flagged chunk as ungradable: it becomes `empty`, and the arrivals held on it route without it. */
export const VECTORLESS_ACCEPTED_REASON = 'Has text but the bank holds no vector for it; accepted as ungradable by an operator'
