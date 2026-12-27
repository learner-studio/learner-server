import { createHash } from 'node:crypto'
import { INJECTION_WINDOW_TURNS, type GuidanceVariant, type LearningPolicySettings } from '@learner/contract/learning/learning-policy.js'
import type { MetaPgQueryFn } from '../db-metadata/_shared.js'
import type { ProbeDraw } from './learning-blind-probes.js'

/** Whether this turn may carry a teaching intervention. `recent` is the session's previous turns,
 * newest first, each true when that turn was injected. The rate is a ceiling, not a dice roll: at
 * most rate/20 injections in any 5 consecutive turns, so the realised rate matches the slider. */
export function injectionAllowed(recent:readonly boolean[],rate:number) {
  const quota=Math.round(rate*INJECTION_WINDOW_TURNS/100)
  return recent.slice(0,INJECTION_WINDOW_TURNS-1).filter(Boolean).length<quota
}

export const INJECTION_MODES=['quota','randomized'] as const
export type InjectionMode=(typeof INJECTION_MODES)[number]

/** A turn's draw for one purpose (`salt`): an integer 0-99 that is a pure function of the turn id,
 * so a replay draws the same number and anyone can recompute it. The first 7 hex digits (28 bits,
 * always a non-negative int in SQL) of md5("<salt>:<turnId>"), like the concept holdout. The id is
 * lowercased first: Postgres writes a uuid in lowercase, so the SQL twin hashes that form. */
export function turnDraw(salt:string,turnId:string):number {
  return parseInt(createHash('md5').update(`${salt}:${turnId.toLowerCase()}`).digest('hex').slice(0,7),16)%100
}
/** The same draw in SQL, for a column holding the turn id. */
export const turnDrawSql=(salt:string,column:string)=>`(('x' || substr(md5('${salt}:' || lower(${column}::text)), 1, 7))::bit(28)::int % 100)`

export const INJECTION_DRAW_SALT='learning-injection'
/** Randomized injection (docs/specs/randomized-injection.md): the coin for a turn worth teaching.
 * Heads with probability rate/100, independent of the session's earlier turns. */
export const injectionCoin=(turnId:string,rate:number):boolean=>turnDraw(INJECTION_DRAW_SALT,turnId)<rate

export const GUIDANCE_VARIANT_SALT='learning-guidance-variant'
/** The guidance variants a turn is assigned among (the policy's `guidanceVariants` and `guidanceVariantUnit`). */
export type GuidanceVariantPolicy=Pick<LearningPolicySettings,'guidanceVariants'|'guidanceVariantUnit'>
/** A policy that lists `profile` is drawn by session whatever its unit: a profile shown on some turns of a session
 * and not others would reach every later turn through the conversation. */
const bySession=(policy:GuidanceVariantPolicy)=>policy.guidanceVariantUnit==='session'||policy.guidanceVariants.some(variant=>variant.id==='profile')
/** The turn's guidance variant: its draw under GUIDANCE_VARIANT_SALT falls in one variant's share, the shares laid
 * end to end in the policy's order. With unit `session` the draw is made from the session id, so every turn of a
 * session gets the same variant. Pure, like the injection coin: a replay draws the same variant. */
export function drawGuidanceVariant(policy:GuidanceVariantPolicy,turn:{sessionId:string;turnId:string}):GuidanceVariant {
  const draw=turnDraw(GUIDANCE_VARIANT_SALT,bySession(policy)?turn.sessionId:turn.turnId)
  let upper=0
  return policy.guidanceVariants.find(variant=>draw<(upper+=variant.weight))?.id??policy.guidanceVariants.at(-1)!.id
}
/** The same assignment in SQL, for a row with `turn_id` and `session_id` columns. */
export function guidanceVariantSql(policy:GuidanceVariantPolicy):string {
  const draw=turnDrawSql(GUIDANCE_VARIANT_SALT,bySession(policy)?'session_id':'turn_id')
  let upper=0
  return `(CASE ${policy.guidanceVariants.map(variant=>`WHEN ${draw} < ${upper+=variant.weight} THEN '${variant.id}'`).join(' ')} ELSE '${policy.guidanceVariants.at(-1)!.id}' END)`
}

/** A turn's stored decision: null `injected` until it is made, null `context` on a not-injected turn. */
export type TurnDecision={injected:boolean;context:string|null;conceptIds:string[]}
export const TURN_DECISION_COLUMNS=`injected,guidance_context AS context,guidance_concept_ids AS "conceptIds"`

