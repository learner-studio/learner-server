import { UnprocessableContentError } from '@pikku/core/errors'
import type { z } from 'zod'

/**
 * A request's own input, parsed by its Zod schema where Pikku's JSON-Schema validation cannot carry the rule
 * (refine, transform, trim, nested default; CLEANUP #17). A failure is the caller's, so it answers 422 like Pikku's
 * own validation. Data the server stored or a step passed on is parsed with `Schema.parse`: its failure stays a 500.
 */
export function parseInput<S extends z.ZodType>(schema: S, raw: unknown): z.output<S> {
  const parsed = schema.safeParse(raw)
  if (parsed.success) return parsed.data
  throw new UnprocessableContentError(parsed.error.issues.map((i) => `${i.path.join('.') || 'input'}: ${i.message}`).join('; '))
}
