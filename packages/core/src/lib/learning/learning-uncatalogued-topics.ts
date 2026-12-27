import { z } from 'zod'
import type { MetaPgQueryFn } from '../db-metadata/_shared.js'

/**
 * Curriculum candidates from topics outside the catalog (docs/specs/memory-upgrade-plan.md, upgrade 7). A submitted
 * turn may carry `uncatalogued: [{label, quote}]` in its feedback json. Once a week the labels of the last
 * TOPIC_WINDOW_DAYS days are grouped, first by normalized text and then by cosine between their embeddings, and each
 * learner's candidates are replaced with the result. Nothing here touches mastery.
 */
export const TOPIC_WINDOW_DAYS = 90
/** Labels embedded per learner, the most mentioned first. */
export const TOPIC_LABEL_LIMIT = 200
/** bge-small-en-v1.5 on short labels (measured 2026-12-27): rewordings of one topic score 0.92 and up, neighbouring topics 0.78 and below. */
export const TOPIC_MERGE_COSINE = 0.85

export const TopicLabel = z.object({ text: z.string(), label: z.string(), mentions: z.number().int(), lastSeenAt: z.string() })
export type TopicLabel = z.infer<typeof TopicLabel>
/** `readAt` is the database's time just before the labels were read: the write refuses a learner purged since. */
export const TopicOwners = z.object({ readAt: z.string(), owners: z.array(z.object({ userId: z.string(), labels: z.array(TopicLabel) })) })
export const TopicCandidate = z.object({ label: z.string(), labels: z.array(z.string()), mentions: z.number().int(), lastSeenAt: z.string() })
export type TopicCandidate = z.infer<typeof TopicCandidate>

/** Case, punctuation and spacing do not make a different topic. */
export const normalizeTopicLabel = (label: string) => label.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}+#]+/gu, ' ').trim()

/** Every learner's labels of the window, one entry per normalized text, with the spelling used most. A learner who has
 * candidates and no label left in the window is listed with none, so the write clears them. */
export async function collectTopicLabels(query: MetaPgQueryFn, userId: string | null, now = new Date()): Promise<z.infer<typeof TopicOwners>> {
  const readAt = (await query<{ at: Date }>('SELECT clock_timestamp() AS at')).rows[0]!.at.toISOString()
  const rows = (await query<{ user_id: string; label: string | null; submitted_at: Date }>(`
    SELECT t.user_id, u.label, t.submitted_at FROM learning_live_feedback_turns t, jsonb_to_recordset(t.feedback->'uncatalogued') AS u(label text)
      WHERE t.submitted_at >= $2::timestamptz - make_interval(days => $3) AND ($1::text IS NULL OR t.user_id=$1)
    UNION ALL SELECT user_id, NULL, updated_at FROM learning_topic_candidates WHERE ($1::text IS NULL OR user_id=$1)
    ORDER BY 1, 3, 2`, [userId, now.toISOString(), TOPIC_WINDOW_DAYS])).rows
  const owners = new Map<string, Map<string, { spellings: Map<string, number>; mentions: number; lastSeenAt: string }>>()
  for (const row of rows) {
    const labels = owners.get(row.user_id) ?? owners.set(row.user_id, new Map()).get(row.user_id)!
    const text = row.label === null ? '' : normalizeTopicLabel(row.label)
    if (!text) continue
    const entry = labels.get(text) ?? labels.set(text, { spellings: new Map(), mentions: 0, lastSeenAt: '' }).get(text)!
    entry.spellings.set(row.label!, (entry.spellings.get(row.label!) ?? 0) + 1)
    entry.mentions++
    entry.lastSeenAt = new Date(row.submitted_at).toISOString()
  }
  if (userId && !owners.has(userId)) owners.set(userId, new Map())
  return { readAt, owners: [...owners].map(([id, labels]) => ({ userId: id, labels: [...labels]
    .map(([text, e]) => ({ text, label: [...e.spellings].sort((a, b) => b[1] - a[1])[0]![0], mentions: e.mentions, lastSeenAt: e.lastSeenAt }))
    .sort((a, b) => b.mentions - a.mentions || a.text.localeCompare(b.text, 'en')).slice(0, TOPIC_LABEL_LIMIT) })) }
}

