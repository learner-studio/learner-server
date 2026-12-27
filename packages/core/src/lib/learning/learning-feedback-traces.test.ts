import { createHash } from 'node:crypto'
import { describe,it,expect } from 'bun:test'
import { LearningFeedbackTraceInput,feedbackTraceBatch } from './learning-feedback-traces.js'
const prompt='Exact injected instruction and catalog'
const input={sessionId:'claude-session',turnId:'00000000-0000-4000-8000-000000000001',phase:'injection' as const,promptRevision:'task-teaching-v3' as const,outcomeVersion:'v1.4' as const,catalogVersion:'a'.repeat(64),promptHash:createHash('sha256').update(prompt).digest('hex'),injectedPrompt:prompt,message:'Human message'}
describe('Learning exact hook trace projection',()=>{
  it('labels the outcome cohort on the trace',()=>{
    const batch=feedbackTraceBatch(input.turnId,'owner',input,'2026-09-07T00:00:00.000Z')
    expect(batch.events[0]!.body).toMatchObject({tags:expect.arrayContaining(['v1.4','learning-outcomes-v1.4','task-teaching-v3','weakest lesson prerequisite in prompt']),metadata:{outcomeVersion:'v1.4',outcomeUnit:'sessionId+turnId',nativeAssistantResponseIncluded:false}})
    expect(batch.totals).toEqual({generations:0,inputTokens:0,outputTokens:0})
    expect(LearningFeedbackTraceInput.safeParse({...input,outcomeVersion:'v2'}).success).toBe(false)
  })
  it('rejects prompt hash mismatch, guessed revisions and extra fields',()=>{
    expect(LearningFeedbackTraceInput.safeParse(input).success).toBe(true)
    expect(LearningFeedbackTraceInput.safeParse({...input,injectedPrompt:'changed'}).success).toBe(false)
    expect(LearningFeedbackTraceInput.safeParse({...input,promptRevision:'old'}).success).toBe(false)
    expect(LearningFeedbackTraceInput.safeParse({...input,extra:true}).success).toBe(false)
  })
  it('submission requires both exact feedback and returned guidance',()=>{
    expect(LearningFeedbackTraceInput.safeParse({...input,phase:'submission'}).success).toBe(false)
    expect(LearningFeedbackTraceInput.safeParse({...input,phase:'submission',feedback:{matches:[]},guidance:{decision:'no_context'}}).success).toBe(true)
  })
  it('the export carries the guidance without the learner profile line',()=>{
    const guidance={decision:'influence',context:'PURPOSE: teach.\nLearner profile (derived 2026-12-20 from graded evidence): Strong on loops.\nExperiment: x'}
    const event=feedbackTraceBatch(input.turnId,'owner',{...input,phase:'submission',feedback:{matches:[]},guidance},'2026-09-06T00:00:00.000Z').events[0]!
    expect((event.body as {output?:unknown}).output).toEqual({feedback:{matches:[]},guidance:{decision:'influence',context:'PURPOSE: teach.\nExperiment: x'}})
  })
  it('exports only phase spans, exact I/O and provenance without fabricated model usage',()=>{
    const batch=feedbackTraceBatch(input.turnId,'owner',input,'2026-09-06T00:00:00.000Z')
    expect(batch.events).toHaveLength(1)
    const event=batch.events[0]!
    expect(event.type).toBe('trace-create')
    if(event.type!=='trace-create') throw new Error('Expected a trace span')
    expect(event.body.input).toEqual({message:input.message,injectedPrompt:prompt})
    expect(event.body.metadata?.coverage).toBe('hook-feedback-io-only')
    expect(event.body.metadata?.modelUsage).toBe('not-observed')
    expect(JSON.stringify(event)).not.toContain('usageDetails')
  })
})
