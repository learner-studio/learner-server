import type { MetaPgQueryFn } from '../db-metadata/_shared.js'

/**
 * The two evidence legs beside cosine (docs/specs/memory-upgrade-plan.md, upgrade 3). Which messages a concept's
 * grading reads was decided by one signal, the embedding of `title\ndescription` at a threshold; a message cosine
 * misses could never be graded. These legs only route: the grader still has to find and quote the evidence itself.
 *
 *  - text: a learner message that contains the concept's title as a phrase (stemmed, stop words skipped). Titles of
 *    one word ("Label", "Array", "Heap": 134 of the 664 live concepts) are left to the other legs, because a
 *    common word matches everything.
 *  - tag: a learner message a live tag (`learner_evidence` or `misconception`) names for the concept.
 *
 * Both legs read learner messages only. An agent's reply repeats concept titles all day; routing on it would
 * regrade concepts whose human turns did not change.
 */

/** Part of the reactive revision (configureReactive): changing what routes re-routes every arrival. */
export const EVIDENCE_ROUTING_REVISION = 'hybrid-v1'

/** The indexed expression of db/postgres/0055, to the letter: the planner uses the index only for this text. Hyphens read as spaces on both sides. */
const EVIDENCE_TSV = `to_tsvector('english'::regconfig,translate(left(m.source_text,100000),'-',' '))`
/** A learner message grading may read: the rule selectEvidence and routeReactive already apply to cosine matches. */
const ELIGIBLE = `m.role='user' AND m.current_canonical AND m.status='indexed'
  AND NOT EXISTS(SELECT 1 FROM learning_cli_vector_e2e_runs f WHERE f.mastery_excluded AND m.conversation_id IN (f.session_id::text,'claude:'||f.session_id::text))`
/** Titles as phrase queries; a one-word title has no query (numnode counts operands and operators: a phrase has 3 or more). */
const TITLE_QUERIES = `SELECT id,query FROM (SELECT id,phraseto_tsquery('english'::regconfig,translate(title,'-',' ')) AS query
  FROM jsonb_to_recordset($1::text::jsonb) AS c(id text,title text)) q WHERE numnode(query)>=3`

export type EvidenceRoute = { concept_id: string; message_id: string }
type Concept = { id: string; title: string }

/**
 * Text leg. Over the whole archive it goes through the GIN index, one probe per title. For a few named messages
 * (routing's batch of arrivals) the index is no help, and the planner would recompute each message's vector once
 * per concept: there the vectors are built once, then matched.
 */
export async function textRoutes(q: MetaPgQueryFn, concepts: readonly Concept[], messageIds?: readonly string[]) {
  if (!concepts.length || messageIds?.length === 0) return []
  const titles = JSON.stringify(concepts.map(({ id, title }) => ({ id, title })))
  return (messageIds
    ? await q<EvidenceRoute>(`WITH queries AS MATERIALIZED (${TITLE_QUERIES}),
        arrivals AS MATERIALIZED (SELECT m.message_id,${EVIDENCE_TSV} AS tsv FROM learning_semantic_index_messages m WHERE m.message_id=ANY($2::text[]) AND ${ELIGIBLE})
        SELECT c.id AS concept_id,a.message_id FROM queries c JOIN arrivals a ON a.tsv @@ c.query`, [titles, [...messageIds]])
    : await q<EvidenceRoute>(`WITH queries AS MATERIALIZED (${TITLE_QUERIES})
        SELECT c.id AS concept_id,m.message_id FROM queries c JOIN learning_semantic_index_messages m ON ${EVIDENCE_TSV} @@ c.query WHERE ${ELIGIBLE}`, [titles])).rows
}

/**
 * Tag leg: `(concept, canonical message)` for each of the user's live tags ($1), within `scope` when given.
 *
 * A live turn has no pointer to its canonical message. It joins by the session and the text: the hook stores the
 * prompt verbatim (beginLiveTurn), the index stores a message's text parts joined and their sha256
 * (canonicalSemanticMessage), and for a typed prompt those are the same bytes. Verified 2026-12-27 on the dev box's
 * own hook traces and transcripts: every stored prompt that the transcript marks as typed by a human (75) hashed
 * equal; none differed by whitespace or wrapping. A prompt the transcript does not mark human (an SDK or agent-driven
 * session) has no canonical message at all, so its tag routes nothing. Claude conversations are keyed
 * `claude:<session>` when the transcript carries no session field (nativeConversationOf).
 * The same text twice in one session shares its tags: identical words are identical evidence.
 *
 * A blind probe's answer is not routed, by the rule of readRecentLiveFeedback: the probed concept's tag on the
 * turn right after the probe. Routing it would grade a concept because we asked about it.
 */
const tagRoutesSql = (scope = '') => `SELECT DISTINCT tag->>'conceptId' AS concept_id,m.message_id
  FROM learning_live_feedback_turns t
  CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(t.feedback->'matches')='array' THEN t.feedback->'matches' ELSE '[]'::jsonb END) AS tag
  JOIN learning_semantic_index_messages m ON m.conversation_id IN (t.session_id,'claude:'||t.session_id)
    AND m.source_sha256=encode(sha256(convert_to(t.message,'UTF8')),'hex')
  WHERE t.user_id=$1 AND tag->>'relationship' IN ('learner_evidence','misconception') ${scope}
    AND tag->>'conceptId' IS DISTINCT FROM (SELECT p.probe_concept_id FROM learning_live_feedback_turns p
      WHERE p.user_id=t.user_id AND p.session_id=t.session_id AND p.created_at<t.created_at ORDER BY p.created_at DESC LIMIT 1)
    AND ${ELIGIBLE}`

export async function tagRoutes(q: MetaPgQueryFn, userId: string, conceptIds: readonly string[]) {
  return conceptIds.length ? (await q<EvidenceRoute>(tagRoutesSql(`AND tag->>'conceptId'=ANY($2::text[])`), [userId, [...conceptIds]])).rows : []
}

/**
 * Tags that routing has not acted on: the message has a route receipt at `revision` that does not list the
 * concept. The agent submits a tag seconds to minutes after the prompt and the index picks the prompt up within
 * two minutes, so either can come first; routing a tag only when its message arrives would lose the late ones.
 * Bounded per pass; the rest come back on the next one.
 */
export async function unroutedTagRoutes(q: MetaPgQueryFn, userId: string, revision: string) {
  return (await q<EvidenceRoute>(`SELECT DISTINCT g.concept_id,g.message_id FROM (${tagRoutesSql()}) g
    JOIN learning_reactive_routes r ON r.user_id=$1 AND r.message_id=g.message_id AND r.revision=$2
    WHERE NOT COALESCE(r.matches->'conceptIds','[]'::jsonb) ? g.concept_id ORDER BY g.message_id,g.concept_id LIMIT 500`, [userId, revision])).rows
}
