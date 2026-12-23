import { describe, expect, test } from 'bun:test'
import { createHash, randomUUID } from 'node:crypto'
import { sql } from 'kysely'
import { getKysely, snakeQuery } from '../db.js'
import { LearningConceptAssessmentService } from './learning-concept-assessment.js'
import { LearningCurriculumStore } from './learning-curriculum-store.js'
import { LearningExposureService } from './learning-exposure-service.js'
import { LearningLosslessArchiveService } from './learning-lossless-archive-service.js'
import { LearningVectorTurnService } from './learning-vector-turn-service.js'
import { archivePlaygroundTurn } from '../lib/learning/learning-playground-archive.js'
import { LearningExposureObservation } from '../lib/learning/learning-exposure-schemas.js'
import { canonicalSemanticMessage } from '../lib/learning/learning-semantic-index.js'
import { VectorTurnConfig, reconstructVectorTurns, vectorRunMetadata, type VectorMessage } from '../lib/learning/learning-vector-turns.js'
import { LIVE_INCREMENTAL_VARIANT } from '../lib/learning/learning-live-incremental-variant.js'
import { COMPUTER_SCIENCE } from '../functions/learning/computer-science-seed.js'
import { frozenRun } from '../lib/learning/learning-vector-part-input.js'

/**
 * A live vector-turn pass stores message REFERENCES, not text (2026-11-13: ~1.1 MB of copied text per pass, 2.9 GB/day).
 * A pass runs twice through the service, step by step as learningVectorTurnWorkflow calls it: once as this code stores
 * it, once as the previous code stored it (whole messages, a pass in flight across the deploy). Both must hand the model
 * the same input, so the second is reused as `unchanged` with one paid call in all. Selection (embeddings, vector bank)
 * and the model are stubbed; the messages are real canonical rows. Every text is synthetic.
 */
