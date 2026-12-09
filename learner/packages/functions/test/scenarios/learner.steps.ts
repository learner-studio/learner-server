/**
 * Learner's scenario steps: the assertions a single RPC result does not make by itself. Each runs in the scenario
 * CLI, over what earlier steps returned or over the API as its virtual user, never against the database.
 */
import { z } from 'zod'
import { pikkuScenarioStep } from '#pikku/scenarios'

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)

export const completedOnOneWorker = pikkuScenarioStep<{ run: { status: string; output?: unknown } }, { pid: number }>({
  name: 'completedOnOneWorker',
  description: 'a worker probe completed, both identity steps on the same learning worker',
  template: 'the probe completed on one worker',
  default: async (_services, { run }) => {
    const output = run.output as { before?: { pid: number; role: string }; after?: { pid: number } } | undefined
    if (run.status !== 'completed' || !output?.before || !output.after) throw new Error(`probe ${JSON.stringify(run)}`)
    if (output.before.role !== 'learning-worker' || output.before.pid !== output.after.pid) throw new Error(`probe ran on ${JSON.stringify(output)}`)
    return { pid: output.before.pid }
  },
})

export const answersTheSameRun = pikkuScenarioStep<{ first: { workflowRunId: string; existing: boolean }; again: { workflowRunId: string; existing: boolean } }, { workflowRunId: string }>({
  name: 'answersTheSameRun',
  description: 'a repeated request answers the run the first one started',
  template: 'the repeat answers the first run',
  default: async (_services, { first, again }) => {
    if (first.existing || !same(again, { workflowRunId: first.workflowRunId, existing: true })) throw new Error(`first ${JSON.stringify(first)}, repeat ${JSON.stringify(again)}`)
    return { workflowRunId: first.workflowRunId }
  },
})

export const showsNoProblems = pikkuScenarioStep<{ run: { status: string; problems: string[] | null } }, { status: string }>({
  name: 'showsNoProblems',
  description: 'a finished run completed and reports nothing it failed to show',
  template: 'the run completed with no problems',
  default: async (_services, { run }) => {
    if (run.status !== 'completed' || run.problems?.length !== 0) throw new Error(`run ${JSON.stringify(run)}`)
    return { status: run.status }
  },
})

export const failedOnTheCall = pikkuScenarioStep<{ run: { status: string; error: string | null; callAttempts: number; cliCompletedAt: string | null; cleanedAt: string | null; cleanupCounts: Record<string, unknown> } }, { handlerRuns: number }>({
  name: 'failedOnTheCall',
  description: 'a CLI vector run failed on its one model call, and its handler recorded that call\'s error and cleaned it',
  template: 'the handler recorded the model call\'s error once, after one call',
  default: async (_services, { run }) => {
    if (run.status !== 'failed' || run.callAttempts !== 1 || run.cliCompletedAt !== null || !run.cleanedAt || run.error !== 'Error: the stub model call failed') throw new Error(`run ${JSON.stringify(run)}`)
    return { handlerRuns: Number(run.cleanupCounts.handlerRuns) }
  },
})

export const compensatedOnce = pikkuScenarioStep<{ run: { status: string; steps: { stepName: string; status: string }[] } }, { status: string }>({
  name: 'compensatedOnce',
  description: 'a failed run ended compensated, its one failure handler step succeeded',
  template: 'it was compensated by its one handler step',
  default: async (_services, { run }) => {
    const handlers = run.steps.filter((s) => s.stepName.endsWith(':compensate'))
    if (run.status !== 'compensated' || handlers.length !== 1 || handlers[0]!.status !== 'succeeded') throw new Error(`run ${JSON.stringify(run)}`)
    return { status: run.status }
  },
})

export const Guidance = z.object({ decision: z.string(), context: z.string(), conceptIds: z.array(z.string()) })
export const Submitted = z.object({ replayed: z.boolean(), guidance: Guidance })
export const TurnMatch = z.object({ conceptId: z.string(), quote: z.string(), relationship: z.literal('task_context'), outcome: z.literal('not_assessed'), reason: z.string() })
export const Turn = z.object({ sessionId: z.string(), turnId: z.string(), catalogVersion: z.string(), taughtConceptIds: z.array(z.string()), matches: z.array(TurnMatch) })

