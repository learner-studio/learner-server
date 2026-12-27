import { describe, expect, test } from 'bun:test'
import { metaDbWithClient, type MetaPgQueryFn } from '../lib/db-metadata/_shared.js'
import { EMBEDDING_DIMENSIONS, EMBEDDING_MODEL } from '../lib/learning/embedding.js'
import { reactiveVectorView } from '../lib/learning/learning-reactive-consolidation.js'
import { scoreSemanticVectors } from './learning-vector-turn-service.js'

/**
 * Grading and routing read chunk vectors from Learner's own `learning_semantic_vectors`. The real SQL of both readers
 * runs against a transaction-local TEMP copy of the table (pg_temp shadows public), so no shared row is read or
 * written. Vectors are synthetic unit vectors: no model is called.
 */
describe.skipIf(!process.env.TEST_DATABASE_URL)('grading reads chunk vectors from learning_semantic_vectors', () => {
  const unit = (...weights: number[]) => {
    const norm = Math.hypot(...weights)
    return Array.from({ length: EMBEDDING_DIMENSIONS }, (_, i) => (weights[i] ?? 0) / norm)
  }
  const rounded = <T extends { score: number }>(rows: T[]) => rows.map(row => ({ ...row, score: Math.round(row.score * 100) / 100 }))
  test('every chunk at or above the threshold is returned with its cosine; other chunks and other models are not', async () => {
    await metaDbWithClient(async client => {
      const q: MetaPgQueryFn = (text, params) => client.query(text, params)
      // The dev box's shared learner_test is migrated by a deploy, not by a lane; the clean database of the gate and CI has the table.
      if (!(await q("SELECT to_regclass('public.learning_semantic_vectors') AS t")).rows[0].t) return console.warn('skipped: this database has no learning_semantic_vectors (migration 0063)')
      await q('BEGIN')
      try {
      await q('CREATE TEMP TABLE learning_semantic_vectors (LIKE public.learning_semantic_vectors INCLUDING ALL) ON COMMIT DROP')
      const store = (chunkId: string, vector: number[], model = EMBEDDING_MODEL) =>
        q('INSERT INTO learning_semantic_vectors(chunk_id,embedding,model) VALUES($1,$2::vector,$3)', [chunkId, JSON.stringify(vector), model])
      await store('same', unit(1))
      await store('near', unit(4, 3))
      await store('far', unit(0, 1))
      await store('other-model', unit(1), 'another/model')

      expect(rounded(await scoreSemanticVectors(q, unit(1), 0.65)).sort((a, b) => a.chunk_id.localeCompare(b.chunk_id)))
        .toEqual([{ chunk_id: 'near', score: 0.8 }, { chunk_id: 'same', score: 1 }])

      const view = reactiveVectorView(q)
      expect([...await view.present(['same', 'far', 'other-model', 'absent'])].sort()).toEqual(['far', 'same'])
      const hits = await view.hits([{ id: 'first', vector: unit(1) }, { id: 'second', vector: unit(0, 1) }], ['same', 'near', 'far', 'other-model'], 0.65)
      expect(rounded(hits).sort((a, b) => `${a.concept_id}${a.chunk_id}`.localeCompare(`${b.concept_id}${b.chunk_id}`))).toEqual([
        { chunk_id: 'near', concept_id: 'first', score: 0.8 }, { chunk_id: 'same', concept_id: 'first', score: 1 },
        { chunk_id: 'far', concept_id: 'second', score: 1 },
      ])
      } finally { await q('ROLLBACK') }
    })
  })
})
