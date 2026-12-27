import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { metaDbQuery as defaultQuery, type MetaPgQueryFn } from '../db-metadata/_shared.js'
import { repeatIsFree } from '@learner/llm/lib/llm/backend-cost.js'
import { assessmentHash } from './learning-concept-assessment.js'
import { assessmentAttemptKey, MAX_ATTEMPT_TAKEOVERS } from './llm-attempt-lease.js'

export const ArchiveDispatchInput=z.object({userId:z.string(),sessionId:z.string().uuid(),dispatchId:z.string().uuid()})
export const ArchiveClaimInput=ArchiveDispatchInput.extend({runId:z.string().uuid()})
export const ArchivePass=ArchiveClaimInput.extend({generation:z.number().int().positive()})
export const ArchiveSessionInput=z.object({sessionId:z.string().uuid()})
export const ArchiveEmpty=z.object({})
export const ArchiveDispatchOutput=z.object({started:z.number().int()})
export const ArchiveStatus=z.object({sessionId:z.string(),requestedGeneration:z.number(),capturedGeneration:z.number(),runId:z.string().nullable(),lastRunId:z.string().nullable(),
  state:z.enum(['idle','pending','running','stalled','blocked']),attempts:z.number(),lastNotifiedAt:z.string().nullable(),lastFinishedAt:z.string().nullable(),lastFailure:z.string().nullable()})
type Dispatch=z.infer<typeof ArchiveDispatchInput>
type Row={user_id:string;session_id:string;requested_generation:string;captured_generation:string;dispatch_id:string|null;run_id:string|null;attempts:number;last_notified_at:Date;last_finished_at:Date|null;last_run_id:string|null;last_failure:string|null;last_failed_at?:Date|null;unpaid_failures?:number}
type Lock={withLock<T>(site:string,key:string,fn:()=>Promise<T>):Promise<T>}
type Start=(input:Dispatch)=>Promise<string>
const TERMINAL=['completed','failed','cancelled','canceled']
export const ARCHIVE_CAPTURE_CONCURRENCY=3
/** A live run untouched this long — run row and every step row — has lost its
 * timer or orchestrator job (e360d173 sat six days on a one-second sleep after
 * a restart replaced its definition). Healthy captures finish in seconds. */
const ARCHIVE_RECLAIM_IDLE_MS=10*60_000
type Cancel=(runId:string)=>Promise<void>
/** Every unpaid failure's last_failure carries this marker; the health check counts by it. */
export const UNPAID_FAILURE_MARKER='before any paid model call'
/** Wait after the n-th consecutive assessment failure that reserved no paid call: 5, 30, then every 60 minutes
 * for as long as it keeps failing. Such a failure costs nothing, so it never spends the 3-attempt breaker: a
 * Hindsight or embedder outage longer than the backoff must not strand every concept it touched (review S4). */
export const UNPAID_RETRY_BACKOFF_MINUTES=[0,5,30,60] as const
const unpaidRetryBackoffMs=(failures:number)=>UNPAID_RETRY_BACKOFF_MINUTES[Math.min(Math.max(failures,0),UNPAID_RETRY_BACKOFF_MINUTES.length-1)]!*60_000
/**
 * Paid outcomes one live pass (experiment id = dispatch id) leaves for review: model calls it reserved, and parts
 * the paid-attempt fence refused as 'uncertain' because identical evidence holds a reserved attempt with no
 * receipt (an unknown paid outcome). Zero means nothing was or can be billed for it, so a failure retries on the
 * unpaid backoff; otherwise the pass is blocked for an operator. A fence refusal retried as unpaid looped for
 * ever, because identical evidence meets the same refusal every time (round-6 review).
 */
