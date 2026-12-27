import { sql, type Kysely } from 'kysely'
import type { DB } from '../db/db.types.js'
import { LearningExposureService, canonicalIndexManifestQuery } from './learning-exposure-service.js'
import { LearningExposureObservation } from '../lib/learning/learning-exposure-schemas.js'
import { EMBEDDING_DIMENSIONS, EMBEDDING_MODEL, embedPassages, embedQueries } from '../lib/learning/embedding.js'
import {
  canonicalSemanticMessage, LearningIndexStatus,
  LearningSemanticHit, LearningSemanticHydration, LearningSemanticSource,
  semanticHash, tokenizeSemanticTexts,
} from '../lib/learning/learning-semantic-index.js'
import { z } from 'zod'

type IndexConfig = { enabled: boolean; scheduleEnabled?: boolean }
type Embed = (texts: string[]) => Promise<number[][]>
/** The model calls, replaceable in tests: passages and queries embed differently (BGE's query instruction). */
type IndexModel = { embedPassages: Embed; embedQueries: Embed }
type SourceRow = z.infer<typeof LearningSemanticSource>
type ChunkRow = SourceRow & { chunkId: string; startOffset: number; endOffset: number; contentSha256: string }
/** Recorded on a chunk with no letter or digit (a `.”` or `{}` tail of a split message): it is not embedded and is outside every coverage guard. */
export const CONTENT_FREE_REASON = 'No embeddable content (no letter or digit)'
export const isContentFree = (text: string) => !/[\p{L}\p{N}]/u.test(text)
/** Texts per model call, and model calls per workflow step: a step is replayed whole after a kill, so it stays small. */
const EMBED_BATCH = 32
const EMBED_STEP_BATCHES = 8
/** Candidates each search leg contributes, the most recent matching messages the lexical leg ranks, and the reciprocal rank constant. */
const LEG_CANDIDATES = 50
const LEXICAL_MATCHES = 500
const RRF_K = 60
/** Message states no index run acts on again: retry only resets 'error'. */
const SETTLED = ['indexed', 'empty', 'media_only', 'unsupported']
const iso = (date: Date | string | null) => date ? new Date(date).toISOString() : null
const ELIGIBLE = sql`m.current_canonical AND m.status='indexed' AND c.status='indexed'`
/** Migration 0055's expression, repeated exactly so the GIN index answers it. */
const MESSAGE_TSV = sql`to_tsvector('english'::regconfig,translate(left(m.source_text,100000),'-',' '))`
/** pgvector's text form; refuses anything but one finite vector of the model's size per text. */
function vectorLiterals(vectors: number[][], count: number) {
  if (vectors.length !== count || vectors.some(v => v.length !== EMBEDDING_DIMENSIONS || v.some(x => !Number.isFinite(x)))) {
    throw new Error(`Embedding returned ${vectors.length} vectors for ${count} texts, or one that is not ${EMBEDDING_DIMENSIONS} finite numbers`)
  }
  return vectors.map(v => `[${v.join(',')}]`)
}

/** PostgreSQL canonical observations are authoritative. The semantic index is derived from them in the same
 * database: source slices embedded by Learner's own model into learning_semantic_vectors, one vector per chunk.
 * PostgreSQL advisory locks / snapshot isolation make index manifests atomic. */
