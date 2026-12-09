import { pikkuFunc } from '#pikku/function'
import { CompleteAgyLearningTurnInput, CompleteAgyLearningTurnOutput } from '@learner/contract'
import { saveAgyCompletion } from '@learner/core/lib/learning/learning-agy-completion.js'
import { assertLearningLocalMvpEnabled } from '@learner/core/lib/runtime-flags.js'
import {
  BeginLearningFeedbackTurnInput,BeginLearningFeedbackTurnOutput,SubmitLearningTurnFeedbackInput,SubmitLearningTurnFeedbackOutput,
  LIVE_CATALOG,LIVE_CATALOG_VERSION,
  LearningFeedbackCatalogInput,LearningFeedbackCatalogOutput,
} from '@learner/core/lib/learning/learning-live-feedback.js'
import { loadLearningPolicy } from '@learner/core/lib/learning/learning-policy-settings.js'
import { beginLiveTurn, submitLiveTurnFeedback } from '@learner/core/lib/learning/learning-live-turn.js'
import { hookLearnerFor } from './mastery-notifications.function.js'
import { readReactiveGradingAlerts, withGradingAlerts } from '@learner/core/lib/learning/learning-reactive-health.js'
import { parseInput } from '../../lib/parse-input.js'

export const getLearningFeedbackCatalog=pikkuFunc({
  title:'Get the versioned live Learning concept catalog',expose:true,readonly:true,
  input:LearningFeedbackCatalogInput,output:LearningFeedbackCatalogOutput,
  func:async({config,kysely},raw,{session})=>{
    parseInput(LearningFeedbackCatalogInput, raw);await hookLearnerFor({config,kysely},session);assertLearningLocalMvpEnabled();return {catalogVersion:LIVE_CATALOG_VERSION,catalog:LIVE_CATALOG}},
})

export const beginLearningFeedbackTurn=pikkuFunc({
  title:'Initialize provisional Learning feedback for a human turn',expose:true,
  input:BeginLearningFeedbackTurnInput,output:BeginLearningFeedbackTurnOutput,
  func:async ({config,kysely,logger},raw,{session})=>{
    const input = parseInput(BeginLearningFeedbackTurnInput, raw)
    const userId=await hookLearnerFor({config,kysely},session)
    assertLearningLocalMvpEnabled()
    // The reactive grading alarm reaches the person on their next prompt; a failed read never blocks the turn.
    return withGradingAlerts(beginLiveTurn(userId,input),
      ()=>readReactiveGradingAlerts(userId,process.env.LEARNER_SCHEDULES_ENABLED==='true'),
      error=>logger.warn({event:'learning-grading-alerts-unavailable',error:String(error)}))
  },
})

/** One atomic provisional write; retrying only repeats the read, never changes mastery. */
export const submitLearningTurnFeedback=pikkuFunc({
  title:'Submit provisional human evidence and retrieve non-repeating guidance',expose:true,
  input:SubmitLearningTurnFeedbackInput,output:SubmitLearningTurnFeedbackOutput,
  func:async ({config,kysely,learningVectorTurns,learningCurriculumStore,logger},input,{session})=>{
    const userId=await hookLearnerFor({config,kysely},session)
    assertLearningLocalMvpEnabled()
    return submitLiveTurnFeedback({learningVectorTurns,learningCurriculumStore,logger},userId,parseInput(SubmitLearningTurnFeedbackInput, input),loadLearningPolicy)
  },
})

/** One authenticated, replay-safe witness for the last native assistant step. */
export const completeAgyLearningTurn = pikkuFunc({
  title: 'Record a completed interactive AGY turn', expose: true,
  input: CompleteAgyLearningTurnInput, output: CompleteAgyLearningTurnOutput,
  func: async ({ config, kysely }, raw, { session }) => {
    const input = parseInput(CompleteAgyLearningTurnInput, raw)
    await hookLearnerFor({ config, kysely }, session)
    assertLearningLocalMvpEnabled()
    return { recorded: await saveAgyCompletion(kysely, input) }
  },
})