export async function reservedPaidAttempts(dispatchId:string,q:MetaPgQueryFn=defaultQuery) {
  return (await q<{n:number}>(`SELECT count(*)::int AS n FROM learning_vector_turn_assessments v LEFT JOIN learning_concept_assessment_attempts a USING(run_id)
    LEFT JOIN learning_concept_assessment_receipts t USING(run_id) WHERE v.experiment_id=$1::uuid AND (a.run_id IS NOT NULL OR t.receipt->>'status'='uncertain')`,[dispatchId])).rows[0]?.n??0
}
/** Freshness is the newest of the run row and its steps: a step retrying every
 * second touches step rows while the run row stays put. Status and reclaim read
 * the same instant so they can never disagree about whether a run is stuck. */
async function runLastTouched(runId:string,q:MetaPgQueryFn) {
  return (await q<{updated_at:Date}>(`SELECT GREATEST(r.updated_at,COALESCE(MAX(s.updated_at),r.updated_at)) AS updated_at
    FROM workflow_runs r LEFT JOIN workflow_step s USING(workflow_run_id) WHERE r.workflow_run_id=$1 GROUP BY r.updated_at`,[runId])).rows[0]?.updated_at??null
}
// Only short admission/read/write operations hold this lock. Never hold it
// while reading transcripts, waiting for a workflow, embedding, or calling LLMs.
export const archiveAdmission=<T>(lock:Lock,fn:()=>Promise<T>)=>lock.withLock('learning-archive-coalescing','admission',fn)