describe.skipIf(!process.env.TEST_DATABASE_URL)('vector-turn pass stores message references; the graded text is immutable (learner_test)', () => {
  test('a new pass row carries no text, and grades exactly what a whole-message pass grades', async () => {
    const kysely = await getKysely()
    const llm = {} as { callLLMWithStructuredOutput: () => Promise<unknown> }
    const curricula = new LearningCurriculumStore(kysely)
    const assessments = new LearningConceptAssessmentService(curricula, llm as never)
    const vectorTurns = new LearningVectorTurnService(kysely, assessments, curricula)
    const userId = `vte-${randomUUID()}`, conversationId = randomUUID()
    const words = [`synthetic question ${randomUUID()}`, `synthetic answer ${randomUUID()}`, `synthetic follow-up ${randomUUID()}`, `synthetic reply ${randomUUID()}`]
    // Canonical rows exactly as indexing writes them (learning-semantic-index-service freeze), status indexed.
    const archive = new LearningLosslessArchiveService(kysely), exposure = new LearningExposureService(kysely)
    for (const [i, at] of ['2026-10-01T12:00:00.000Z', '2026-10-01T12:05:00.000Z'].entries()) {
      const turn = await archivePlaygroundTurn(archive, exposure, { requestId: randomUUID(), conversationId, userId, provider: 'codex', message: words[2 * i]!, response: words[2 * i + 1]!, receivedAt: at })
      for (const id of turn.observationIds) {
        const raw = (await sql<{ payload: unknown }>`SELECT payload FROM learning_exposure_observations WHERE observation_id=${id}::uuid`.execute(kysely)).rows[0]!
        const observation = LearningExposureObservation.parse(raw.payload), m = canonicalSemanticMessage(observation, turn.rawVersionId)
        await sql`INSERT INTO learning_semantic_index_messages(message_id,observation_id,logical_message_key,raw_version_id,conversation_id,role,observed_at,payload,source_text,source_sha256,parts,media_count,status)
          VALUES(${m.messageId},${m.observationId}::uuid,${m.logicalMessageKey},${m.rawVersionId}::uuid,${m.conversationId},${m.role},${m.observedAt}::timestamptz,${JSON.stringify(observation)}::text::jsonb,
            ${m.text},${m.sourceSha256},${JSON.stringify(m.parts)}::text::jsonb,0,'indexed')`.execute(kysely)
      }
    }
    await curricula.syncSeed(COMPUTER_SCIENCE)
    const conceptId = COMPUTER_SCIENCE.concepts[0]!.id
    const concept = await assessments.concept(conceptId)
    const config = VectorTurnConfig.parse({ purpose: 'live', selection: 'all', incremental: true, concurrency: 1, conceptIds: [conceptId], datasetTag: 'live', priorMode: 'cold' })
    // What evidence selection returns (its vector search stubbed): the previous code stored this object whole.
    const select = async (runId: string) => {
      const messages = (await sql<VectorMessage>`SELECT message_id AS id,conversation_id AS "conversationId",role,source_text AS text,
        observed_at::text AS "occurredAt",logical_message_key AS "logicalKey",payload->>'authorship' AS authorship,payload->'correlation' AS correlation,
        COALESCE((payload->'correlation'->>'sourceOrder')::float8,0) AS "sourceOrder",raw_version_id::text AS "sourceVersion"
        FROM learning_semantic_index_messages WHERE conversation_id=${conversationId} ORDER BY observed_at`.execute(kysely)).rows
      // The native-chain anchor selection adds to a reply: it is not in the stored payload.
      for (const [i, m] of messages.entries()) if (m.role === 'assistant') m.correlation = { ...m.correlation, parentLogicalMessageKey: messages[i - 1]!.logicalKey }
      const turns = reconstructVectorTurns(messages)
      const parts = [messages.map((m) => m.id)]
      return { messages, batches: [[{ conceptId, part: 0 }]], counts: { messages: messages.length, chunks: messages.length, turns: turns.length, unpaired: 0 },
        metadata: vectorRunMetadata(runId, config, 'fixture', LIVE_INCREMENTAL_VARIANT.revision),
        selections: [{ concept, matchingChunks: 4, matchingMessages: 4, matchingTurns: turns.length, bankMatchingUnits: 4, exhaustive: true, turns, parts, covered: [], context: [] }] }
    }
    vectorTurns.selectEvidence = (_config: unknown, _user: string, runId: string) => select(runId)
    let paid = 0
    llm.callLLMWithStructuredOutput = async () => {
      paid++
      return [{ conceptId, nodeVersion: (await sql<{ v: string }>`SELECT node_version AS v FROM learning_concept_assessment_runs WHERE user_id=${userId} LIMIT 1`.execute(kysely)).rows[0]!.v,
        understandingPercent: 40, confidence: 'medium', demonstrated: [], gaps: [], nextCheck: 'Explain it.', needsReview: true }]
    }
    const pass = async (runId: string) => {
      // learningVectorTurnWorkflow's steps, in its order: prepare, one part per concept (prepare, grade), finish.
      await vectorTurns.prepare(runId)
      await assessments.execute((await vectorTurns.preparePart(runId, conceptId, 0)).runId)
      await vectorTurns.finish(runId)
      const row = (await sql<{ runId: string; conceptId: string; inputHash: string; snapshot: Parameters<typeof frozenRun>[1]['snapshot']; status: string; assessment: unknown }>`SELECT r.run_id,r.concept_id,r.input_hash,
        r.snapshot,t.receipt->>'status' AS status,t.receipt->'assessment' AS assessment FROM learning_vector_turn_assessments a
        JOIN learning_concept_assessment_runs r USING(run_id) JOIN learning_concept_assessment_receipts t USING(run_id) WHERE a.experiment_id=${runId}::uuid`.execute(kysely)).rows[0]!
      // A live run stores no text: the prompt and evidence it was graded with are rebuilt from the pass.
      const graded = await frozenRun(snakeQuery as never, { concept_id: row.conceptId, input_hash: row.inputHash, snapshot: row.snapshot })
      return { runId: row.runId, inputHash: row.inputHash, prompt: graded.prompt, evidence: graded.evidence, status: row.status, assessment: row.assessment }
    }
    const stored = async (runId: string) => (await sql<{ text: string; bytes: number; messages: Array<Record<string, unknown>> }>`SELECT snapshot::text AS text,
      pg_column_size(snapshot) AS bytes,snapshot->'messages' AS messages FROM learning_vector_turn_experiments WHERE run_id=${runId}::uuid`.execute(kysely)).rows[0]!

    // This code: the pass row names each message by id and version; the only extra field is the reply's anchor.
    const fresh = randomUUID()
    await vectorTurns.create(fresh, userId, config)
    const graded = await pass(fresh)
    const row = await stored(fresh)
    for (const w of words) expect(row.text).not.toContain(w)
    expect(row.messages.map((m) => Object.keys(m).sort().join())).toEqual(['id,sourceVersion', 'id,parentLogicalMessageKey,sourceVersion', 'id,sourceVersion', 'id,parentLogicalMessageKey,sourceVersion'])
    console.log(`[vte] new-format pass row: ${row.bytes} bytes for ${row.messages.length} messages`)
    // The model saw the full canonical text, re-read from the rows the references name.
    expect(graded.evidence).toEqual((await select(fresh)).messages)
    expect(graded.status).toBe('completed')
    // The graded run stores references and its prompt's digest, no text; its prompt is rebuilt from them.
    const run = (await snakeQuery<{ text: string; has_prompt: boolean; digest: string }>(`SELECT snapshot::text AS text, snapshot ? 'prompt' AS has_prompt,
      snapshot->>'promptSha256' AS digest FROM learning_concept_assessment_runs WHERE run_id=$1`, [graded.runId])).rows[0]!
    expect(run.has_prompt).toBe(false)
    for (const w of words) expect(run.text).not.toContain(w)
    const rebuilt = await assessments.run(graded.runId)
    expect(createHash('sha256').update(rebuilt.prompt).digest('hex')).toBe(run.digest)
    // A worker killed after the part's run was written but before its link: the replay re-reads the same inputs.
    const link = (await sql<{ runId: string }>`DELETE FROM learning_vector_turn_assessments WHERE experiment_id=${fresh}::uuid RETURNING run_id AS "runId"`.execute(kysely)).rows[0]!
    expect(await vectorTurns.preparePart(fresh, conceptId, 0)).toEqual({ runId: link.runId })

    // The previous code's row (whole messages): same model input, so it is reused with no second paid call.
    const whole = randomUUID()
    await vectorTurns.create(whole, userId, config)
    const before = await select(whole)
    await sql`UPDATE learning_vector_turn_experiments SET snapshot=${JSON.stringify(before)}::text::jsonb,status='running' WHERE run_id=${whole}::uuid`.execute(kysely)
    const reused = await pass(whole)
    console.log(`[vte] whole-message pass row: ${(await stored(whole)).bytes} bytes`)
    expect({ inputHash: reused.inputHash, prompt: reused.prompt, evidence: reused.evidence }).toEqual({ inputHash: graded.inputHash, prompt: graded.prompt, evidence: graded.evidence })
    expect([reused.status, paid]).toEqual(['unchanged', 1])
    expect(reused.assessment).toEqual(graded.assessment)

    // A reference whose version no longer matches its row is refused, never graded on other text.
    const moved = randomUUID()
    await vectorTurns.create(moved, userId, config)
    await vectorTurns.prepare(moved)
    await sql`UPDATE learning_vector_turn_experiments SET snapshot=jsonb_set(snapshot,'{messages,0,sourceVersion}','"00000000-0000-0000-0000-000000000000"') WHERE run_id=${moved}::uuid`.execute(kysely)
    await expect(vectorTurns.preparePart(moved, conceptId, 0)).rejects.toThrow('missing from the immutable snapshot')

    // The text a run was graded on cannot change: every column the prompt is rebuilt from is immutable by trigger, and
    // indexing's own columns stay free. A row changed anyway (a replica session, as the historical cleanup runs) is
    // refused, never regraded on other text.
    const first = (await snakeQuery<{ id: string }>('SELECT message_id AS id FROM learning_semantic_index_messages WHERE conversation_id=$1 ORDER BY observed_at LIMIT 1', [conversationId])).rows[0]!.id
    for (const change of [`source_text='Synthetic tampered text'`, `message_id=message_id||'x'`, `conversation_id=conversation_id||'x'`, `role=CASE role WHEN 'user' THEN 'assistant' ELSE 'user' END`,
      `observed_at=observed_at+interval '1 second'`, `logical_message_key=logical_message_key||'x'`, `payload=jsonb_set(payload,'{correlation,sourceOrder}','7')`, `raw_version_id=gen_random_uuid()`])
      await expect(sql`UPDATE learning_semantic_index_messages SET ${sql.raw(change)} WHERE message_id=${first}`.execute(kysely)).rejects.toThrow('is immutable')
    expect((await sql`UPDATE learning_semantic_index_messages SET status='indexed',error=NULL,indexed_at=now() WHERE message_id=${first}`.execute(kysely)).numAffectedRows).toBe(1n)
    await expect(sql`DELETE FROM learning_semantic_index_messages WHERE message_id=${first}`.execute(kysely)).rejects.toThrow('is immutable')
    const replica = (text: string) => kysely.transaction().execute(async (trx) => {
      await sql`SET LOCAL session_replication_role = replica`.execute(trx)
      await sql`UPDATE learning_semantic_index_messages SET source_text=${text} WHERE message_id=${first}`.execute(trx)
    })
    await replica('Synthetic tampered text')
    await expect(assessments.run(graded.runId)).rejects.toThrow('differs from the one this run froze')
    await replica(words[0]!)
    // The CLI e2e fixture cleanup may still delete the messages its run row lists (source_path is unique: one per run).
    const last = (await snakeQuery<{ id: string }>('SELECT message_id AS id FROM learning_semantic_index_messages WHERE conversation_id=$1 ORDER BY observed_at DESC LIMIT 1', [conversationId])).rows[0]!.id
    const e2eRun = randomUUID(), digest = createHash('sha256').update('fixture').digest('hex')
    await snakeQuery(`INSERT INTO learning_cli_vector_e2e_runs(run_id,provider,model,session_id,marker_sha256,prompt_sha256,prompt_bytes,source_path,message_ids,status)
      VALUES($1,'claude','fixture',$1,$2,$2,1,$4,$3,'cleanup_pending')`, [e2eRun, digest, [last], `fixture-${e2eRun}`])
    expect((await sql`DELETE FROM learning_semantic_index_messages WHERE message_id=${last}`.execute(kysely)).numAffectedRows).toBe(1n)
  }, 180_000)
})