export class LearningSemanticIndexService {
  readonly implementationVersion = 2
  constructor(private readonly kysely: Kysely<DB>, private readonly config: IndexConfig,
    private readonly model: IndexModel = { embedPassages, embedQueries }) {}
  get scheduleEnabled() { return this.config.enabled && this.config.scheduleEnabled === true }
  assertEnabled() { if (!this.config.enabled) throw new Error('Learning semantic index is disabled') }
  async withStartLock<T>(start: () => Promise<T>): Promise<T> {
    return this.kysely.transaction().execute(async trx => {
      await sql`SELECT pg_advisory_xact_lock(hashtext('learning-semantic-index-start-v1'))`.execute(trx)
      return start()
    })
  }
  async hasPendingChanges() {
    const current = await sql<{ rawCount: string; frozenCount: number | null; scope: string | null; pending: boolean }>`SELECT
      (SELECT count(*) FROM learning_exposure_observations) AS "rawCount",
      (SELECT raw_observations FROM learning_semantic_index_runs ORDER BY frozen_at DESC LIMIT 1) AS "frozenCount",
      (SELECT scope FROM learning_semantic_index_runs ORDER BY frozen_at DESC LIMIT 1) AS scope,
      EXISTS(SELECT 1 FROM learning_semantic_index_messages WHERE current_canonical AND status IN ('pending','chunked'))
        OR EXISTS(SELECT 1 FROM learning_semantic_index_chunks c JOIN learning_semantic_index_messages m USING(message_id)
          WHERE m.current_canonical AND ${this.unembedded}) AS pending`.execute(this.kysely)
    const value = current.rows[0]!
    if (value.pending || value.scope !== 'all-queryable') return true
    if (Number(value.rawCount) === value.frozenCount) return false
    // Observation count includes tools, retries, hidden records and forked
    // copies. Compare canonical identities against the same manifest a freeze
    // writes before scheduling expensive payload hydration or a frozen
    // manifest; no frozen receipt is mutated as a cursor.
    const changed = await sql<{ changed: boolean }>`WITH canonical AS (
      SELECT id AS observation_id FROM (${canonicalIndexManifestQuery}) manifest
    ), indexed AS (
      SELECT observation_id FROM learning_semantic_index_messages WHERE current_canonical
    ) SELECT EXISTS(SELECT observation_id FROM canonical EXCEPT SELECT observation_id FROM indexed)
      OR EXISTS(SELECT observation_id FROM indexed EXCEPT SELECT observation_id FROM canonical) AS changed`.execute(this.kysely)
    return changed.rows[0]!.changed
  }
  /** An indexed chunk with no vector of the current model: after a cutover, a model change or a lost table. The next run embeds it again. */
  private get unembedded() {
    return sql`c.status='indexed' AND NOT EXISTS(SELECT 1 FROM learning_semantic_vectors v WHERE v.chunk_id=c.chunk_id AND v.model=${EMBEDDING_MODEL})`
  }