export const GetsABlindProbeInput = z.object({ tries: z.number().int() })
export const GetsABlindProbeOutput = z.object({ turn: Turn, submitted: Submitted })
/** Turns on catalog concepts until one is answered with a blind probe; that turn, and what the hook was told. */
export const getsABlindProbe = pikkuScenarioStep({
  name: 'getsABlindProbe',
  input: GetsABlindProbeInput,
  output: GetsABlindProbeOutput,
  description: 'works on catalog concepts, one coding turn each, until a turn is answered with a blind probe',
  template: 'works until a turn gets a blind probe (at most {tries} turns)',
  virtualUser: true,
  default: async (_services, { tries }, { virtualUser }) => {
    const { catalogVersion, catalog } = await virtualUser.invoke('getLearningFeedbackCatalog', {})
    for (const { id: conceptId } of catalog.slice(0, tries)) {
      const ids = { sessionId: `scenario-probe-${crypto.randomUUID()}`, turnId: crypto.randomUUID() }
      await virtualUser.invoke('beginLearningFeedbackTurn', { ...ids, message: `Please help me with ${conceptId} in this code.`, foundationFirst: true })
      const turn: z.infer<typeof Turn> = { ...ids, catalogVersion, taughtConceptIds: [],
        matches: [{ conceptId, quote: conceptId, relationship: 'task_context', outcome: 'not_assessed', reason: 'The task is about it.' }] }
      const submitted = await virtualUser.invoke('submitLearningTurnFeedback', turn as never) as z.infer<typeof Submitted>
      if (submitted.guidance.context.includes('Blind probe: {"conceptId":')) return { turn, submitted }
    }
    throw new Error(`no turn of the first ${tries} catalog concepts got a blind probe`)
  },
})

export const AnswersTheStoredDecisionInput = z.object({ first: Submitted, replays: z.array(Submitted) })
export const AnswersTheStoredDecisionOutput = z.object({ decision: z.string() })
export const answersTheStoredDecision = pikkuScenarioStep({
  name: 'answersTheStoredDecision',
  input: AnswersTheStoredDecisionInput,
  output: AnswersTheStoredDecisionOutput,
  description: 'every resubmission of a turn is a replay answering the decision stored for it',
  template: 'each retry answers the stored decision',
  default: async (_services, { first, replays }) => {
    const decided = ({ decision, context, conceptIds }: z.infer<typeof Guidance>) => ({ decision, context, conceptIds })
    for (const replay of replays) {
      if (!replay.replayed || !same(decided(replay.guidance), decided(first.guidance))) throw new Error(`replayed ${replay.replayed}: ${replay.guidance.decision} ${replay.guidance.conceptIds} differs from ${first.guidance.decision} ${first.guidance.conceptIds}, or its context does`)
    }
    return { decision: first.guidance.decision }
  },
})

export const RetriesALostReplyInput = z.object({ turn: Turn })
export const RetriesALostReplyOutput = z.object({ turn: Turn, submitted: Submitted, attempts: z.number().int() })
/** The hook's submit on a new turn of `turn`'s concept: a submit whose reply is lost (the API died) is sent again. */
export const retriesALostReply = pikkuScenarioStep({
  name: 'retriesALostReply',
  input: RetriesALostReplyInput,
  output: RetriesALostReplyOutput,
  description: 'begins a turn on the concept and submits it as the hook does, sending it again while the reply is lost, until it is answered with a blind probe',
  template: 'submits a turn on that concept until a reply comes, and it carries a blind probe',
  virtualUser: true,
  default: async (_services, { turn: probed }, { virtualUser }) => {
    const turn = { ...probed, sessionId: `scenario-probe-${crypto.randomUUID()}`, turnId: crypto.randomUUID() }
    await virtualUser.invoke('beginLearningFeedbackTurn', { sessionId: turn.sessionId, turnId: turn.turnId, message: `Please help me with ${turn.matches[0]!.conceptId} in this code.`, foundationFirst: true })
    const deadline = Date.now() + 300_000
    for (let attempts = 1; ; attempts++) {
      try {
        const submitted = await virtualUser.invoke('submitLearningTurnFeedback', turn as never) as z.infer<typeof Submitted>
        if (!submitted.guidance.context.includes('Blind probe: {"conceptId":')) throw new Error(`no blind probe: ${submitted.guidance.decision} ${submitted.guidance.conceptIds}`)
        return { turn, submitted, attempts }
      } catch (error) {
        if (Date.now() > deadline || /blind probe/.test((error as Error).message)) throw error
        await new Promise((r) => setTimeout(r, 1000))
      }
    }
  },
})