/** Decide, once, whether this live turn carries its teaching guidance (`context`). The decision, the
 * text and its targets are stored on the turn in the one statement that claims it, and that stored row
 * is what is returned: a replayed submission (a retry after a restart, a concurrent duplicate) gets the
 * first decision unchanged, never a recomputed one, and later turns count what was delivered.
 * Earlier turns of the session that never submitted feedback count as not injected. A delivered
 * spaced-repetition review is stored with the decision (none when the turn is not injected), so the
 * policy does not offer it again for 24 hours. The turn's blind-probe decision (`probe`, null when
 * probes are off) is stored whatever its outcome: the draw, the arm, both arms' candidate counts and
 * why nothing was delivered. `targets` are the teaching targets of the guidance; the ones delivered
 * are stored (none on a turn that is not injected), so what the agent was told to teach can be audited.
 *
 * `valuable` (there is something worth teaching) is the turn's ELIGIBILITY. Among eligible turns the
 * default mode is the quota above; with `randomized` it is the turn's coin, so injected and
 * not-injected eligible turns differ only by chance. Eligibility, the mode and the rate are stored
 * with the decision in both modes. `variant` is the guidance variant the caller drew for the turn
 * (`drawGuidanceVariant`) and built `context` under; it is stored with the decision, injected or not, so
 * the analysis can group both arms by it. */
export async function decideTurnInjection(query:MetaPgQueryFn,turn:{userId:string;sessionId:string;turnId:string},valuable:boolean,rate:number,reviewConceptId:string|null=null,randomized=false,probe:ProbeDraw|null=null,targets:readonly string[]=[],context:string|null=null,variant:GuidanceVariant|null=null):Promise<TurnDecision> {
  const mode:InjectionMode=randomized?'randomized':'quota'
  let injected=false
  if(valuable&&randomized) injected=injectionCoin(turn.turnId,rate)
  else if(valuable) {
    const recent=(await query<{injected:boolean}>(`SELECT COALESCE(p.injected,false) AS injected FROM learning_live_feedback_turns p, learning_live_feedback_turns t
      WHERE t.user_id=$1 AND t.session_id=$2 AND t.turn_id=$3 AND p.user_id=t.user_id AND p.session_id=t.session_id AND p.created_at<t.created_at
      ORDER BY p.created_at DESC LIMIT $4`,[turn.userId,turn.sessionId,turn.turnId,INJECTION_WINDOW_TURNS-1])).rows.map(row=>row.injected)
    injected=injectionAllowed(recent,rate)
  }
  // A probe is delivered only with the guidance; a not-injected turn keeps its draw, arm and counts.
  const decided=probe&&probe.outcome==='delivered'&&!injected?{...probe,outcome:'not_injected' as const,conceptId:null,conceptHops:null}:probe
  const stored=await query<TurnDecision>(`UPDATE learning_live_feedback_turns SET injected=$4,review_concept_id=CASE WHEN $4 THEN $5::text END,
    injection_eligible=$6,injection_mode=$7,injection_rate=$8,probe_concept_id=$9,
    probe_outcome=$10,probe_arm=$11,probe_held_out_candidates=$12,probe_taught_candidates=$13,probe_rate=$14,probe_hops=$15,probe_concept_hops=$16,guidance_concept_ids=CASE WHEN $4 THEN $17::text[] ELSE '{}'::text[] END,guidance_context=CASE WHEN $4 THEN $18::text END,guidance_variant=$19
    WHERE user_id=$1 AND session_id=$2 AND turn_id=$3 AND injected IS NULL RETURNING ${TURN_DECISION_COLUMNS}`,[turn.userId,turn.sessionId,turn.turnId,injected,reviewConceptId,valuable,mode,rate,
    decided?.conceptId??null,decided?.outcome??null,decided?.arm??null,decided?.heldOutCandidates??null,decided?.taughtCandidates??null,decided?.rate??null,decided?.hops??null,decided?.conceptHops??null,[...targets],context,variant])
  return stored.rows[0]??(await query<TurnDecision>(`SELECT ${TURN_DECISION_COLUMNS} FROM learning_live_feedback_turns WHERE user_id=$1 AND session_id=$2 AND turn_id=$3`,[turn.userId,turn.sessionId,turn.turnId])).rows[0]!
}