const cosine = (a: number[], b: number[]) => {
  let dot = 0, aa = 0, bb = 0
  for (let i = 0; i < a.length; i++) { dot += a[i]! * b[i]!; aa += a[i]! * a[i]!; bb += b[i]! * b[i]! }
  return dot / Math.sqrt(aa * bb)
}

/** `labels` most mentioned first, with their vectors: each joins the nearest earlier group whose first label it is
 * within `threshold` of, or starts one. A group is named by its first, most mentioned, label. */
export function groupTopicLabels(labels: TopicLabel[], vectors: number[][], threshold = TOPIC_MERGE_COSINE): TopicCandidate[] {
  const groups: Array<TopicCandidate & { vector: number[] }> = []
  for (const [i, label] of labels.entries()) {
    let nearest: (typeof groups)[number] | undefined
    let best = threshold
    for (const group of groups) { const score = cosine(group.vector, vectors[i]!); if (score >= best) { best = score; nearest = group } }
    if (!nearest) { groups.push({ label: label.label, labels: [label.label], mentions: label.mentions, lastSeenAt: label.lastSeenAt, vector: vectors[i]! }); continue }
    nearest.labels.push(label.label)
    nearest.mentions += label.mentions
    if (label.lastSeenAt > nearest.lastSeenAt) nearest.lastSeenAt = label.lastSeenAt
  }
  return groups.map(({ vector: _, ...candidate }) => candidate)
}

/** One statement puts a learner's candidates in place of the old ones, so a re-run of the step leaves the same rows.
 * Nothing is written for a learner whose data purge is running or was requested after the labels were read (`readAt`):
 * those labels are gone, and the purge has removed the candidates. */
export async function replaceTopicCandidates(query: MetaPgQueryFn, userId: string, candidates: TopicCandidate[], readAt: string) {
  await query(`WITH next AS (SELECT * FROM jsonb_to_recordset($2::text::jsonb) AS c(label text, labels jsonb, mentions integer, "lastSeenAt" timestamptz)),
    kept AS (INSERT INTO learning_topic_candidates(user_id,label,labels,mentions,last_seen_at) SELECT $1,label,labels,mentions,"lastSeenAt" FROM next
        WHERE NOT EXISTS (SELECT 1 FROM learning_user_data_purges p WHERE p.user_id=$1 AND (p.status='frozen' OR p.created_at >= $3::timestamptz))
      ON CONFLICT (user_id,label) DO UPDATE SET labels=EXCLUDED.labels,mentions=EXCLUDED.mentions,last_seen_at=EXCLUDED.last_seen_at,updated_at=now())
    DELETE FROM learning_topic_candidates WHERE user_id=$1 AND label NOT IN (SELECT label FROM next)`, [userId, JSON.stringify(candidates), readAt])
}

/** A learner's candidates, the most mentioned first, and the measure: how many turns of the window were submitted, and how many matched no concept. */
export async function listTopicCandidates(query: MetaPgQueryFn, userId: string, now = new Date()) {
  const candidates = (await query<{ label: string; labels: string[]; mentions: number; last_seen_at: Date }>(
    'SELECT label,labels,mentions,last_seen_at FROM learning_topic_candidates WHERE user_id=$1 ORDER BY mentions DESC,label', [userId])).rows
  const turns = (await query<{ submitted: number; zero: number }>(`SELECT count(*)::int AS submitted, (count(*) FILTER (WHERE jsonb_array_length(feedback->'matches')=0))::int AS zero
    FROM learning_live_feedback_turns WHERE user_id=$1 AND submitted_at >= $2::timestamptz - make_interval(days => $3)`, [userId, now.toISOString(), TOPIC_WINDOW_DAYS])).rows[0]!
  return { candidates: candidates.map((c) => ({ label: c.label, labels: c.labels, mentions: c.mentions, lastSeenAt: new Date(c.last_seen_at).toISOString() })),
    submittedTurns: turns.submitted, zeroMatchTurns: turns.zero }
}
