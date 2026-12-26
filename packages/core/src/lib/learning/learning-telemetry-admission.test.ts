import {test,expect} from 'bun:test'
import {readFile} from 'node:fs/promises'
for(const [file,forbidden] of [
 ['learning-concept-tag-telemetry.ts',"export_state='sending'"],
 ['learning-prompt-ab-langfuse.ts',"SET state='sending'"],
 ['learning-feedback-traces.ts','await exportLangfuseBatch'],
] as const)test(`${file} does not claim delivery during admission`,async()=>{
 const source=await readFile(new URL(file,import.meta.url),'utf8')
 expect(source.includes(forbidden)).toBe(false)
})
