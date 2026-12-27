import type { RpcOutput } from '@learner/contract'

export type IndexHit = RpcOutput<'searchLearningIndex'>['hits'][number]
export type IndexSource = RpcOutput<'hydrateLearningIndexSource'>
export type ThreadMessage = IndexSource['neighbors'][number] & { cited: boolean }

const flat = (text: string) => text.replace(/\s+/g, ' ').trim()

/**
 * A citation names its message (`sourceId`) and the search answers in chunks: of the cited message's chunks,
 * the one holding the quote, else its best-ranked one. Null when the search did not return the message.
 */
export function citedChunk(hits: readonly IndexHit[], sourceId: string, quote: string): string | null {
  const mine = hits.filter((hit) => hit.messageId === sourceId)
  return (mine.find((hit) => flat(hit.snippet).includes(flat(quote))) ?? mine[0])?.chunkId ?? null
}

/** The cited message in its place among its neighbours, oldest first (the server's own order: time, then message id). */
export function sourceThread(source: IndexSource): ThreadMessage[] {
  return [...source.neighbors.map((message) => ({ ...message, cited: false })), { ...source, cited: true }]
    .sort((a, b) => a.observedAt.localeCompare(b.observedAt) || a.messageId.localeCompare(b.messageId))
}

/** The message split around the quote, so the page can mark it; the whole text when the quote is not in it verbatim. */
export function aroundQuote(text: string, quote: string): [before: string, quoted: string, after: string] {
  const at = quote ? text.indexOf(quote) : -1
  return at < 0 ? [text, '', ''] : [text.slice(0, at), quote, text.slice(at + quote.length)]
}