  async freeze(runId: string, maxMessages?: number) {
    this.assertEnabled()
    return this.kysely.transaction().setIsolationLevel('repeatable read').execute(async trx => {
      await sql`SELECT pg_advisory_xact_lock(hashtext('learning-semantic-index-freeze-v1'))`.execute(trx)
      const existing = await sql`SELECT run_id FROM learning_semantic_index_runs WHERE run_id=${runId}::uuid`.execute(trx)
      if (existing.rows.length) return { runId }
      const exposure = new LearningExposureService(trx)
      const ids: string[] = []
      // Observations are immutable. Reuse certified source rows rather than
      // rehydrating every historical transcript on each realtime notification.
      const knownRows=await sql<{observationId:string;messageId:string;rawVersionId:string}>`SELECT observation_id AS "observationId",message_id AS "messageId",raw_version_id AS "rawVersionId" FROM learning_semantic_index_messages`.execute(trx)
      const known=new Map(knownRows.rows.map(row=>[row.observationId,row]))
      const manifest=await exposure.canonicalIndexManifest()
        for (const item of manifest.slice(0,maxMessages)) {
          const cached=known.get(item.id)
          if(cached?.rawVersionId===item.rawVersionId) {ids.push(cached.messageId);continue}
          const raw = await sql<{ payload: unknown }>`SELECT payload FROM learning_exposure_observations
            WHERE observation_id=${item.id}::uuid`.execute(trx)
          const observation = LearningExposureObservation.parse(raw.rows[0]?.payload)
          const message = canonicalSemanticMessage(observation, item.rawVersionId)
          const status = message.unsupported ? 'unsupported' : message.text.trim() ? 'pending' : message.mediaCount ? 'media_only' : 'empty'
          await sql`INSERT INTO learning_semantic_index_messages
            (message_id,observation_id,logical_message_key,raw_version_id,conversation_id,role,observed_at,
              payload,source_text,source_sha256,parts,media_count,status)
            VALUES(${message.messageId},${message.observationId}::uuid,${message.logicalMessageKey},${message.rawVersionId}::uuid,
              ${message.conversationId},${message.role},${message.observedAt}::timestamptz,${JSON.stringify(observation)}::text::jsonb,
              ${message.text},${message.sourceSha256},${JSON.stringify(message.parts)}::text::jsonb,${message.mediaCount},${status})
            ON CONFLICT(message_id) DO NOTHING`.execute(trx)
          ids.push(message.messageId)
        }
      const raw = await exposure.status()
      const watermark = semanticHash(ids.slice().sort().join('\n'))
      const previous = await sql<{ runId: string }>`SELECT run_id AS "runId" FROM learning_semantic_index_runs
        WHERE watermark=${watermark} AND status='completed' AND scope=${maxMessages ? 'bounded-pilot' : 'all-queryable'}
        ORDER BY frozen_at DESC LIMIT 1`.execute(trx)
      // The rebuild path: every indexed chunk of this manifest without a current vector goes back to the work set.
      // After a cutover that is every chunk; on a healthy index it is none and the run costs one anti-join.
      const requeued = await sql<{ chunks: string }>`WITH stale AS (
          UPDATE learning_semantic_index_chunks c SET status='pending',error=NULL,indexed_at=NULL
          WHERE c.message_id=ANY(${ids}::text[]) AND ${this.unembedded} RETURNING c.message_id
        ), reopened AS (
          UPDATE learning_semantic_index_messages SET status='chunked',indexed_at=NULL
          WHERE status='indexed' AND message_id IN (SELECT message_id FROM stale)
        ) SELECT count(*) AS chunks FROM stale`.execute(trx)
      if (previous.rows[0] && !Number(requeued.rows[0]!.chunks)) return { runId: previous.rows[0].runId }
      await sql`INSERT INTO learning_semantic_index_runs(run_id,watermark,scope,canonical_messages,raw_observations)
        VALUES(${runId}::uuid,${watermark},${maxMessages ? 'bounded-pilot' : 'all-queryable'},${ids.length},${raw.observations})`.execute(trx)
      // Members are the run's WORK SET: frozen ids not yet settled. Every member reader (chunk, embed,
      // batch status) filters to pending/chunked/error, and a settled status never reverts, so storing the full
      // ~58k membership per run (180 M rows by 2026-11-13) bought nothing. The watermark still covers every id.
      await sql`INSERT INTO learning_semantic_index_members(run_id,message_id) SELECT ${runId}::uuid,message_id
        FROM learning_semantic_index_messages WHERE message_id=ANY(${ids}::text[]) AND status NOT IN (${sql.join(SETTLED)})`.execute(trx)
      if (!maxMessages) await sql`UPDATE learning_semantic_index_messages SET current_canonical=NOT current_canonical
        WHERE current_canonical<>(message_id=ANY(${ids}::text[]))`.execute(trx)
      return { runId }
    })
  }

  async chunkBatch(runId: string) {
    this.assertEnabled()
    const selected = await sql<{ messageId: string; text: string; sourceSha256: string }>`
      SELECT m.message_id AS "messageId",m.source_text AS text,m.source_sha256 AS "sourceSha256"
      FROM learning_semantic_index_messages m JOIN learning_semantic_index_members member USING(message_id)
      WHERE member.run_id=${runId}::uuid AND m.status='pending' ORDER BY message_id LIMIT 16`.execute(this.kysely)
    const tokenizations = tokenizeSemanticTexts(selected.rows.map(message => message.text))
    for (const [index, message] of selected.rows.entries()) {
      try {
        if (semanticHash(message.text) !== message.sourceSha256) throw new Error('Canonical archive source hash mismatch')
        const tokenized = tokenizations[index]!
        await this.kysely.transaction().execute(async trx => {
          for (const [ordinal, chunk] of tokenized.chunks.entries()) {
            const contentSha256 = semanticHash(message.text.slice(chunk.startOffset, chunk.endOffset))
            const chunkId = semanticHash(`${message.messageId}:${ordinal}:${contentSha256}:${tokenized.tokenizerSha256}`)
            await sql`INSERT INTO learning_semantic_index_chunks
              (chunk_id,message_id,ordinal,start_offset,end_offset,token_count,tokenizer_sha256,content_sha256)
              VALUES(${chunkId},${message.messageId},${ordinal},${chunk.startOffset},${chunk.endOffset},
                ${chunk.tokenCount},${tokenized.tokenizerSha256},${contentSha256}) ON CONFLICT DO NOTHING`.execute(trx)
          }
          await sql`UPDATE learning_semantic_index_messages SET status='chunked',error=NULL
            WHERE message_id=${message.messageId} AND status='pending'`.execute(trx)
        })
      } catch (error) {
        await sql`UPDATE learning_semantic_index_messages SET status='error',error=${String(error).slice(0, 1000)}
          WHERE message_id=${message.messageId} AND status='pending'`.execute(this.kysely)
      }
    }
    return this.batchStatus(runId, selected.rows.length)
  }

