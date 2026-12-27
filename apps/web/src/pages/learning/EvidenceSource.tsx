import { useQuery } from '@tanstack/react-query'
import { useState } from 'react'
import { Button } from '../../components/ui/button'
import { Spinner } from '../../components/ui/progress'
import { call, useRpcMutation } from '../../lib/api'
import { aroundQuote, citedChunk, sourceThread } from './evidence-source-model'
import { dateTime } from './learning-model'

/** Above the server's own 30 s recall timeout, so the server's answer arrives first; the widest search it allows. */
const SEARCH_TIMEOUT_MS = 35_000
const SEARCH_LIMIT = 50

/**
 * Opens the message a reading cites, with two neighbours either side. The citation names a message and the index
 * is read by chunk, so the quote is searched for and the cited message's chunk hydrated. Fails open: a search that
 * is down, slow or misses the message leaves the reading and its quote as they were, with one quiet line.
 */
export function EvidenceSource({ runId, sourceId, quote }: { readonly runId: string | null | undefined; readonly sourceId: string; readonly quote: string }) {
  const [open, setOpen] = useState(false)
  const opened = useRpcMutation('recordNotificationFeedback')
  const source = useQuery({
    queryKey: ['evidence-source', sourceId, quote], enabled: open, retry: false, staleTime: Infinity,
    queryFn: async () => {
      const { hits } = await call('searchLearningIndex', { query: quote.slice(0, 4000), limit: SEARCH_LIMIT }, { timeoutMs: SEARCH_TIMEOUT_MS })
      const chunkId = citedChunk(hits, sourceId, quote)
      return chunkId ? call('hydrateLearningIndexSource', { chunkId }) : null
    },
  })
  const toggle = () => {
    // Measured as `opened` feedback on the reading's run; idempotent on the server, and never in the learner's way.
    if (!open && runId) opened.mutate({ runId, action: 'opened' })
    setOpen(!open)
  }
  return (
    <div className="mt-1.5 flex flex-col gap-1.5" data-testid="evidence-source" data-state={!open ? 'closed' : source.isLoading ? 'loading' : source.data ? 'open' : 'unavailable'}>
      <Button variant="ghost" size="sm" className="self-start px-0" aria-expanded={open} onClick={toggle}>
        {open && source.isLoading && <Spinner className="size-3" />}{open ? 'Hide source message' : 'Open source message'}
      </Button>
      {open && !source.isLoading && !source.data && (
        <p className="m-0 text-xs text-ink-soft">
          {source.error ? 'The message search is not answering, so the source could not be opened.' : 'The search did not return this message, so the source could not be opened.'} The reading and its quote are unchanged.
        </p>
      )}
      {open && source.data && (
        <ol className="m-0 flex list-none flex-col gap-1.5 p-0">
          {sourceThread(source.data).map((message) => {
            const [before, quoted, after] = message.cited ? aroundQuote(message.text, quote) : [message.text, '', '']
            return (
              <li key={message.messageId} data-cited={message.cited} className={`rounded-lg border p-2 text-xs ${message.cited ? 'border-accent bg-glass-strong' : 'border-glass-border text-ink-soft'}`}>
                <span className="block text-[11px] font-bold tracking-wide uppercase">{message.role === 'user' ? 'Learner' : 'Assistant'} · {dateTime(message.observedAt)}{message.cited ? ' · cited' : ''}</span>
                <p className="m-0 max-h-40 overflow-auto whitespace-pre-wrap break-words">{before}{quoted && <mark className="rounded-sm bg-accent/25 text-ink">{quoted}</mark>}{after}</p>
              </li>
            )
          })}
        </ol>
      )}
    </div>
  )
}
