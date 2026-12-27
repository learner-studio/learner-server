/**
 * Learner's scenario steps: the assertions a single RPC result does not make by itself. Each runs in the scenario
 * CLI, over what earlier steps returned or over the API as its virtual user, never against the database.
 */
import { pikkuScenarioStep } from '#pikku/scenarios'

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)

/** A new id. A scenario body is compiled to a graph, which makes none itself. */
export const freshId = pikkuScenarioStep<{ of: string }, { id: string }>({
  name: 'freshId',
  description: 'makes a new unique id for the named thing',
  template: 'a new {of} id',
  default: async () => ({ id: crypto.randomUUID() }),
})

/** The id of a run or owner the runner (scripts/scenarios.ts) seeded for this case, from LEARNER_SCENARIO_RUNS. */
export const seededRun = pikkuScenarioStep<{ name: string }, { id: string }>({
  name: 'seededRun',
  description: 'reads the id of what the runner seeded under a name',
  template: 'the runner seeded {name}',
  default: async (_services, { name }) => {
    const id = (JSON.parse(process.env.LEARNER_SCENARIO_RUNS ?? '{}') as Record<string, string>)[name]
    if (!id) throw new Error(`no seeded ${name}: the scenario needs the runner's seeded run: run it with \`bun scripts/scenarios.ts\``)
    return { id }
  },
})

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

