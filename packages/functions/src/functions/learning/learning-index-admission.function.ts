import { learningAdmissionPaused } from '@learner/core/lib/learning/learning-worker-runtime.js'
import { pikkuFunc,pikkuSessionlessFunc } from '#pikku/function'
import { z } from 'zod'
import { ArchiveClaimInput,ArchivePass,ArchiveEmpty,ArchiveStatus,ArchiveDispatchOutput } from '@learner/core/lib/learning/learning-archive-coordinator.js'
import { INDEX_SCOPE,indexCoalescer,markIndexDirty } from '@learner/core/lib/learning/learning-index-admission.js'
import { metaDbQuery } from '@learner/core/lib/db-metadata/_shared.js'

export const IndexDirtyInput=z.object({runId:z.string().uuid()})
export const IndexClaimInput=ArchiveClaimInput.partial().extend({runId:z.string().uuid()})
export const IndexPass=ArchivePass.nullable()
export const markLearningIndexDirtyStep = pikkuSessionlessFunc({input:IndexDirtyInput,output:ArchiveDispatchOutput,
  func:async({learningSemanticIndex},{runId})=>{
    if(learningSemanticIndex.scheduleEnabled) await markIndexDirty(runId)
    return {started:0}
  },
})
export const dispatchLearningIndexStep = pikkuSessionlessFunc({input:ArchiveEmpty,output:ArchiveDispatchOutput,
  func:async({learningSemanticIndex},_data,{rpc})=>{
    if(learningAdmissionPaused() || !learningSemanticIndex.scheduleEnabled) return {started:0}
    return learningSemanticIndex.withStartLock(async()=>{
      // Never beside a run started by hand (the admin RPC, the Playground), which has no dispatchId.
      const manual=await metaDbQuery("SELECT 1 FROM workflow_runs WHERE workflow='learningSemanticIndexWorkflow' AND status NOT IN ('completed','failed','cancelled','canceled','compensated','compensation_failed') AND input::jsonb->>'dispatchId' IS NULL LIMIT 1")
      if(manual.rows.length) return {started:0}
      return indexCoalescer.dispatchArchiveSessions(async data=>(await rpc.startWorkflow('learningSemanticIndexWorkflow',data,{wire:{type:'scheduled'}})).runId)
    })
  },
})
export const claimLearningIndexPassStep = pikkuSessionlessFunc({input:IndexClaimInput,output:IndexPass,
  func:async({learningSemanticIndex},input)=>input.dispatchId?learningSemanticIndex.withStartLock(()=>indexCoalescer.claimArchivePass(ArchiveClaimInput.parse(input))):null,
})
export const settleLearningIndexPassStep = pikkuSessionlessFunc({input:IndexPass,output:ArchiveDispatchOutput,
  func:async({learningSemanticIndex},input)=>input?learningSemanticIndex.withStartLock(()=>indexCoalescer.settleArchivePass(input)):{started:0},
})
export const getLearningIndexAdmission = pikkuFunc({expose:true,readonly:true,scopes:['admin'],input:ArchiveEmpty,output:ArchiveStatus,
  func:async({learningSemanticIndex})=>{learningSemanticIndex.assertEnabled();return indexCoalescer.archiveSessionStatus(INDEX_SCOPE.userId,INDEX_SCOPE.sessionId)},
})
export const retryLearningIndexAdmission = pikkuFunc({expose:true,scopes:['admin'],input:ArchiveEmpty,output:ArchiveStatus,
  func:async({learningSemanticIndex},_data,{rpc})=>{
    learningSemanticIndex.assertEnabled()
    await learningSemanticIndex.withStartLock(async()=>{
      const state=await indexCoalescer.archiveSessionStatus(INDEX_SCOPE.userId,INDEX_SCOPE.sessionId)
      if(state.state!=='blocked') throw new Error('Only a blocked index lane can be repaired; live runs are never reset')
      await learningSemanticIndex.retryFailedOperations()
      await indexCoalescer.retryArchiveSession(INDEX_SCOPE.userId,INDEX_SCOPE.sessionId)
    })
    await rpc.invoke('dispatchLearningIndexStep',{})
    return indexCoalescer.archiveSessionStatus(INDEX_SCOPE.userId,INDEX_SCOPE.sessionId)
  },
})
