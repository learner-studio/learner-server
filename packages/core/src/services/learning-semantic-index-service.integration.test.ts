import { describe, expect, test } from 'bun:test'
import { createHash, randomUUID } from 'node:crypto'
import { getKysely, snakeQuery } from '../db.js'
import { LearningExposureService } from './learning-exposure-service.js'
import { LearningLosslessArchiveService } from './learning-lossless-archive-service.js'
import { CONTENT_FREE_REASON, LearningSemanticIndexService } from './learning-semantic-index-service.js'
import { archivePlaygroundTurn } from '../lib/learning/learning-playground-archive.js'
import { EMBEDDING_DIMENSIONS, EMBEDDING_MODEL } from '../lib/learning/embedding.js'
import { fixtureVocabulary } from '../lib/learning/embedding.fixture.js'

/**
 * The semantic index in Learner's own database, driven step by step as learningSemanticIndexWorkflow calls it
 * (freeze, chunk, embed until nothing is pending, finish). The model is a fake: a text's vector is its words hashed
 * into the model's dimensions and normalised, so texts sharing words are near each other. The tokenizer is the real
 * one over a fixture vocabulary.
 */
const fakeEmbedding = (text: string) => {
  const vector = new Array<number>(EMBEDDING_DIMENSIONS).fill(0)
  for (const word of text.toLowerCase().match(/[a-z0-9]+/g) ?? []) vector[createHash('sha256').update(word).digest().readUInt16BE(0) % EMBEDDING_DIMENSIONS]! += 1
  const norm = Math.hypot(...vector) || 1
  return vector.map(x => x / norm)
}

// The dev box's shared learner_test has no vector table until an admin creates the extension there (migration 0063).
const migrated = !!process.env.TEST_DATABASE_URL && !!(await snakeQuery<{ t: string | null }>("SELECT to_regclass('public.learning_semantic_vectors') AS t")).rows[0]!.t
if (process.env.TEST_DATABASE_URL && !migrated) console.warn('skipped: this database has no learning_semantic_vectors (migration 0063)')

