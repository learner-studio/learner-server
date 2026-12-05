import type { PikkuWire } from '@pikku/core/types'

/**
 * The error a failed run unwinds for, as a workflow's first-step `compensate` sees it: the step's own error when it
 * failed, or else the run's. The newest-first unwind reaches the first step last and once, whichever step failed, so
 * its `compensate` is where a workflow records its failure.
 */
export async function unwindError({ workflow }: Pick<PikkuWire, 'workflow'>): Promise<string> {
  const forward = workflow?.compensatingFor
  const error = forward && !forward.ok ? forward.error : (await workflow?.getRun())?.error
  return error?.message ?? 'workflow failed'
}