  private async sourceChunks(chunkIds: string[]): Promise<ChunkRow[]> {
    const result = await sql<ChunkRow>`SELECT c.chunk_id AS "chunkId", c.start_offset AS "startOffset",c.end_offset AS "endOffset",
      c.content_sha256 AS "contentSha256", m.message_id AS "messageId",m.observation_id AS "observationId",
      m.logical_message_key AS "logicalMessageKey",m.raw_version_id AS "rawVersionId",m.conversation_id AS "conversationId",
      m.role,m.observed_at AS "observedAt",m.source_text AS text
      FROM learning_semantic_index_chunks c JOIN learning_semantic_index_messages m USING(message_id)
      WHERE c.chunk_id IN(SELECT value FROM jsonb_array_elements_text(${JSON.stringify(chunkIds)}::text::jsonb)) ORDER BY c.chunk_id`.execute(this.kysely)
    return result.rows.map(row => ({ ...row, observedAt: iso(row.observedAt)! }))
  }

  /** Chunks every pending message of the run, then says how many embed steps its pending chunks take. */
  async chunk(runId: string) {
    const pending = await sql<{ count: string }>`SELECT count(*) AS count FROM learning_semantic_index_messages m
      JOIN learning_semantic_index_members member USING(message_id) WHERE member.run_id=${runId}::uuid AND m.status='pending'`.execute(this.kysely)
    // Each chunk batch commits its own idempotent receipt. A replay after a
    // process failure resumes from the remaining pending message versions.
    for (let batch = 0; batch < Math.ceil(Number(pending.rows[0]?.count ?? 0) / 16); batch++) await this.chunkBatch(runId)
    const chunks = await sql<{ count: string }>`SELECT count(*) AS count FROM learning_semantic_index_chunks c
      JOIN learning_semantic_index_members member USING(message_id) WHERE member.run_id=${runId}::uuid AND c.status='pending'`.execute(this.kysely)
    return { runId, embedSteps: Array.from({ length: Math.ceil(Number(chunks.rows[0]?.count ?? 0) / (EMBED_BATCH * EMBED_STEP_BATCHES)) }, (_, i) => i) }
  }