export const failedOnTheCall = pikkuScenarioStep<{ run: { status: string; error: string | null; callAttempts: number; cliCompletedAt: string | null; cleanedAt: string | null } }, { error: string }>({
  name: 'failedOnTheCall',
  description: 'a CLI vector run failed on its one model call, and its handler recorded that call\'s error and cleaned it',
  template: 'the handler recorded the model call\'s error once, after one call',
  default: async (_services, { run }) => {
    // ALL-230: call() first stores the CLI's thrown plain object as "[object Object]"; the handler's message replaces it.
    if (run.status !== 'failed' || run.callAttempts !== 1 || run.cliCompletedAt !== null || !run.cleanedAt || !run.error?.startsWith('Error: claude CLI exited with code 1')) throw new Error(`run ${JSON.stringify(run)}`)
    return { error: run.error }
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

export type Guidance = { decision: string; context: string; conceptIds: string[] }
export type Submitted = { replayed: boolean; guidance: Guidance }
export type Turn = { sessionId: string; turnId: string; catalogVersion: string; taughtConceptIds: string[]
  matches: { conceptId: string; quote: string; relationship: 'task_context'; outcome: 'not_assessed'; reason: string }[] }

/** Turns on catalog concepts until one is answered with a blind probe; that turn, and what the hook was told. */
export const getsABlindProbe = pikkuScenarioStep<{ tries: number }, { turn: Turn; submitted: Submitted }>({
  name: 'getsABlindProbe',
  description: 'works on catalog concepts, one coding turn each, until a turn is answered with a blind probe',
  template: 'works until a turn gets a blind probe (at most {tries} turns)',
  virtualUser: true,
  default: async (_services, { tries }, { virtualUser }) => {
    const { catalogVersion, catalog } = await virtualUser.invoke('getLearningFeedbackCatalog', {})
    for (const { id: conceptId } of catalog.slice(0, tries)) {
      const ids = { sessionId: `scenario-probe-${crypto.randomUUID()}`, turnId: crypto.randomUUID() }
      await virtualUser.invoke('beginLearningFeedbackTurn', { ...ids, message: `Please help me with ${conceptId} in this code.`, foundationFirst: true })
      const turn: Turn = { ...ids, catalogVersion, taughtConceptIds: [],
        matches: [{ conceptId, quote: conceptId, relationship: 'task_context', outcome: 'not_assessed', reason: 'The task is about it.' }] }
      const submitted = await virtualUser.invoke('submitLearningTurnFeedback', turn as never) as Submitted
      if (submitted.guidance.context.includes('Blind probe: {"conceptId":')) return { turn, submitted }
    }
    throw new Error(`no turn of the first ${tries} catalog concepts got a blind probe`)
  },
})

export const answersTheStoredDecision = pikkuScenarioStep<{ first: Submitted; replays: Submitted[] }, { decision: string }>({
  name: 'answersTheStoredDecision',
  description: 'every resubmission of a turn is a replay answering the decision stored for it',
  template: 'each retry answers the stored decision',
  default: async (_services, { first, replays }) => {
    const decided = ({ decision, context, conceptIds }: Guidance) => ({ decision, context, conceptIds })
    for (const replay of replays) {
      if (!replay.replayed || !same(decided(replay.guidance), decided(first.guidance))) throw new Error(`replayed ${replay.replayed}: ${replay.guidance.decision} ${replay.guidance.conceptIds} differs from ${first.guidance.decision} ${first.guidance.conceptIds}, or its context does`)
    }
    return { decision: first.guidance.decision }
  },
})

/**
 * The hook's submit on a new turn of `turn`'s concept, sent again while its reply is lost (the API died). Its session id
 * starts `scenario-lost-reply-`, which is how scripts/scenarios.ts finds its decision write. With `probesOffAfterLoss`,
 * probing and injection go off before the first resend: a resend that still carries the probe answers the stored decision.
 */
export const retriesALostReply = pikkuScenarioStep<{ turn: Turn; probesOffAfterLoss: boolean }, { turn: Turn; submitted: Submitted; attempts: number }>({
  name: 'retriesALostReply',
  description: 'begins a turn on the concept and submits it as the hook does, sending it again while the reply is lost, until it is answered with a blind probe',
  template: 'submits a turn on that concept until a reply comes, and it carries a blind probe',
  virtualUser: true,
  default: async (_services, { turn: probed, probesOffAfterLoss }, { virtualUser }) => {
    const turn = { ...probed, sessionId: `scenario-lost-reply-${crypto.randomUUID()}`, turnId: crypto.randomUUID() }
    await virtualUser.invoke('beginLearningFeedbackTurn', { sessionId: turn.sessionId, turnId: turn.turnId, message: `Please help me with ${turn.matches[0]!.conceptId} in this code.`, foundationFirst: true })
    const deadline = Date.now() + 300_000
    let probesOff = !probesOffAfterLoss
    for (let attempts = 1; ; attempts++) {
      try {
        if (attempts > 1 && !probesOff) probesOff = Boolean(await virtualUser.invoke('saveLearningPolicyFunction', { blindProbes: false, injectionRate: 0 }))
        const submitted = await virtualUser.invoke('submitLearningTurnFeedback', turn as never) as Submitted
        if (!submitted.guidance.context.includes('Blind probe: {"conceptId":')) throw new Error(`no blind probe: ${submitted.guidance.decision} ${submitted.guidance.conceptIds}`)
        return { turn, submitted, attempts }
      } catch (error) {
        // Only a lost reply is retried: a connection error or a 5xx while the API is down. A 4xx or a reply without the probe fails now.
        if (Date.now() > deadline || /blind probe|returned 4\d\d:/.test((error as Error).message)) throw error
        await new Promise((r) => setTimeout(r, 1000))
      }
    }
  },
})

export type RunState = { status: string; output: unknown; steps: { stepName: string; status: string; error: unknown }[] }

/** A run ended with `status`, its output holding `output`'s fields, and (failed) its failed step's error naming each of `reasons`. */
export const endedAs = pikkuScenarioStep<{ run: RunState; status: string; output?: Record<string, unknown>; reasons?: string[] }, { status: string }>({
  name: 'endedAs',
  description: 'a run ended with the given status, output fields and failure reasons',
  template: 'the run ended {status}',
  default: async (_services, { run, status, output = {}, reasons = [] }) => {
    const got = (run.output ?? {}) as Record<string, unknown>
    const error = JSON.stringify(run.steps.find((s) => s.status === 'failed')?.error ?? null)
    if (run.status !== status || Object.entries(output).some(([k, v]) => !same(got[k], v)) || reasons.some((r) => !error.includes(r))) throw new Error(`run ${JSON.stringify(run)}`)
    return { status: run.status }
  },
})

const TOPIC = 'Scenario tide tables'
type Topics = { candidates: { label: string; mentions: number }[] }

/** A turn that matches no concept and names the one topic the scenarios use; what its candidate must then count. */
export const namesAnUncataloguedTopic = pikkuScenarioStep<{}, { label: string; mentions: number }>({
  name: 'namesAnUncataloguedTopic',
  description: 'submits a turn about a topic outside the catalog, naming it as uncatalogued',
  template: 'a turn names a topic outside the catalog',
  virtualUser: true,
  default: async (_services, _data, { virtualUser }) => {
    const before = (await virtualUser.invoke('listLearningTopicCandidates', {}) as Topics).candidates.find((c) => c.label === TOPIC)?.mentions ?? 0
    const { catalogVersion } = await virtualUser.invoke('getLearningFeedbackCatalog', {})
    const ids = { sessionId: `scenario-topic-${crypto.randomUUID()}`, turnId: crypto.randomUUID() }
    await virtualUser.invoke('beginLearningFeedbackTurn', { ...ids, message: 'Please help me read tide tables for this passage.', foundationFirst: true })
    await virtualUser.invoke('submitLearningTurnFeedback', { ...ids, catalogVersion, matches: [], taughtConceptIds: [], uncatalogued: [{ label: TOPIC, quote: 'tide tables' }] } as never)
    return { label: TOPIC, mentions: before + 1 }
  },
})

/** The learner's candidates are that one topic, once, counting every turn that named it. */
export const seesTheTopicAsOneCandidate = pikkuScenarioStep<{ topic: { label: string; mentions: number } }, { mentions: number }>({
  name: 'seesTheTopicAsOneCandidate',
  description: 'the topic becomes exactly one curriculum candidate counting each turn that named it',
  template: 'the topic is one candidate',
  virtualUser: true,
  default: async (_services, { topic }, { virtualUser }) => {
    const seen = (await virtualUser.invoke('listLearningTopicCandidates', {}) as Topics).candidates
    if (same(seen.map((c) => [c.label, c.mentions]), [[topic.label, topic.mentions]])) return { mentions: topic.mentions }
    throw new Error(`candidates ${JSON.stringify(seen)}, expected ${JSON.stringify(topic)}`)
  },
})

/** One live turn of the virtual user's own, as their coding agent's hook begins it. */
export const hasALiveTurn = pikkuScenarioStep<{ message: string }, { sessionId: string; turnId: string }>({
  name: 'hasALiveTurn',
  description: 'begins one live feedback turn as the hook does',
  template: 'has one live turn',
  virtualUser: true,
  default: async (_services, { message }, { virtualUser }) => {
    const ids = { sessionId: `scenario-purge-${crypto.randomUUID()}`, turnId: crypto.randomUUID() }
    await virtualUser.invoke('beginLearningFeedbackTurn', { ...ids, message, foundationFirst: true })
    return ids
  },
})

/** A user-data purge completed and its record counts each removed row once: a step run again after a kill adds nothing. */
export const purgedOnce = pikkuScenarioStep<{ purge: { status: string; counts: Record<string, number> }; liveTurns: number }, { status: string }>({
  name: 'purgedOnce',
  description: 'a user-data purge completed, recording the given number of live turns removed',
  template: 'the purge completed, having removed {liveTurns} live turn(s) once',
  default: async (_services, { purge, liveTurns }) => {
    if (purge.status !== 'completed' || purge.counts.liveTurns !== liveTurns || !('runs' in purge.counts)) throw new Error(`purge ${JSON.stringify(purge)}`)
    return { status: purge.status }
  },
})
