import { describe, expect, test } from 'bun:test'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

const ROOT = join(import.meta.dir, '..')
const read = (path: string) => readFileSync(join(ROOT, path), 'utf8')
// A step call `workflow.do('<label>', '<function>', ...)`; the workflows the inspector built a graph for (read per test).
const STEP = /\.do\(\s*'[^']*'\s*,\s*'(\w+)'/g
const META = join(ROOT, '.pikku/workflow/meta')
const workflowMetas = () => readdirSync(META).filter((f) => !f.includes('-verbose'))
const workflowNames = () => new Set(workflowMetas().map((f) => f.replace(/\.gen\.json$/, '')))
// Every workflow body in src.
const SRC = join(ROOT, 'src')
const workflowBodies = () => [...new Bun.Glob('**/*.ts').scanSync({ cwd: SRC })].filter((f) => !f.endsWith('.test.ts'))
  .map((f) => readFileSync(join(SRC, f), 'utf8')).filter((source) => /=\s*pikkuWorkflowFunc\(/.test(source))

describe('workflow wiring', () => {
  // 2026-11-11: `x = (await workflow.do(..., 'step', ...)).field` became a `set` node holding the call
  // as text. Codegen stayed clean, the step was never registered, and the live run failed with
  // "Function not found". Every step call must be a graph node and a registered function.
  test('every step a workflow body calls is a graph node and a registered function', () => {
    const bodies = workflowBodies().join('\n')
    const targets = new Set([...bodies.matchAll(STEP)].map((m) => m[1]!))
    expect(targets.size).toBeGreaterThan(0)
    // A target is a registered function, or a registered workflow started as a child run.
    const registered = read('.pikku/function/pikku-functions.gen.ts')
    const workflows = workflowNames()
    expect([...targets].filter((name) => !registered.includes(`addFunction('${name}',`) && !workflows.has(name))).toEqual([])
    const hidden = workflowMetas().flatMap((f) =>
      Object.values((JSON.parse(readFileSync(join(META, f), 'utf8')).nodes ?? {}) as Record<string, { nodeId: string; expression?: string }>)
        .filter((node) => node.expression?.includes('.do(')).map((node) => `${f}: ${node.nodeId}`))
    expect(hidden).toEqual([])
  })

  // Per workflow, not across all bodies: `prepared = await workflow.do(...)` (a reassignment) was no node of
  // learningReactiveConceptWorkflow's graph, and the check above passed only because another workflow has that step.
  test('every step a workflow body calls is a node of that workflow\'s own graph', () => {
    const missing: string[] = []
    for (const source of workflowBodies()) {
      for (const [, name, body] of source.matchAll(/export const (\w+)\s*=\s*pikkuWorkflowFunc\(([\s\S]*?)(?=\nexport const |$)/g)) {
        const nodes = Object.values(JSON.parse(read(`.pikku/workflow/meta/${name}.gen.json`)).nodes ?? {}) as { rpcName?: string }[]
        const graph = new Set(nodes.map((node) => node.rpcName))
        for (const [, target] of body!.matchAll(STEP)) if (!graph.has(target)) missing.push(`${name} -> ${target}`)
      }
    }
    expect(missing).toEqual([])
  })

  // The framework's unwind of a failed parent otherwise fails a COMPLETED child run and erases its output
  // (child-run-kept.test.ts shows it on one pair; this covers every child step of every workflow).
  test('every step that runs a child workflow opts out of compensation', () => {
    const workflows = workflowNames()
    const children = workflowMetas().flatMap((f) =>
      Object.values((JSON.parse(readFileSync(join(META, f), 'utf8')).nodes ?? {}) as Record<string, { nodeId: string; rpcName?: string; compensate?: boolean }>)
        .filter((node) => node.rpcName && workflows.has(node.rpcName)).map((node) => ({ step: `${f}: ${node.nodeId}`, compensate: node.compensate })))
    expect(children.length).toBeGreaterThan(0)
    expect(children.filter((c) => c.compensate !== false)).toEqual([])
  })

  test('every workflow a function starts by literal name is registered', () => {
    const workflows = workflowNames()
    const started = new Set<string>()
    for (const dir of [SRC]) {
      for (const file of new Bun.Glob('**/*.ts').scanSync({ cwd: dir })) {
        if (file.endsWith('.test.ts')) continue
        const source = readFileSync(join(dir, file), 'utf8')
        // rpc.startWorkflow('<name>', ...) and workflows.startWorkflow('<name>', ...)
        for (const [, name] of source.matchAll(/startWorkflow\(\s*'(\w+)'/g)) started.add(name!)
      }
    }
    expect(started.size).toBeGreaterThan(10)
    expect([...started].filter((name) => !workflows.has(name))).toEqual([])
  })

  // The framework dropped step `onError`; a workflow's failure handler is the compensate of its FIRST step
  // (lib/unwind-error.ts), which the newest-first unwind runs last and once. Elsewhere a compensate would run it again.
  test('a failure handler is the compensate of its workflow\'s first step only, and no body keeps onError', () => {
    const meta = JSON.parse(read('.pikku/function/pikku-functions-meta.gen.json')) as Record<string, { compensate?: boolean }>
    expect(Object.keys(meta).filter((name) => meta[name]!.compensate).sort()).toEqual(['preflightLearningHindsightNativePilot', 'prepareLearningCliVectorE2EStep'])
    expect(workflowBodies().filter((source) => source.includes('onError'))).toEqual([])
  })

  test('workflow bodies call their steps by literal name, with no casts', () => {
    const bodies = workflowBodies().join('\n')
    // Every step call names its function with a string literal (or is an inline step body).
    const calls = [...bodies.matchAll(/\.do\(\s*(?:'[^']*'|"[^"]*"|`[^`]*`)\s*,\s*([^,)]+)/g)].map((m) => m[1]!.trim())
    expect(calls.length).toBe(bodies.match(/\.do\(/g)!.length)
    for (const target of calls) expect(target).toMatch(/^(['"]\w+['"]|async\b|\()/)
    expect(bodies).not.toMatch(/\bas (any|unknown|never)\b|\bas '/)
  })
})
