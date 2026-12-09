import { pikkuFunc } from '#pikku/function'
import { assertLearningLocalMvpEnabled } from '@learner/core/lib/runtime-flags.js'
import { ConceptCoverageInput,ConceptCoverage } from '@learner/core/lib/learning/learning-vector-turn-schemas.js'
import { parseInput } from '../../lib/parse-input.js'

export const getLearningConceptCoverage=pikkuFunc({title:'Inspect what each incremental grading pass of one concept read and covered',expose:true,readonly:true,scopes:['admin'],input:ConceptCoverageInput,output:ConceptCoverage,
  func:async({learningVectorTurns},data,{session})=>{
    assertLearningLocalMvpEnabled()
    const {conceptId,limit,recentConcepts}=parseInput(ConceptCoverageInput, data)
    const conceptIds=conceptId?[conceptId]:await learningVectorTurns.recentIncrementalConcepts(session.userId,recentConcepts)
    return {concepts:await Promise.all(conceptIds.map(async id=>({conceptId:id,passes:await learningVectorTurns.coverageHistory(session.userId,id,limit)})))}
  },
})