  /**
   * One workflow step of embedding: up to EMBED_STEP_BATCHES model calls over the run's pending chunks, in chunk order.
   * Each call's vectors, chunk states and message states commit in one transaction, and the vector is keyed by its
   * chunk, so a step killed at any instant and run again leaves every chunk with exactly one vector. A failed model
   * call fails the step and leaves its chunks pending for the retry or the next run; nothing is marked failed for it.
   */
  async embedBatch(runId: string) {
    this.assertEnabled()
    let processed = 0
    for (let call = 0; call < EMBED_STEP_BATCHES; call++) {
      const pending = await sql<{ chunkId: string }>`SELECT c.chunk_id AS "chunkId" FROM learning_semantic_index_chunks c
        JOIN learning_semantic_index_members member USING(message_id)
        WHERE member.run_id=${runId}::uuid AND c.status='pending' ORDER BY c.chunk_id LIMIT ${EMBED_BATCH}`.execute(this.kysely)
      if (!pending.rows.length) break
      const chunks = (await this.sourceChunks(pending.rows.map(row => row.chunkId))).map(chunk => ({ ...chunk, slice: chunk.text.slice(chunk.startOffset, chunk.endOffset) }))
      const changed = chunks.filter(chunk => semanticHash(chunk.slice) !== chunk.contentSha256).map(chunk => chunk.chunkId)
      const empty = chunks.filter(chunk => !changed.includes(chunk.chunkId) && isContentFree(chunk.slice)).map(chunk => chunk.chunkId)
      const embeddable = chunks.filter(chunk => !changed.includes(chunk.chunkId) && !empty.includes(chunk.chunkId))
      const vectors = embeddable.length ? vectorLiterals(await this.model.embedPassages(embeddable.map(chunk => chunk.slice)), embeddable.length) : []
      await this.kysely.transaction().execute(async trx => {
        const embedded = embeddable.map(chunk => chunk.chunkId)
        if (embedded.length) await sql`INSERT INTO learning_semantic_vectors(chunk_id,embedding,model)
          SELECT chunk_id,embedding::vector,${EMBEDDING_MODEL} FROM unnest(${embedded}::text[],${vectors}::text[]) AS item(chunk_id,embedding)
          ON CONFLICT(chunk_id) DO UPDATE SET embedding=EXCLUDED.embedding,model=EXCLUDED.model,embedded_at=NOW()`.execute(trx)
        await sql`UPDATE learning_semantic_index_chunks c SET
          status=CASE WHEN c.chunk_id=ANY(${embedded}::text[]) THEN 'indexed' WHEN c.chunk_id=ANY(${empty}::text[]) THEN 'empty' ELSE 'error' END,
          error=CASE WHEN c.chunk_id=ANY(${embedded}::text[]) THEN NULL WHEN c.chunk_id=ANY(${empty}::text[]) THEN ${CONTENT_FREE_REASON} ELSE 'Canonical source slice differs from its chunk hash' END,
          indexed_at=CASE WHEN c.chunk_id=ANY(${embedded}::text[]) THEN NOW() END
          WHERE c.status='pending' AND c.chunk_id=ANY(${chunks.map(chunk => chunk.chunkId)}::text[])`.execute(trx)
        await sql`UPDATE learning_semantic_index_messages m SET
          status=CASE WHEN EXISTS(SELECT 1 FROM learning_semantic_index_chunks c WHERE c.message_id=m.message_id AND c.status='error') THEN 'error' ELSE 'indexed' END,
          indexed_at=NOW(),error=(SELECT min(c.error) FROM learning_semantic_index_chunks c WHERE c.message_id=m.message_id AND c.status='error')
          WHERE m.status IN ('chunked','error') AND m.message_id=ANY(${[...new Set(chunks.map(chunk => chunk.messageId))]}::text[])
          AND NOT EXISTS(SELECT 1 FROM learning_semantic_index_chunks c WHERE c.message_id=m.message_id AND c.status='pending')`.execute(trx)
      })
      processed += chunks.length
    }
    return this.batchStatus(runId, processed)
  }

  private async batchStatus(runId: string, processed: number) {
    const result = await sql<{ pending: string; errors: string }>`SELECT
      count(*) FILTER(WHERE m.status IN ('pending','chunked')) AS pending,count(*) FILTER(WHERE m.status='error') AS errors
      FROM learning_semantic_index_messages m JOIN learning_semantic_index_members member USING(message_id) WHERE member.run_id=${runId}::uuid`.execute(this.kysely)
    return { runId, processed, pending: Number(result.rows[0]?.pending ?? 0), errors: Number(result.rows[0]?.errors ?? 0) }
  }

  async finish(runId: string) {
    const result = await this.batchStatus(runId, 0)
    if (result.pending || result.errors) throw new Error('Index run still has unfinished or failed canonical messages; dirty generation remains unacknowledged')
    await sql`UPDATE learning_semantic_index_runs SET status=${result.errors ? 'errors' : 'completed'},finished_at=NOW()
      WHERE run_id=${runId}::uuid AND status='running'`.execute(this.kysely)
    return this.status()
  }

