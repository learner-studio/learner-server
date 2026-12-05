import { pikkuSessionlessFunc } from '#pikku/function'
import { z } from 'zod'
import {
  SimLearnerConfig, prepareSimGrade, prepareSimLearner, recordSimGrade, simAgentTurn, simLearnerTurn, simNotebook, simProbe, simProbes, simSummary, type SimServices,
} from '@learner/core/lib/learning/learning-sim-experiment.js'
import { SIM_MAX_CONCURRENCY, pinSimRun, simBlockOpen, simJudgeItem, simJudgePlan, simRunReport, takeSimLook } from '@learner/core/lib/learning/learning-sim-run.js'

/** Steps of the simulated-learner workflows (docs/specs/simulated-learner-experiment.md). Each is idempotent: model
 * calls have receipts, messages are written once, an assessment run is keyed by its request id. */
export const Any = z.record(z.string(), z.unknown())
/** The framework's inspector names a step's output after its TypeScript return type; the outputs are plain records. */
const plain = async (value: Promise<unknown>): Promise<Record<string, unknown>> => (await value) as Record<string, unknown>

export const SimAction = z.object({ kind: z.enum(['probe', 'learner', 'agent', 'notebook']), session: z.number().int(), turn: z.number().int() })
export const SimActionInput = z.object({ config: SimLearnerConfig, action: SimAction })
export const SimGradeInput = z.object({ config: SimLearnerConfig, session: z.number().int(), conceptId: z.string(), probe: z.boolean().optional() })
export const SimProbes = z.object({ grades: z.array(SimGradeInput) })
export type SimProbes = z.infer<typeof SimProbes>
export const SimSessionPlan = z.object({ config: SimLearnerConfig, session: z.number().int(), actions: z.array(SimActionInput), grades: z.array(SimGradeInput) })
export const SimLearnerPlan = z.object({ sessions: z.array(SimSessionPlan) })
export type SimLearnerPlan = z.infer<typeof SimLearnerPlan>

export const prepareSimLearnerStep = pikkuSessionlessFunc({ input: SimLearnerConfig, output: SimLearnerPlan,
  func: async ({ learningVectorTurns, learningCurriculumStore, learningCurriculumGenerationStore, llmService, logger, simTransport, simTest }, config): Promise<SimLearnerPlan> => ({ sessions: (await prepareSimLearner({ learningVectorTurns, learningCurriculumStore, learningCurriculumGenerationStore, llmService, logger, simTransport, simTest }, config)).sessions }) })
export const simSummaryStep = pikkuSessionlessFunc({ input: SimLearnerConfig, output: Any,
  func: async (_s, config) => plain(simSummary(config)) })

/** One action of a session, by kind (the session workflow walks its action list in a single flat loop). */
export const simActionStep = pikkuSessionlessFunc({ input: SimActionInput, output: Any,
  func: async ({ learningVectorTurns, learningCurriculumStore, learningCurriculumGenerationStore, llmService, logger, simTransport, simTest }, { config, action }) => {
    const s: SimServices = { learningVectorTurns, learningCurriculumStore, learningCurriculumGenerationStore, llmService, logger, simTransport, simTest }
    const result: unknown = action.kind === 'probe' ? await simProbe(s, config, action.session)
      : action.kind === 'learner' ? await simLearnerTurn(s, config, action.session, action.turn)
      : action.kind === 'agent' ? await simAgentTurn(s, config, action.session, action.turn)
        : await simNotebook(config, action.session)
    return { ...action, result }
  } })

/** B6: the blind probes the sessions answered, to grade after the last session. */
export const simProbesStep = pikkuSessionlessFunc({ input: SimLearnerConfig, output: SimProbes,
  func: async (_s, config): Promise<SimProbes> => ({ grades: await simProbes(config) }) })
