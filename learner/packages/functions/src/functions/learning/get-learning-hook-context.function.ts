import { pikkuFunc } from '#pikku/function'
import { assertLearningLocalMvpEnabled } from '@learner/core/lib/runtime-flags.js'
import { resolveRetrievalLookup } from '@learner/core/lib/learning/learning-playground-retrieval.js'
import { isHeldOut } from '@learner/core/lib/learning/learning-concept-holdout.js'
import { readReactiveGradingAlerts, withGradingAlerts } from '@learner/core/lib/learning/learning-reactive-health.js'

import { hookLearnerFor } from './mastery-notifications.function.js'
import { LearningHookContextInput, LearningHookContextOutput } from '@learner/core/lib/learning/learning-hook-context.js'
import { parseInput } from '../../lib/parse-input.js'

/** Lookup only: no classifier, responder, consolidation or mastery writes. */
export const getLearningHookContext = pikkuFunc({
  title:'Get source-backed Learning context for a CLI turn',expose:true,readonly:true,
  input:LearningHookContextInput,output:LearningHookContextOutput,
  func:async ({config,kysely,learningSemanticIndex,learningVectorTurns,learningCurriculumStore,logger},raw,{session}) => {
    const input = parseInput(LearningHookContextInput, raw)
    const userId=await hookLearnerFor({config,kysely},session)
    assertLearningLocalMvpEnabled()
    // The reactive grading alarm reaches a hook without live feedback too (round-4 S5); a failed read never blocks the turn.
    return withGradingAlerts(lookupContext(),
      ()=>readReactiveGradingAlerts(userId,process.env.LEARNER_SCHEDULES_ENABLED==='true'),
      error=>logger.warn({event:'learning-grading-alerts-unavailable',error:String(error)}))
    async function lookupContext() {
      const started=Date.now()
      const base={datasetTag:'dev1' as const,foundationFirst:input.foundationFirst,policyRevision:'foundation-first-v1' as const,requestId:input.requestId}
      try {
        const graphsPromise=learningCurriculumStore.listGraphs()
        const [hits,projection,graphs]=await Promise.all([
          learningSemanticIndex.search({query:input.message,limit:12,timeoutMs:1800}),
          graphsPromise.then(graphs=>learningVectorTurns.lookupAssessments(userId,graphs)),
          graphsPromise,
        ])
        // osmosis-concept-holdout: a held-out concept is never put in front of the agent, on this path as on the live turn.
        const assessments=projection.assessments.filter(item=>!isHeldOut(item.conceptId))
        const result=resolveRetrievalLookup({fixtureId:'cli-hook',foundationFirst:input.foundationFirst,dependencyEdges:graphs.flatMap(graph=>graph.edges)},hits,assessments)
        return {...base,experimentId:projection.experimentId,decision:result.context?'influence' as const:'no_context' as const,
          context:result.context,conceptIds:result.matches.map(match=>match.conceptId),durationMs:Date.now()-started}
      } catch {
        return {...base,experimentId:null,decision:'fail_open' as const,context:'',conceptIds:[],durationMs:Date.now()-started}
      }
    }
  },
})
