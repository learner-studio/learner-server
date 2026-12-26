import type { SourceFetch } from './curriculum-sources.js'

/** How a curriculum run reads a published page: through the injected markdown renderer. */
export function createCurriculumPageReader(render: (url: string) => Promise<string>): SourceFetch {
  return async (url: string) => {
    try {
      const body = await render(url)
      // A provider that answers with nothing is not a success. The outline step
      // cannot ground a curriculum in zero characters, and reporting ok here
      // would let it invent a course from a blank page.
      return { ok: body.trim().length > 0, status: body.trim().length > 0 ? 200 : 204, body }
    } catch {
      return { ok: false, status: 0, body: '' }
    }
  }
}

/**
 * The minimum a JSON reader needs from `fetch`. Declared rather than borrowed
 * from `typeof fetch` so a test can hand it a two-line stub instead of a full
 * Fetch API implementation.
 */
export type JsonGet = (url: string, init: { headers: Record<string, string> }) => Promise<{
  readonly ok: boolean
  readonly status: number
  text: () => Promise<string>
}>

/** A plain JSON GET, for provider APIs. Never routed through a renderer. */
export function createCurriculumJsonReader(fetchImpl: JsonGet = fetch): SourceFetch {
  return async (url: string) => {
    try {
      const response = await fetchImpl(url, { headers: { accept: 'application/json' } })
      return { ok: response.ok, status: response.status, body: await response.text() }
    } catch {
      return { ok: false, status: 0, body: '' }
    }
  }
}