  async retryFailedChunks() {
    this.assertEnabled()
    // Explicit operator recovery only, under the shared start lock. Source bytes and stored vectors stay untouched.
    await this.kysely.transaction().execute(async trx=>{
      await sql`UPDATE learning_semantic_index_chunks c SET status='pending',error=NULL,indexed_at=NULL
        FROM learning_semantic_index_messages m WHERE m.message_id=c.message_id AND m.current_canonical AND m.status='error' AND c.status='error'`.execute(trx)
      await sql`UPDATE learning_semantic_index_messages SET status='chunked',error=NULL,indexed_at=NULL
        WHERE current_canonical AND status='error' AND EXISTS(SELECT 1 FROM learning_semantic_index_chunks c
          WHERE c.message_id=learning_semantic_index_messages.message_id AND c.status='pending')`.execute(trx)
      const unrepaired=await sql`SELECT 1 FROM learning_semantic_index_messages WHERE current_canonical AND status='error' LIMIT 1`.execute(trx)
      if(unrepaired.rows.length) throw new Error('Canonical source errors require source repair before resetting the index retry budget')
    })
  }
  async status() {
    const latest = await sql<{ runId: string; status: string; scope: string; watermark: string; canonicalMessages: number; rawObservations: number }>`
      SELECT r.run_id AS "runId",CASE WHEN r.status='running' AND w.status IN ('failed','cancelled','compensated','compensation_failed') THEN w.status ELSE r.status END AS status,
      r.scope,r.watermark,r.canonical_messages AS "canonicalMessages",r.raw_observations AS "rawObservations"
      FROM learning_semantic_index_runs r LEFT JOIN public.workflow_runs w ON w.workflow_run_id::text=r.run_id::text
      ORDER BY r.frozen_at DESC LIMIT 1`.execute(this.kysely)
    const counts = await sql<{ status: string; count: string }>`SELECT status,count(*) AS count FROM learning_semantic_index_messages
      WHERE current_canonical GROUP BY status`.execute(this.kysely)
    const chunks = await sql<{ count: string; latest: Date | null }>`SELECT count(*) AS count,max(c.indexed_at) AS latest
      FROM learning_semantic_index_chunks c JOIN learning_semantic_index_messages m USING(message_id)
      WHERE m.current_canonical AND m.status='indexed' AND c.status='indexed'`.execute(this.kysely)
    const count = (state: string) => Number(counts.rows.find(row => row.status === state)?.count ?? 0)
    const run = latest.rows[0]
    const latestIndexedAt = iso(chunks.rows[0]?.latest ?? null)
    return LearningIndexStatus.parse({ model: EMBEDDING_MODEL, enabled: this.config.enabled,
      scheduleEnabled: this.scheduleEnabled, watermark: semanticHash(`${run?.watermark ?? ''}:${count('indexed')}:${latestIndexedAt ?? ''}`),
      scope: run?.scope ?? 'all-queryable', canonicalMessages: counts.rows.reduce((sum, row) => sum + Number(row.count), 0), rawObservations: run?.rawObservations ?? 0,
      indexedMessages: count('indexed'), indexedChunks: Number(chunks.rows[0]?.count ?? 0),
      pendingMessages: count('pending') + count('chunked'), emptyMessages: count('empty'), mediaOnlyMessages: count('media_only'),
      unsupportedMessages: count('unsupported'), errorMessages: count('error'), latestIndexedAt,
      activeRunId: run?.status === 'running' ? run.runId : null, runStatus: run?.status ?? null,
      limitations: ['Coverage is the frozen canonical queryable message projection, not every raw archive record.',
        'Media bytes remain in the lossless archive; this index embeds text only.',
        'Exposure and semantic similarity are not evidence of learner understanding.',
        'Offsets use UTF-16 code units in the full source text; text parts are joined with a newline and preserve original per-part offsets.'],
    })
  }