describe.skipIf(!migrated)('semantic index in Learner\'s own database', () => {
  fixtureVocabulary(['learner', 'question'])
  let calls = 0, failNext = false
  const embed = async (texts: string[]) => {
    calls++
    if (failNext) { failNext = false; throw new Error('model call killed') }
    return texts.map(fakeEmbedding)
  }
  const service = async () => new LearningSemanticIndexService(await getKysely(), { enabled: true }, { embedPassages: embed, embedQueries: embed })
  const turn = async (conversationId: string, message: string, response: string) => {
    const kysely = await getKysely()
    await archivePlaygroundTurn(new LearningLosslessArchiveService(kysely), new LearningExposureService(kysely),
      { requestId: randomUUID(), conversationId, userId: `semantic-index-${conversationId}`, provider: 'codex', message, response, receivedAt: new Date().toISOString() })
  }
  /** One whole run, as the workflow makes it. */
  const run = async (index: LearningSemanticIndexService) => {
    const frozen = await index.freeze(randomUUID())
    const plan = await index.chunk(frozen.runId)
    for (const _ of plan.embedSteps) await index.embedBatch(frozen.runId)
    await index.finish(frozen.runId)
    return { ...frozen, embedSteps: plan.embedSteps.length }
  }
  const chunks = async (conversationId: string) => (await snakeQuery<{ status: string; error: string | null; vectors: number; model: string | null }>(`
    SELECT c.status,c.error,(SELECT count(*)::int FROM learning_semantic_vectors v WHERE v.chunk_id=c.chunk_id) AS vectors,
      (SELECT model FROM learning_semantic_vectors v WHERE v.chunk_id=c.chunk_id) AS model
    FROM learning_semantic_index_chunks c JOIN learning_semantic_index_messages m USING(message_id) WHERE m.conversation_id=$1 ORDER BY m.role DESC`, [conversationId])).rows

  test('a run embeds every chunk once, survives a model call that dies, and leaves a content-free chunk without a vector', async () => {
    const index = await service(), conversationId = randomUUID()
    await turn(conversationId, 'Fixture learner question about spaced repetition.', '…')
    const frozen = await index.freeze(randomUUID())
    const plan = await index.chunk(frozen.runId)
    expect(plan.embedSteps).toEqual([0])
    // The model call dies: nothing of the step is stored, and its chunks stay pending for the replay.
    failNext = true
    await expect(index.embedBatch(frozen.runId)).rejects.toThrow('model call killed')
    expect((await chunks(conversationId)).map(c => [c.status, c.vectors])).toEqual([['pending', 0], ['pending', 0]])
    await index.embedBatch(frozen.runId)
    const embedded = [{ status: 'indexed', error: null, vectors: 1, model: EMBEDDING_MODEL }, { status: 'empty', error: CONTENT_FREE_REASON, vectors: 0, model: null }]
    expect(await chunks(conversationId)).toEqual(embedded)
    // The step again, as after a kill between its commit and its checkpoint: no model call, nothing changes.
    const before = calls
    expect(await index.embedBatch(frozen.runId)).toMatchObject({ processed: 0, pending: 0, errors: 0 })
    expect(calls).toBe(before)
    expect(await chunks(conversationId)).toEqual(embedded)
    expect((await index.finish(frozen.runId)).model).toBe(EMBEDDING_MODEL)
  }, 120_000)

  test('a run rebuilds the vectors that are missing, and stores only its own work set as members', async () => {
    const index = await service(), conversations = [randomUUID(), randomUUID()]
    await turn(conversations[0]!, 'Fixture learner question one about interleaving.', 'Fixture answer one.')
    const first = await run(index)
    expect(await index.hasPendingChanges()).toBe(false)
    // The vector table as a cutover leaves it: chunks say indexed, no vector exists.
    await snakeQuery(`DELETE FROM learning_semantic_vectors WHERE chunk_id IN (SELECT c.chunk_id FROM learning_semantic_index_chunks c
      JOIN learning_semantic_index_messages m USING(message_id) WHERE m.conversation_id=$1)`, [conversations[0]])
    expect(await index.hasPendingChanges()).toBe(true)
    await turn(conversations[1]!, 'Fixture learner question two about retrieval practice.', 'Fixture answer two.')
    const second = await run(index)
    expect(second.runId).not.toBe(first.runId)
    for (const conversationId of conversations) expect((await chunks(conversationId)).map(c => [c.status, c.vectors])).toEqual([['indexed', 1], ['indexed', 1]])
    expect(await index.hasPendingChanges()).toBe(false)
    // The second run's members are the rebuilt turn and the new one, not the whole canonical set again.
    const members = (await snakeQuery<{ mine: number; members: number; canonical: number }>(`SELECT
      (SELECT count(*)::int FROM learning_semantic_index_members b JOIN learning_semantic_index_messages m USING(message_id)
        WHERE b.run_id=$1::uuid AND m.conversation_id=ANY($2)) AS mine,
      (SELECT count(*)::int FROM learning_semantic_index_members WHERE run_id=$1::uuid) AS members,
      (SELECT canonical_messages FROM learning_semantic_index_runs WHERE run_id=$1::uuid) AS canonical`, [second.runId, conversations])).rows[0]!
    expect(members.mine).toBe(4)
    expect(members.members).toBeLessThanOrEqual(members.canonical)
  }, 120_000)

  test('search fuses the nearest chunks with the messages that hold every query word, within a conversation and the current canonical set', async () => {
    const index = await service(), conversationId = randomUUID(), other = randomUUID()
    // Nearest by words shared with the query, but without "okapi"; the answer holds both query words among many others.
    await turn(conversationId, 'zymurgy zymurgy zymurgy fermentation', 'zymurgy okapi alpha beta gamma delta epsilon zeta eta theta iota kappa')
    await turn(other, 'zymurgy okapi', 'Unrelated answer.')
    await run(index)
    const hits = await index.search({ query: 'zymurgy okapi', conversationId })
    expect(hits.map(hit => [hit.role, hit.snippet.split(' ')[1]])).toEqual([['assistant', 'okapi'], ['user', 'zymurgy']])
    expect(hits.every(hit => hit.conversationId === conversationId && hit.score! > 0)).toBe(true)
    // Both legs name the answer: one sixty-first for its lexical rank, one sixty-second for its semantic rank.
    expect(hits[0]!.score).toBeCloseTo(1 / 61 + 1 / 62, 10)
    expect((await index.search({ query: 'zymurgy okapi', limit: 1 }))[0]).toMatchObject({ conversationId: other, role: 'user', snippet: 'zymurgy okapi' })
    // A message that is no longer the current canonical version is not searched.
    await snakeQuery(`UPDATE learning_semantic_index_messages SET current_canonical=false WHERE conversation_id=$1 AND role='assistant'`, [conversationId])
    expect((await index.search({ query: 'zymurgy okapi', conversationId })).map(hit => hit.role)).toEqual(['user'])
    await snakeQuery(`UPDATE learning_semantic_index_messages SET current_canonical=true WHERE conversation_id=$1`, [conversationId])
  }, 120_000)
})