// Fixed identifiers only: callers cannot inject SQL table or workflow names.
const LANES={
  archive:{stateTable:'learning_active_archive_sessions',receiptTable:'learning_active_archive_notifications',workflowName:'learningCoalescedArchiveWorkflow',concurrency:ARCHIVE_CAPTURE_CONCURRENCY},
  index:{stateTable:'learning_index_admission',receiptTable:'learning_index_notifications',workflowName:'learningSemanticIndexWorkflow',concurrency:1},
  assessment:{stateTable:'learning_reactive_admission',receiptTable:'learning_reactive_notifications',workflowName:'learningReactiveConceptWorkflow',concurrency:9},
  profile:{stateTable:'learning_learner_profile_admission',receiptTable:'learning_learner_profile_notifications',workflowName:'learningLearnerProfileWorkflow',concurrency:1},
  episode:{stateTable:'learning_episode_admission',receiptTable:'learning_episode_notifications',workflowName:'learningEpisodeAnalysisWorkflow',concurrency:1},
} as const
export function createLearningCoalescer(lane:keyof typeof LANES) {
  const {stateTable,receiptTable,workflowName}=LANES[lane]
  const concurrency:number=LANES[lane].concurrency
  // Profile only: a row is admitted at most once a day, counted from its last finished pass (settled or failed).
  // Arrivals in between stay dirty and are admitted by the first dispatch after the day is over.
  const daily=lane==='profile'
  // Assessment only: when the concept FIRST became waiting since its last settled pass. A new arrival
  // keeps it; last_notified_at moves on every arrival and so never ages (review S7).
  const assessing=lane==='assessment'
  const waitingColumn=assessing?',waiting_since':'',waitingValue=assessing?',now()':''
  const waitingUpdate=assessing?`,waiting_since=CASE WHEN ${stateTable}.requested_generation>${stateTable}.captured_generation THEN COALESCE(${stateTable}.waiting_since,now()) ELSE now() END`:''
async function markArchiveDirty(userId:string,sessionId:string,invocationId:string,q:MetaPgQueryFn=defaultQuery) {
  const prior=(await q<{user_id:string;session_id:string}>(`SELECT user_id,session_id FROM ${receiptTable} WHERE invocation_id=$1`,[invocationId])).rows[0]
  if(prior) {
    if(prior.user_id!==userId||prior.session_id!==sessionId) throw new Error('Archive invocation identity conflict')
    return
  }
  // Notification receipt and dirty watermark commit together. A crash can never
  // acknowledge a notification without making the session eligible for capture.
  await q(`WITH fresh AS (
    INSERT INTO ${receiptTable}(invocation_id,user_id,session_id) VALUES($1,$2,$3) ON CONFLICT DO NOTHING RETURNING user_id,session_id
  ) INSERT INTO ${stateTable}(user_id,session_id,requested_generation${waitingColumn})
    SELECT user_id,session_id,1${waitingValue} FROM fresh
    ON CONFLICT(user_id,session_id) DO UPDATE SET requested_generation=${stateTable}.requested_generation+1,last_notified_at=now()${waitingUpdate}`,[invocationId,userId,sessionId])
  const accepted=(await q<{user_id:string;session_id:string}>(`SELECT user_id,session_id FROM ${receiptTable} WHERE invocation_id=$1`,[invocationId])).rows[0]
  if(!accepted || accepted.user_id!==userId || accepted.session_id!==sessionId) throw new Error('Archive invocation identity conflict')
}

/**
 * Of the paid parts reservedPaidAttempts counts for a live pass, how many a NEW pass repairs by itself with nothing
 * paid twice (docs/operations/restart-safety.md):
 *  - a reserved part whose receipt is completed/unchanged/no_evidence: the new pass reuses it ('unchanged');
 *  - a reserved part with no receipt, on a repeat-free backend, takeovers left: the new pass's paid-attempt fence
 *    finishes it for its dead owner (learning-concept-assessment.ts driveReserved);
 *  - a part the fence refused as 'uncertain' whose holder now has a completed receipt, or is itself repairable.
 * A failed paid receipt, a metered unknown, and a spent takeover budget are NOT repairable: those still block.
 * Reusing a known receipt costs nothing on any backend; finishing an UNKNOWN outcome needs a repeat-free one.
 */
async function restartRepairableParts(dispatchId: string, q: MetaPgQueryFn): Promise<number> {
  type Part = { run_id: string; user_id: string; concept_id: string; input_hash: string; backend: string | null; reserved: boolean; status: string | null }
  const parts = (await q<Part>(`SELECT v.run_id, r.user_id, r.concept_id, r.input_hash, r.snapshot#>>'{model,backend}' AS backend,
      a.run_id IS NOT NULL AS reserved, t.receipt->>'status' AS status
    FROM learning_vector_turn_assessments v JOIN learning_concept_assessment_runs r USING(run_id)
    LEFT JOIN learning_concept_assessment_attempts a USING(run_id) LEFT JOIN learning_concept_assessment_receipts t USING(run_id)
    WHERE v.experiment_id=$1::uuid AND (a.run_id IS NOT NULL OR t.receipt->>'status'='uncertain')`, [dispatchId])).rows
  if (!parts.length) return 0
  const reusable = (status: string | null) => status === 'completed' || status === 'unchanged' || status === 'no_evidence'
  // The holder of each fence-refused part: the run that reserved the identical input.
  const holders = new Map<string, { run_id: string; backend: string | null; status: string | null }>()
  for (const part of parts.filter((p) => !p.reserved)) {
    const scope = assessmentHash([part.user_id, part.concept_id, part.input_hash])
    const holder = (await q<{ run_id: string; backend: string | null; status: string | null }>(`SELECT a.run_id, r.snapshot#>>'{model,backend}' AS backend, t.receipt->>'status' AS status
      FROM learning_concept_assessment_attempts a JOIN learning_concept_assessment_runs r USING(run_id) LEFT JOIN learning_concept_assessment_receipts t USING(run_id) WHERE a.scope_key=$1`, [scope])).rows[0]
    if (holder) holders.set(part.run_id, holder)
  }
  const unknownRuns = [...parts.filter((p) => p.reserved && !p.status).map((p) => p.run_id), ...[...holders.values()].filter((h) => !h.status).map((h) => h.run_id)]
  const takeovers = new Map((await q<{ attempt_key: string; takeovers: number }>('SELECT attempt_key,takeovers FROM learning_llm_attempt_leases WHERE attempt_key=ANY($1::text[])',
    [unknownRuns.map(assessmentAttemptKey)])).rows.map((r) => [r.attempt_key, r.takeovers]))
  const repairableUnknown = (runId: string, backend: string | null) => repeatIsFree(backend) && (takeovers.get(assessmentAttemptKey(runId)) ?? 0) < MAX_ATTEMPT_TAKEOVERS
  let repairable = 0
  for (const part of parts) {
    if (part.reserved) {
      if (reusable(part.status) || (!part.status && repairableUnknown(part.run_id, part.backend))) repairable++
      continue
    }
    const holder = holders.get(part.run_id)
    if (!holder) continue
    if (holder.status === 'completed' || (!holder.status && repairableUnknown(holder.run_id, holder.backend))) repairable++
  }
  return repairable
}

/** Called under the shared admission lock. Adopt dispatch-before-checkpoint
 * crashes by dispatchId; never steal a live run merely because it is slow. A
 * dispatcher handed `cancel` may reclaim a run idle past ARCHIVE_RECLAIM_IDLE_MS
 * — that write is fenced by updateRunStatus, which refuses to leave `completed`,
 * so a run finishing between the read and the cancel keeps its result. */
async function dispatchArchiveSessions(start:Start,q:MetaPgQueryFn=defaultQuery,maxActive=concurrency,{cancel}:{cancel?:Cancel}={}) {
  if(!Number.isInteger(maxActive)||maxActive<1||maxActive>concurrency) throw new Error('Invalid coalescer concurrency')
  const rows=(await q<Row>(`SELECT * FROM ${stateTable} WHERE requested_generation>captured_generation${daily?" AND (last_finished_at IS NULL OR last_finished_at<now()-interval '1 day')":''} ORDER BY last_notified_at`)).rows
  let active=0
  const ready:Row[]=[]
  for(const row of rows) {
    if(row.dispatch_id) {
      const run=(await q<{workflow_run_id:string;status:string}>(`SELECT workflow_run_id,status FROM workflow_runs
        WHERE workflow='${workflowName}' AND input::jsonb->>'dispatchId'=$1 ORDER BY created_at LIMIT 1`,[row.dispatch_id])).rows[0]
      let ended=run?`ended ${run.status}`:''
      if(run && !TERMINAL.includes(run.status)) {
        const touched=cancel?await runLastTouched(run.workflow_run_id,q):null
        const idle=touched?Date.now()-touched.getTime():0
        if(!cancel || idle<ARCHIVE_RECLAIM_IDLE_MS) {
          await q(`UPDATE ${stateTable} SET run_id=$3 WHERE user_id=$1 AND session_id=$2 AND dispatch_id=$4`,[row.user_id,row.session_id,run.workflow_run_id,row.dispatch_id])
          active++;continue
        }
        await cancel(run.workflow_run_id)
        run.status='cancelled';ended=`stalled ${Math.round(idle/1000)}s with no run or step update and was cancelled`
      }
      if(run) {
        // A terminal assessment may have spent tokens without a receipt. Unlike
        // repeatable capture, never invent a new dispatch and retry it blindly.
        if(lane==='assessment') {
          const paid=await reservedPaidAttempts(row.dispatch_id,q)
          // Restart safety (docs/operations/restart-safety.md): paid parts a new pass repairs by itself (reused
          // receipts, or a repeat-free call whose owner died) are not a reason to wait for a person.
          const repairable=paid?await restartRepairableParts(row.dispatch_id,q):0
          if(paid>repairable) {
            await q(`UPDATE ${stateTable} SET attempts=3,last_run_id=$5,run_id=NULL,dispatch_id=NULL,active_slot=NULL,last_failure=$3,last_failed_at=now() WHERE user_id=$1 AND session_id=$2 AND dispatch_id=$4`,[row.user_id,row.session_id,`Assessment workflow ${ended} before settlement; review original paid receipts`,row.dispatch_id,run.workflow_run_id])
            continue
          }
          // No paid attempt was reserved, so nothing can be paid twice: retry on the bounded
          // backoff instead of the breaker. 246 sessions were blocked on 2026-10-30 by a guard
          // that refused before any model call; each one is a separate session, never a sibling's budget.
          // The attempt it reserved is refunded, so the breaker counts paid failures only.
          // A pass whose paid parts are all repairable retries the same way: still counted, so one that keeps
          // failing reaches the alarm's retrying threshold instead of looping unseen.
          const failures=(row.unpaid_failures??0)+1
          const cause=paid?`; its ${paid} paid part(s) are reused or finished for a dead owner by the next pass, nothing is paid twice`:` ${UNPAID_FAILURE_MARKER}`
          await q(`UPDATE ${stateTable} SET dispatch_id=NULL,run_id=NULL,active_slot=NULL,last_run_id=$5,last_failed_at=now(),last_failure=$3,
            attempts=GREATEST(attempts-1,0),unpaid_failures=unpaid_failures+1
            WHERE user_id=$1 AND session_id=$2 AND dispatch_id=$4`,[row.user_id,row.session_id,`Assessment workflow ${ended}${cause} (failure ${failures}; retried after ${unpaidRetryBackoffMs(failures)/60_000} min)`,row.dispatch_id,run.workflow_run_id])
          continue
        }
        // A failed/cancelled pass never advances captured_generation. New events
        // do not reset this budget, so a bad source cannot create a retry storm.
        // A failed daily pass is a finished one: it is tried again a day later, for as long as it fails, so it
        // neither storms nor spends the 3-attempt budget into a state only a person can leave.
        const cleared=await q(`UPDATE ${stateTable} SET dispatch_id=NULL,run_id=NULL,active_slot=NULL,last_failure=$3${daily?',attempts=0,last_finished_at=now(),last_run_id=run_id':''} WHERE user_id=$1 AND session_id=$2 AND dispatch_id=$4`,[row.user_id,row.session_id,`Capture workflow ${ended} before settlement`,row.dispatch_id])
        if(!cleared.rowCount||daily) continue
        row.dispatch_id=null;row.run_id=null
      }
      // No run: start never durably committed. Reuse the reserved dispatchId.
    }
    if(!row.dispatch_id && row.last_failed_at && Date.now()-new Date(row.last_failed_at).getTime()<unpaidRetryBackoffMs(row.unpaid_failures??0)) continue
    if(row.attempts<3 || row.dispatch_id) ready.push(row)
  }
  let started=0
  for(const row of ready.slice(0,Math.max(0,maxActive-active))) {
    const dispatchId=row.dispatch_id??randomUUID()
    if(!row.dispatch_id) {
      // CAS + UNIQUE slot is the final fence even if the advisory-lock connection
      // is lost. A stale dispatcher cannot overwrite another reservation, and
      // more than three captures cannot acquire a database admission slot.
      const reserved=await q(`UPDATE ${stateTable} SET dispatch_id=$3,attempts=attempts+1,
        active_slot=(SELECT n FROM generate_series(1,${concurrency}) n WHERE NOT EXISTS(SELECT 1 FROM ${stateTable} occupied WHERE occupied.active_slot=n) ORDER BY n LIMIT 1)
        WHERE user_id=$1 AND session_id=$2 AND dispatch_id IS NULL AND attempts<3
        AND EXISTS(SELECT 1 FROM generate_series(1,${concurrency}) n WHERE NOT EXISTS(SELECT 1 FROM ${stateTable} occupied WHERE occupied.active_slot=n)) RETURNING dispatch_id`,[row.user_id,row.session_id,dispatchId])
      if(!reserved.rowCount) continue
    }
    const runId=await start({userId:row.user_id,sessionId:row.session_id,dispatchId})
    await q(`UPDATE ${stateTable} SET run_id=$3 WHERE user_id=$1 AND session_id=$2 AND dispatch_id=$4`,[row.user_id,row.session_id,runId,dispatchId])
    started++
  }
  return {started}
}

async function claimArchivePass(input:z.infer<typeof ArchiveClaimInput>,q:MetaPgQueryFn=defaultQuery) {
  const row=(await q<Row>(`SELECT * FROM ${stateTable} WHERE user_id=$1 AND session_id=$2`,[input.userId,input.sessionId])).rows[0]
  if(!row || row.dispatch_id!==input.dispatchId || row.run_id!==input.runId) throw new Error('Archive pass lost admission fence')
  return {...input,generation:Number(row.requested_generation)}
}

async function settleArchivePass(input:z.infer<typeof ArchivePass>,q:MetaPgQueryFn=defaultQuery) {
  // A settled pass is progress: arrivals it did not capture start a fresh wait from now.
  const settledWaiting=assessing?',unpaid_failures=0,last_failed_at=NULL,waiting_since=CASE WHEN requested_generation>GREATEST(captured_generation,$5) THEN now() ELSE NULL END':''
  await q(`UPDATE ${stateTable} SET captured_generation=GREATEST(captured_generation,$5),dispatch_id=NULL,run_id=NULL,active_slot=NULL,
    attempts=0,last_finished_at=now(),last_run_id=$4,last_failure=NULL${settledWaiting} WHERE user_id=$1 AND session_id=$2 AND dispatch_id=$3 AND run_id=$4`,
    [input.userId,input.sessionId,input.dispatchId,input.runId,input.generation])
  // Stale completion is a no-op; it cannot clear or acknowledge a newer pass.
  return {started:0}
}

/** Explicit operator action after fixing a blocked source. Never reset a live
 * capture, and retain an unacknowledged start's dispatch identity for adoption. */
async function retryArchiveSession(userId:string,sessionId:string,q:MetaPgQueryFn=defaultQuery) {
  const row=(await q<Row>(`SELECT * FROM ${stateTable} WHERE user_id=$1 AND session_id=$2`,[userId,sessionId])).rows[0]
  if(!row || row.attempts<3) throw new Error('Only an exhausted archive session may be retried')
  const run=row.dispatch_id?(await q<{status:string}>(`SELECT status FROM workflow_runs WHERE workflow='${workflowName}' AND input::jsonb->>'dispatchId'=$1`,[row.dispatch_id])).rows[0]:null
  if(run && !TERMINAL.includes(run.status)) throw new Error('Cannot retry a live archive workflow')
  if(run) await q(`UPDATE ${stateTable} SET dispatch_id=NULL,run_id=NULL,active_slot=NULL WHERE user_id=$1 AND session_id=$2 AND dispatch_id=$3`,[userId,sessionId,row.dispatch_id])
  // A retry restarts the wait: the old waiting_since would read as work stuck since before the operator acted (R3-N2).
  await q(`UPDATE ${stateTable} SET attempts=0,last_failure=NULL${assessing?',waiting_since=now()':''} WHERE user_id=$1 AND session_id=$2`,[userId,sessionId])
}

async function archiveSessionStatus(userId:string,sessionId:string,q:MetaPgQueryFn=defaultQuery) {
  const row=(await q<Row>(`SELECT * FROM ${stateTable} WHERE user_id=$1 AND session_id=$2`,[userId,sessionId])).rows[0]
  const requested=Number(row?.requested_generation??0),captured=Number(row?.captured_generation??0)
  const touched=row?.run_id?await runLastTouched(row.run_id,q):null
  return ArchiveStatus.parse({sessionId,requestedGeneration:requested,capturedGeneration:captured,runId:row?.run_id??null,lastRunId:row?.last_run_id??null,
    state:requested===captured?'idle':row?.run_id?(touched && Date.now()-touched.getTime()>30000?'stalled':'running'):row?.attempts===3?'blocked':'pending',
    attempts:row?.attempts??0,lastNotifiedAt:row?.last_notified_at.toISOString()??null,lastFinishedAt:row?.last_finished_at?.toISOString()??null,lastFailure:row?.last_failure??null})
}

  return {lane,maxConcurrency:concurrency,markArchiveDirty,dispatchArchiveSessions,claimArchivePass,settleArchivePass,retryArchiveSession,archiveSessionStatus}
}
export const {markArchiveDirty,dispatchArchiveSessions,claimArchivePass,settleArchivePass,retryArchiveSession,archiveSessionStatus}=createLearningCoalescer('archive')
export const semanticIndexCoalescer=createLearningCoalescer('index')