  /**
   * One query in Learner's database: the chunks nearest the query by cosine, fused by reciprocal rank with the
   * chunks of the messages whose text holds every word of it (the full-text index of migration 0055), over current
   * canonical indexed chunks, and one conversation when given. The lexical leg takes the most recent LEXICAL_MATCHES
   * matching messages and their nearest chunk each, so its cost is bounded however common the words are.
   * The nearest-neighbour scan is exact, with no index: over 85,000 chunks (the dev box's count, synthetic rows) the
   * whole query takes 100 to 170 ms with Postgres's default two parallel workers and 275 ms on one core, against the
   * hook's 1.8 s budget, and a conversation's chunks are reached through its own index in 3 ms (measured 2026-12-27).
   * An HNSW index earns its build time and its approximate answers past ~500,000 chunks.
   * `timeoutMs` covers the query embedding and the SQL together; the database cancels the statement at the deadline.
   */
  async search({ query, limit = 12, conversationId, timeoutMs = 30000 }: { query: string; limit?: number | undefined; conversationId?: string | undefined; timeoutMs?: number }) {
    this.assertEnabled()
    const deadline = Date.now() + timeoutMs
    const [embedding] = vectorLiterals(await this.model.embedQueries([query]), 1)
    const conversation = conversationId ?? null
    const rows = await this.kysely.transaction().execute(async trx => {
      await sql`SELECT set_config('statement_timeout',${String(Math.max(1, deadline - Date.now()))},true)`.execute(trx)
      return (await sql<ChunkRow & { score: number }>`WITH semantic AS (
          SELECT chunk_id,row_number() OVER (ORDER BY distance,chunk_id) AS rank FROM (
            SELECT v.chunk_id,v.embedding <=> ${embedding}::vector AS distance
            FROM learning_semantic_vectors v JOIN learning_semantic_index_chunks c USING(chunk_id) JOIN learning_semantic_index_messages m USING(message_id)
            WHERE ${ELIGIBLE} AND (${conversation}::text IS NULL OR m.conversation_id=${conversation})
            ORDER BY distance,v.chunk_id LIMIT ${LEG_CANDIDATES}) nearest
        ), matched AS (
          SELECT m.message_id FROM learning_semantic_index_messages m
          WHERE m.current_canonical AND m.status='indexed' AND (${conversation}::text IS NULL OR m.conversation_id=${conversation})
            AND ${MESSAGE_TSV} @@ plainto_tsquery('english'::regconfig,translate(${query},'-',' '))
          ORDER BY m.observed_at DESC,m.message_id LIMIT ${LEXICAL_MATCHES}
        ), nearest AS (
          SELECT DISTINCT ON (c.message_id) c.chunk_id,v.embedding <=> ${embedding}::vector AS distance
          FROM matched JOIN learning_semantic_index_chunks c USING(message_id) JOIN learning_semantic_vectors v USING(chunk_id)
          WHERE c.status='indexed' ORDER BY c.message_id,distance,c.chunk_id
        ), lexical AS (
          SELECT chunk_id,row_number() OVER (ORDER BY distance,chunk_id) AS rank FROM (SELECT * FROM nearest ORDER BY distance,chunk_id LIMIT ${LEG_CANDIDATES}) top
        ), fused AS (
          SELECT chunk_id,sum(1.0/(${RRF_K}+rank))::float8 AS score FROM (SELECT * FROM semantic UNION ALL SELECT * FROM lexical) legs
          GROUP BY chunk_id ORDER BY score DESC,chunk_id LIMIT ${Math.min(50, Math.max(1, limit))}
        ) SELECT c.chunk_id AS "chunkId",c.start_offset AS "startOffset",c.end_offset AS "endOffset",c.content_sha256 AS "contentSha256",
          m.message_id AS "messageId",m.observation_id AS "observationId",m.logical_message_key AS "logicalMessageKey",
          m.raw_version_id AS "rawVersionId",m.conversation_id AS "conversationId",m.role,m.observed_at AS "observedAt",m.source_text AS text,fused.score
        FROM fused JOIN learning_semantic_index_chunks c USING(chunk_id) JOIN learning_semantic_index_messages m USING(message_id)
        ORDER BY fused.score DESC,c.chunk_id`.execute(trx)).rows
    })
    return rows.map(row => LearningSemanticHit.parse({ ...row, observedAt: iso(row.observedAt)!, snippet: row.text.slice(row.startOffset, row.endOffset) }))
  }

  async hydrate({ chunkId }: { chunkId: string }) {
    const source = (await this.sourceChunks([chunkId]))[0]
    if (!source) throw new Error('Canonical source chunk not found')
    const neighbors = await sql<SourceRow>`SELECT message_id AS "messageId",observation_id AS "observationId",
      logical_message_key AS "logicalMessageKey",raw_version_id AS "rawVersionId",conversation_id AS "conversationId",role,observed_at AS "observedAt",source_text AS text
      FROM (
        (SELECT * FROM learning_semantic_index_messages WHERE current_canonical AND conversation_id=${source.conversationId}
          AND (observed_at,message_id)<(${source.observedAt}::timestamptz,${source.messageId}) ORDER BY observed_at DESC,message_id DESC LIMIT 2)
        UNION ALL
        (SELECT * FROM learning_semantic_index_messages WHERE current_canonical AND conversation_id=${source.conversationId}
          AND (observed_at,message_id)>(${source.observedAt}::timestamptz,${source.messageId}) ORDER BY observed_at,message_id LIMIT 2)
      ) neighbors ORDER BY observed_at,message_id`.execute(this.kysely)
    return LearningSemanticHydration.parse({ ...source, chunkText: source.text.slice(source.startOffset, source.endOffset),
      neighbors: neighbors.rows.map(row => ({ ...row, observedAt: iso(row.observedAt)! })).sort((a, b) => a.observedAt.localeCompare(b.observedAt)) })
  }
}