export const PrepareSimGradeOutput = z.object({ assessmentRunId: z.string().nullable(), settled: z.boolean(), skipped: z.string().nullable() })
export const prepareSimGradeStep = pikkuSessionlessFunc({ input: SimGradeInput, output: PrepareSimGradeOutput,
  func: async ({ learningConceptAssessment }, grade) => prepareSimGrade(grade, learningConceptAssessment) })
export const RecordSimGradeInput = z.object({ grade: SimGradeInput, assessmentRunId: z.string() })
export const recordSimGradeStep = pikkuSessionlessFunc({ input: RecordSimGradeInput, output: Any,
  func: async ({ learningConceptAssessment }, { grade, assessmentRunId }) => plain(recordSimGrade(grade, assessmentRunId, learningConceptAssessment)) })

/** The experiment run's own steps (learningSimExperimentWorkflow; bodies in learning-sim-run.ts). */
export const SimExperimentInput = z.object({ runId: z.string().uuid(), concurrency: z.number().int().min(1).max(SIM_MAX_CONCURRENCY), configs: z.array(SimLearnerConfig).min(1) })
export const SimBlockRef = z.object({ runId: z.string().uuid(), index: z.number().int().min(0), blocks: z.number().int().min(1) })
export const SimWave = z.object({ learners: z.array(SimLearnerConfig) })
export const SimBlock = SimBlockRef.extend({ waves: z.array(SimWave) })
export const PinSimRunOutput = z.object({ blocks: z.array(SimBlock) })
export const pinSimRunStep = pikkuSessionlessFunc({ input: SimExperimentInput, output: PinSimRunOutput,
  func: async ({ simTest }, input, { workflowStep }) => pinSimRun(input, workflowStep!.runId, simTest) })
export const SimBlockOpenOutput = z.object({ open: z.boolean() })
export const simBlockOpenStep = pikkuSessionlessFunc({ input: SimBlockRef, output: SimBlockOpenOutput,
  func: async (_s, { runId, index, blocks }) => simBlockOpen(runId, index, blocks) })
export const SimLookInput = SimBlockRef.pick({ runId: true, index: true })
export const SimLookOutput = z.object({ decision: z.string().nullable() })
export const takeSimLookStep = pikkuSessionlessFunc({ input: SimLookInput, output: SimLookOutput,
  func: async ({ simTest }, { runId, index }): Promise<{ decision: string | null }> => takeSimLook(runId, index, simTest) })
export const SimRunRef = z.object({ runId: z.string().uuid() })
export const SimReportOutput = z.object({ runId: z.string(), integrityOk: z.boolean(), markdown: z.string() })
export const simReportStep = pikkuSessionlessFunc({ input: SimRunRef, output: SimReportOutput,
  func: async (_s, { runId }) => simRunReport(runId) })

/** Design D.6, the arm-blind delivery judge after the stop: its blind items (no arm, learner or fact id), then one call each. */
export const SimJudgeItem = z.object({ runId: z.string().uuid(), index: z.number().int().min(0), sentence: z.string(), fact: z.string(),
  model: SimLearnerConfig.shape.agentModel, transport: SimLearnerConfig.shape.transport })
export const SimJudgePlanOutput = z.object({ items: z.array(SimJudgeItem) })
export const simJudgePlanStep = pikkuSessionlessFunc({ input: SimRunRef, output: SimJudgePlanOutput,
  func: async (_s, { runId }) => simJudgePlan(runId) })
export const SimJudgeAnswer = z.object({ index: z.number().int(), states: z.enum(['yes', 'no']).nullable(), failed: z.string().optional() })
export type SimJudgeAnswer = z.infer<typeof SimJudgeAnswer>
export const simJudgeStep = pikkuSessionlessFunc({ input: SimJudgeItem, output: SimJudgeAnswer,
  func: async ({ learningVectorTurns, learningCurriculumStore, learningCurriculumGenerationStore, llmService, logger, simTransport, simTest }, item): Promise<SimJudgeAnswer> => simJudgeItem({ learningVectorTurns, learningCurriculumStore, learningCurriculumGenerationStore, llmService, logger, simTransport, simTest }, item) })
