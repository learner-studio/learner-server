import { afterAll, describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { bindDatabase, createDatabase } from '../../db/handle.js'
import { ownTestDatabaseUrl } from '../../db/own-test-database.js'
import { SimLearnerConfig as SimLearnerConfigSchema, deleteSimRun, simPairKey } from './learning-sim-experiment.js'
import { replayExams } from './learning-sim-memory.js'
import { simSlots, SIM_DAY_GAP } from './learning-sim-design.js'
import { EXAM_FACTS } from './learning-sim-matcher.js'
import { analyzeSimRun, loadSimRun, renderSimReport } from './learning-sim-analysis.js'
import { HALYARD_TASKS } from './learning-sim-halyard.js'
import { staticPlan } from './learning-sim-ceiling.js'
import { judgeSample } from './learning-sim-judge.js'

/**
 * The simulated-learner analysis on its OWN database (own-test-database.ts): a whole run written as rows, read back
 * and analysed by the code the run report uses (learning-sim-run.ts). No workflow and no model call.
 */
const url = await ownTestDatabaseUrl('sim')
const model = (effort: string) => ({ model: 'gpt-5.6-luna', effort, timeoutSec: 300 })

describe.skipIf(!url)('simulated-learner analysis (learner_sim_test_<checkout>)', () => {
  const handle = bindDatabase(createDatabase(url!, { max: 2, applicationName: 'learner-sim-analysis-test' }))
  const fixtureRuns: string[] = []
  afterAll(async () => {
    // Only the grader's immutable assessment runs (and rows referencing them) may stay behind.
    for (const id of fixtureRuns) expect((await deleteSimRun(id)).every((t) => t.startsWith('learning_concept_assessment') || t.startsWith('learning_vector_turn') || t.startsWith('learning_consolidator'))).toBe(true)
    await handle.close()
  })

  /**
   * A whole run written as rows (no model call), read back by loadSimRun and analysed: the analysis path end to end, on
   * a FIXED run id, so every estimate is exact. Revision 10: fast lane, matched pairs (config.pair), one agent turn per
   * delivered fact with its path (`statedFacts`) and the fact stated in the turn's text; each notebook holds what the
   * replay of those deliveries holds, so the loaded exams are the replay (the identity the versions rest on). Arm off
   * delivers 8 facts of each session's brief (its own seeded order); arm anchor, and arm on when `onPlan` is 'plan', the
   * static plan of the brief's concepts; `drop` learners lose their last exam. The never-learns control is added.
   */
  type Plant = { id: string; onPlan: 'plan' | 'brief'; perArm?: number; drop?: (arm: string, pair: number) => boolean }
  const plantNotebook = async (rid: string, learnerId: string, t: number, held: string[]) => handle.query(`INSERT INTO learning_sim_messages(run_id,learner_id,session,seq,role,text,meta)
    VALUES($1,$2,$3,0,'notebook','planted',$4::text::jsonb)`, [rid, learnerId, t, JSON.stringify({ held: Object.fromEntries(held.map((id) => [id, 0])) })])
  const factText = (id: string) => EXAM_FACTS.find((f) => f.id === id)!.fact
  const hashed = (key: string, ids: string[]) => [...ids].sort((a, b) => createHash('sha256').update(`${key}|${a}`).digest('hex').localeCompare(createHash('sha256').update(`${key}|${b}`).digest('hex')))
  const plant = async ({ id: rid, onPlan, perArm = 12, drop = () => false }: Plant) => {
    await deleteSimRun(rid)
    fixtureRuns.push(rid)
    const G = new Map<string, { g: number; complete: boolean }>()
    for (const slot of simSlots(rid, ['fast'], (arm) => (arm === 'anchor' ? 10 : perArm), ['off', 'on', 'anchor'], 5)) {
      const learnerId = `l3${String(slot.index).padStart(3, '0')}`
      const config = SimLearnerConfigSchema.parse({ runId: rid, learnerId, arm: slot.arm, lane: 'fast', sessions: 5, turns: 3, transport: 'stub', learnerModel: model('low'), agentModel: model('low'),
        heldOut: slot.heldOut, taskOrder: slot.taskOrder, factBudget: slot.factBudget, dayGap: slot.dayGap, pair: slot.cellIndex })
      await handle.query(`INSERT INTO learning_sim_learners(run_id,learner_id,user_id,arm,lane,config) VALUES($1,$2,$3,$4,'fast',$5::text::jsonb)`, [rid, learnerId, `sim-${rid.slice(0, 8)}-${learnerId}`, slot.arm, JSON.stringify(config)])
      const planned = slot.taskOrder.map((t) => { const named = HALYARD_TASKS[t]!.named
        return slot.arm === 'anchor' || (slot.arm === 'on' && onPlan === 'plan') ? staticPlan(named, slot.heldOut, 8)
          : hashed(learnerId, EXAM_FACTS.filter((f) => named.includes(f.conceptId) && !slot.heldOut.includes(f.conceptId)).map((f) => f.id)).slice(0, 8) })
      const exams = replayExams(planned.map((s) => s.map((factId) => ({ factId, path: 'matched' as const }))), 'fast', simPairKey(config))
      const dropped = drop(slot.arm, slot.cellIndex)
      G.set(`${slot.arm}|${slot.cellIndex}`, { g: exams.reduce((n, e) => n + e.items, 0) / exams.length, complete: !dropped })
      for (const [s, facts] of planned.entries()) {
        for (const [k, factId] of facts.entries()) {
          const meta = { decision: 'none', conceptIds: [], statedFactIds: [factId], statedFacts: [{ factId, path: 'matched' }], claimedFactIds: [factId], attributedFacts: [], withheldFacts: [],
            sheets: [], budgetLeft: slot.factBudget, overBudget: 0, invalidFacts: 0, review: null, unofferedFacts: [], overBudgetFacts: [], redacted: 0 }
          await handle.query(`INSERT INTO learning_sim_messages(run_id,learner_id,session,seq,role,text,meta) VALUES($1,$2,$3,$4,'agent',$5,$6::text::jsonb)`, [rid, learnerId, s + 1, k + 1, `Here is the plan. ${factText(factId)}`, JSON.stringify(meta)])
        }
        if (!(dropped && s === 4)) await plantNotebook(rid, learnerId, s + 1, Object.entries(exams[s]!.points).filter(([, x]) => x === 2).map(([id]) => id))
      }
    }
    // The never-learns control (lane none, arm on, budget 0), which the main batch includes: nothing delivered or held.
    const control = SimLearnerConfigSchema.parse({ runId: rid, learnerId: 'l0001', arm: 'on', lane: 'none', sessions: 5, turns: 3, transport: 'stub', learnerModel: model('low'), agentModel: model('low'),
      heldOut: [], taskOrder: [0, 1, 2, 3, 4], factBudget: 0, dayGap: SIM_DAY_GAP })
    await handle.query(`INSERT INTO learning_sim_learners(run_id,learner_id,user_id,arm,lane,config) VALUES($1,$2,$3,'on','none',$4::text::jsonb)`, [rid, 'l0001', `sim-${rid.slice(0, 8)}-l0001`, JSON.stringify(control)])
    for (let t = 1; t <= 5; t++) await plantNotebook(rid, 'l0001', t, [])
    // The primary, computed here independently of the analysis code: the mean over complete pairs of G(on) - G(off),
    // G the mean of the 5 planted exams' item means.
    const pairs = Array.from({ length: perArm }, (_, k) => [G.get(`on|${k}`)!, G.get(`off|${k}`)!]).filter(([on, off]) => on.complete && off.complete)
    const data = await loadSimRun(rid)
    // The judge's answers: "no" to every planted false pair, "yes" otherwise (a judge that trusts every delivery).
    const judge = judgeSample(rid, data).items.map((x) => (x.kind === 'planted-false' ? 'no' : 'yes'))
    const report = analyzeSimRun(data, { integrity: { ok: true, detail: 'fixture' }, mainPerArm: perArm, judge })
    return { data, judge, report, text: renderSimReport(rid, report), expected: pairs.reduce((n, [on, off]) => n + on.g - off.g, 0) / pairs.length }
  }

  test('analysis (revision 10): exact estimates on fixed fixtures; supported, no effect and withheld readings', async () => {
    // Arm on delivers the static plan, arm off the brief: a large effect at 12 pairs.
    const effect = await plant({ id: 'e10f1a00-0000-4000-8000-000000000000', onPlan: 'plan' })
    const b = effect.report, o = b.outcome!
    expect(b.complete).toBe(35) // 12 + 12 + 10 and the never-learns control
    expect(b.checks.neverLearns).toMatchObject({ n: 1, ok: true })
    expect(b.checks.incompletionOk).toBe(true)
    expect(b.gates.channel.ok).toBe(true)
    // Exact: the paired AUC item-mean, as computed above from the planted exams.
    expect(o.primary.mean).toBeCloseTo(effect.expected, 9)
    expect(o.primary.pairs).toBe(12)
    expect(o.primaryLanes).toEqual(['fast'])
    // The loaded exams are the replay of the stored deliveries; every delivery is matched, so version (i) is the primary.
    expect(o.replayIdentity).toEqual({ learners: 24, reproduced: 24 })
    expect(o.matcherOnly).toEqual(o.primary)
    expect([o.reading, o.verdict, o.fired]).toEqual(['supported', 'supported', []])
    expect(effect.text).toContain('Verdict: supported')
    expect(effect.text).toContain(o.sentence)
    expect(effect.text.indexOf('Mechanism checks')).toBeLessThan(effect.text.indexOf('### 3. Outcome'))
    // The judge not run, or no verified record: withheld.
    expect(analyzeSimRun(effect.data, { integrity: { ok: true, detail: 'fixture' }, mainPerArm: 12 }).outcome!.verdict).toBe('withheld (judge: not run)')
    expect(analyzeSimRun(effect.data, { mainPerArm: 12, judge: effect.judge }).outcome!.verdict).toStartWith('withheld (frozen code and spec: not computable')

    // A null: both arms deliver 8 facts of the brief, each in its own seeded order (36 pairs); the 90% intervals of the
    // primary and of versions (i) and (ii) inside +-2, and the anchor confirmed: "no effect of 2 points or more".
    const flat = (await plant({ id: 'e20f1a00-0000-4000-8000-000000000000', onPlan: 'brief', perArm: 36 }))
    const f = flat.report.outcome!
    expect(f.primary.mean).toBeCloseTo(flat.expected, 9)
    expect(f.primary.lo90).toBeGreaterThanOrEqual(-2)
    expect(f.primary.hi90).toBeLessThanOrEqual(2)
    expect(f.anchorCheck.lo90).toBeGreaterThan(0)
    expect(f.verdict).toBe('no effect of 2 points or more')
    // N3: the rules that would have withheld a supported are listed on the null.
    expect(f.fired).toContain('sensitivity version (i) matcher-only: 95% lower bound ≤ 0')

    // Incompletion unbalanced (three on learners lost their last exam): the verdict is withheld, whatever the estimate.
    const lost = (await plant({ id: 'e40f1a00-0000-4000-8000-000000000000', onPlan: 'plan', drop: (arm, pair) => arm === 'on' && pair < 3 })).report
    expect(lost.checks.incompletionOk).toBe(false)
    expect(lost.outcome!.primary.pairs).toBe(9)
    expect(lost.outcome!.reading).toBe('supported')
    expect(lost.outcome!.verdict).toStartWith('withheld (incompletion balanced: failed')
  }, 180_000)
})
