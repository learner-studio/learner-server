import {test} from 'node:test'
import assert from 'node:assert/strict'
import {tagObservation} from './learning-concept-tag-telemetry.js'
const receipt={ids:[],valid:true,raw:'{}',request:{model:'jev-1.13.0'},returnedModel:'jev-1.13.0',usage:{input_tokens:1000000,output_tokens:884200},startedAt:'2026-09-24T00:00:00Z',completedAt:'2026-09-24T00:00:01Z',providerMode:'live',error:null}
const row:any={run_id:'run',dataset_id:'ds',manifest:{name:'cost-test',providerMode:'live',cases:[{id:'c',text:'test',context:[]}],concepts:[],code:{},modelSelection:{provider:'typesafe',model:'jev-1.13.0'}}}
const spans=(p:any)=>p.payload.resourceSpans[0].scopeSpans[0].spans
const attribute=(s:any,key:string)=>{const v=s.attributes.find((a:any)=>a.key===key)?.value;return v?.stringValue?JSON.parse(v.stringValue):v?.doubleValue}
test('synthetic-source calls send no cost, live or mock',()=>{
 assert.equal(attribute(spans(tagObservation(row,'c','jev-live',receipt))[1],'langfuse.observation.cost_details'),undefined)
 assert.equal(attribute(spans(tagObservation({...row,manifest:{...row.manifest,providerMode:'mock'}},'c','jev-mock',receipt))[1],'langfuse.observation.cost_details'),undefined)
})
