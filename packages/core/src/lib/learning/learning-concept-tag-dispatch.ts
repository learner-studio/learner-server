import {tagHash,type TagArm} from './learning-concept-tag-experiment.js'
import type {TagStoredRun} from '../../services/learning-concept-tag-store.js'
type Job={runId:string;caseId:string;arm:TagArm;jobKey:string}
/** Admission only: real execution remains native queue work, fenced by its frozen tier. */
export async function enqueueTagPlan(row:TagStoredRun,enqueue:(job:Job)=>Promise<string>){
 const jobs:Job[]=[]
 for(const c of row.manifest.cases){const arms=[...row.manifest.arms];if(parseInt(tagHash([row.run_id,c.id]).slice(0,2),16)%2)arms.reverse();for(const arm of arms)jobs.push({runId:row.run_id,caseId:c.id,arm,jobKey:`${row.run_id}:${c.id}:${arm}`})}
 const ids:string[]=[]
 for(const job of jobs)ids.push(await enqueue(job))
 return ids
}
