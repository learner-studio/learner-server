import { pikkuFunc, pikkuSessionlessFunc } from '#pikku/function'
import { hookLearnerFor } from './mastery-notifications.function.js'
import { assertLearningLocalMvpEnabled } from '@learner/core/lib/runtime-flags.js'
import { LearningFeedbackTraceInput,LearningFeedbackTraceOutput,LearningFeedbackTraceId,LearningFeedbackTraceIds,LearningFeedbackTraceEmpty,LearningFeedbackTraceStatus,recordFeedbackTrace,pendingFeedbackTraces,exportFeedbackTrace,getFeedbackTraceStatus } from '@learner/core/lib/learning/learning-feedback-traces.js'
import { parseInput } from '../../lib/parse-input.js'

export const getLearningFeedbackTrace = pikkuFunc({
  title:'Read owner-scoped Learning hook trace export state, outcome cohort and prompt provenance',expose:true,readonly:true,scopes:['admin'],
  input:LearningFeedbackTraceId,output:LearningFeedbackTraceStatus,
  func:async ({},{traceId},{session})=>{assertLearningLocalMvpEnabled();return getFeedbackTraceStatus(session.userId,traceId)},
})

// Its input's superRefine (hash, unknown keys, submission fields) runs only under zod, so the body parses it.
export const recordLearningFeedbackTrace=pikkuFunc({
  title:'Capture versioned Learning hook I/O including foundation-first v1.3 evaluations',expose:true,
  input:LearningFeedbackTraceInput,output:LearningFeedbackTraceOutput,
  func:async ({config,kysely},raw,{session})=>{
    const userId=await hookLearnerFor({config,kysely},session);assertLearningLocalMvpEnabled();return recordFeedbackTrace(userId,parseInput(LearningFeedbackTraceInput, raw))},
})
export const listPendingLearningFeedbackTraceStep = pikkuSessionlessFunc({
  input:LearningFeedbackTraceEmpty,output:LearningFeedbackTraceIds,
  func:async()=>pendingFeedbackTraces(),
})
export const exportLearningFeedbackTraceStep = pikkuSessionlessFunc({
  input:LearningFeedbackTraceId,output:LearningFeedbackTraceOutput,
  func:async ({},{traceId})=>exportFeedbackTrace(traceId),
})
