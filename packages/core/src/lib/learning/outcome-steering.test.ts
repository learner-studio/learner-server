import { describe, expect, test } from 'bun:test'

import { OUTCOME_STEERING_DIMENSIONS, canonicalizeEpisode, outcomeSteeringPrompt, parseOutcomeSteeringJudgment, type EpisodeTurn } from './outcome-steering.js'

const turn = (i: number): EpisodeTurn => ({ refId: `message-${i}`, role: i % 2 ? 'assistant' : 'user', occurredAt: new Date(Date.UTC(2026, 8, 4, 12, i)).toISOString(), sha256: `sha-${i}` })
const turns = [0, 1, 2, 3].map(turn)
const texts = new Map(turns.map((t, i) => [t.refId, `Synthetic text of turn ${i}: keep one parent and prove replay safety.`]))
const artifact = canonicalizeEpisode('learner', 'conversation', turns)
const answer = (evidence: { ref: string; quote: string }[]) => ({
  evaluatorVersion: 'outcome-steering-v2', overallStatus: 'judged',
  note: { attempted: { text: 'a', refs: ['m1'] }, ended: { text: 'b', refs: ['m4'] }, observation: { text: 'c', refs: ['m3'] } },
  dimensions: OUTCOME_STEERING_DIMENSIONS.map((dimension) => ({ dimension, status: 'judged', estimate: 0.5, confidence: 0.5, rationale: 'r', evidence })),
})

describe('episodes and steering judgments', () => {
  test('the same messages give the same artifact in any order, with references only; one exchange is not judgeable', () => {
    expect(canonicalizeEpisode('learner', 'conversation', [...turns].reverse())).toEqual(artifact)
    expect(JSON.stringify(artifact)).not.toContain('Synthetic')
    expect([artifact.judgeable, canonicalizeEpisode('learner', 'conversation', turns.slice(0, 2)).judgeable]).toEqual([true, false])
  })

  test('a judgment is stored by message id, and refused when a quote is not in the turn it cites or the turn is unknown', () => {
    const parsed = parseOutcomeSteeringJudgment(answer([{ ref: 'm3', quote: 'prove replay safety' }]), artifact, texts)
    expect(parsed.dimensions[0]!.evidence).toEqual([{ ref: 'message-2', quote: 'prove replay safety' }])
    expect(parsed.note!.ended.refs).toEqual(['message-3'])
    expect(() => parseOutcomeSteeringJudgment(answer([{ ref: 'm3', quote: 'never said' }]), artifact, texts)).toThrow('not in turn m3')
    expect(() => parseOutcomeSteeringJudgment(answer([{ ref: 'm9', quote: 'prove' }]), artifact, texts)).toThrow('unknown turn: m9')
  })

  test('a conversation past the budget keeps its opening and its end in the prompt', () => {
    const many = Array.from({ length: 400 }, (_, i) => turn(i))
    const prompt = outcomeSteeringPrompt(canonicalizeEpisode('learner', 'long', many), new Map(many.map((t) => [t.refId, 'x'.repeat(5_000)])))
    expect(prompt.length).toBeLessThan(260_000)
    expect(prompt).toContain('\nm1 | user')
    expect(prompt).toContain('\nm400 | assistant')
    expect(prompt).toMatch(/\[\d+ turns left out here\]/)
  })
})
