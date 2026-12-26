import {test} from 'node:test'
import assert from 'node:assert/strict'
import {enqueueTagPlan} from './learning-concept-tag-dispatch.js'
test('a failed admission stops the ones after it',async()=>{
 const row:any={run_id:'r',manifest:{cases:[{id:'a'},{id:'b'}],arms:['jev-live']}}
 let calls=0;await assert.rejects(enqueueTagPlan(row,async()=>{calls++;throw Error('db down')}),/db down/);assert.equal(calls,1)
})