/**
 * The documented analysis of randomized injection (docs/specs/randomized-injection.md): injected
 * against not-injected eligible turns, outcome = learner evidence in the next N turns of the session.
 * $1 = user id, $2 = N. `unit` 'turn' compares every eligible turn; 'session' only each session's
 * first eligible turn. `se_clustered` is the standard error of `evidence_per_unit` with sessions as
 * clusters (turns of one session are not independent); null with fewer than two sessions.
 * Every row is one guidance variant's arm (`guidance_variant`; null for turns decided before variants).
 *
 * Blind probes are kept out of it, because a probe is delivered only on an injected turn and exists
 * to draw evidence from the learner:
 * - a turn that would deliver a probe if injected (`delivered` or `not_injected`: both are decided
 *   before the injection coin) is not compared in either arm;
 * - evidence that answers a probe (a match for the concept the previous turn probed) is not counted.
 */
export const injectionAnalysisSql=(unit:'turn'|'session')=>`
WITH turns AS (
  SELECT t.*, row_number() OVER (PARTITION BY session_id ORDER BY created_at) AS n,
    lag(probe_concept_id) OVER (PARTITION BY session_id ORDER BY created_at) AS answers_probe
  FROM learning_live_feedback_turns t WHERE user_id = $1
), eligible AS (
  ${unit==='session'?'SELECT DISTINCT ON (session_id) * FROM turns WHERE injection_eligible ORDER BY session_id, n':'SELECT * FROM turns WHERE injection_eligible'}
), yield AS (
  SELECT e.session_id, e.turn_id, e.injected, e.injection_rate, e.guidance_variant,
    count(m) FILTER (WHERE m->>'relationship' = 'learner_evidence' AND m->>'outcome' IN ('demonstrated', 'partial')
      AND m->>'conceptId' IS DISTINCT FROM f.answers_probe) AS evidence,
    count(DISTINCT f.turn_id) AS turns_after
  FROM eligible e
  LEFT JOIN turns f ON f.session_id = e.session_id AND f.n > e.n AND f.n <= e.n + $2
  LEFT JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(f.feedback->'matches') = 'array' THEN f.feedback->'matches' ELSE '[]' END) m ON true
  WHERE e.injection_mode = 'randomized' AND e.probe_outcome IS DISTINCT FROM 'delivered' AND e.probe_outcome IS DISTINCT FROM 'not_injected'
  GROUP BY 1, 2, 3, 4, 5
), arm AS (
  SELECT injection_rate, guidance_variant, injected, count(*) AS units, avg(evidence) AS mean, stddev_samp(evidence) AS sd, avg((evidence > 0)::int) AS share, avg(turns_after) AS turns_after
  FROM yield GROUP BY 1, 2, 3
), cluster AS (
  SELECT y.injection_rate, y.guidance_variant, y.injected, sum(y.evidence - a.mean) AS residual
  FROM yield y JOIN arm a ON a.injection_rate = y.injection_rate AND a.guidance_variant IS NOT DISTINCT FROM y.guidance_variant AND a.injected = y.injected
  GROUP BY y.injection_rate, y.guidance_variant, y.injected, y.session_id
), clustered AS (
  SELECT injection_rate, guidance_variant, injected, count(*) AS sessions, sqrt(sum(residual * residual)) AS root FROM cluster GROUP BY 1, 2, 3
)
SELECT a.injection_rate::int AS injection_rate, a.guidance_variant, a.injected AS arm, a.units::int AS units, c.sessions::int AS sessions,
  a.mean::float8 AS evidence_per_unit, a.sd::float8 AS sd,
  (CASE WHEN c.sessions > 1 THEN c.root / a.units * sqrt(c.sessions::float8 / (c.sessions - 1)) END)::float8 AS se_clustered,
  a.share::float8 AS share_with_evidence, a.turns_after::float8 AS turns_after
FROM arm a JOIN clustered c ON c.injection_rate = a.injection_rate AND c.guidance_variant IS NOT DISTINCT FROM a.guidance_variant AND c.injected = a.injected ORDER BY 1, 2, 3`

/** A turn whose guidance lookup failed while probes were on: nothing was drawn or decided. Stored so
 * the turn is not mistaken for one decided with probes off; a later successful retry overwrites it. */
export async function recordProbeFailOpen(query:MetaPgQueryFn,turn:{userId:string;sessionId:string;turnId:string},rate:number,hops:number) {
  await query(`UPDATE learning_live_feedback_turns SET probe_outcome='fail_open',probe_rate=$4,probe_hops=$5
    WHERE user_id=$1 AND session_id=$2 AND turn_id=$3 AND injected IS NULL AND probe_outcome IS NULL`,[turn.userId,turn.sessionId,turn.turnId,rate,hops])
}

/** Guidance for a turn the policy leaves alone: no targets, so nothing for the agent to teach. */
export const NO_INTERVENTION_CONTEXT='Learning policy: no teaching intervention this turn. Answer the task as asked; do not add a lesson, a prerequisite explanation or an understanding check.'
