import { z } from 'zod'

/**
 * Learning intervention policy: the one schema the server enforces and the web
 * app edits. Percent weights move in steps of 20, matching the sliders.
 *
 * Live: injectionRate, randomizedInjection, progressionLinearity (prerequisite
 * strictness), prerequisiteCount, prerequisiteDepth, spacedRepetition, reviewHops, blindProbes, probeRate, probeHops,
 * guidanceVariants and guidanceVariantUnit. The
 * other weights are stored but not yet read by the policy.
 */
const Weight = (fallback: number) => z.number().int().min(0).max(100).multipleOf(20).default(fallback)

export const PREREQUISITE_DEPTH_ALL = 'all'
export const PrerequisiteDepth = z.union([z.number().int().min(1).max(5), z.literal(PREREQUISITE_DEPTH_ALL)])
export type PrerequisiteDepth = z.infer<typeof PrerequisiteDepth>

/** reviewHops at this value means any distance in the concept graph (still never an unconnected concept). */
export const REVIEW_HOPS_ALL = 5
export const ReviewHops = z.number().int().min(1).max(REVIEW_HOPS_ALL)

/** Spaced-repetition schedule: days a concept may go unexposed, by published mastery percent (lowest band first). */
export const REVIEW_SCHEDULE = [
  { below: 20, days: 1 },
  { below: 40, days: 2 },
  { below: 60, days: 4 },
  { below: 80, days: 8 },
  { below: 101, days: 16 },
] as const
/** Unknown is not zero mastery: an unscored concept gets its own middle interval. */
export const REVIEW_UNSCORED_DAYS = 3
export const reviewIntervalDays = (understandingPercent: number | null): number =>
  understandingPercent === null ? REVIEW_UNSCORED_DAYS : REVIEW_SCHEDULE.find((band) => understandingPercent < band.below)!.days

/**
 * Guidance variants: the forms of the teaching guidance a turn can be assigned to, so one guidance can be compared
 * with another (randomized injection only compares guidance with none). `baseline` is the guidance as shipped;
 * `interpretation` adds the grader's reading of the learner to each target; `profile` adds the learner's derived
 * profile (a few evidence-cited sentences) and is always assigned by session, whatever guidanceVariantUnit says.
 */
export const GUIDANCE_VARIANTS = ['baseline', 'interpretation', 'profile'] as const
export const GuidanceVariant = z.enum(GUIDANCE_VARIANTS)
export type GuidanceVariant = z.infer<typeof GuidanceVariant>
/** What a variant is drawn from: the turn id, or the session id for a variant that must hold for a whole session. */
export const GUIDANCE_VARIANT_UNITS = ['turn', 'session'] as const
export type GuidanceVariantUnit = (typeof GUIDANCE_VARIANT_UNITS)[number]
/** Each variant once, with its share in percent; the shares add up to 100. */
export const GuidanceVariantShares = z.array(z.object({ id: GuidanceVariant, weight: z.number().int().min(1).max(100) })).min(1)
  .refine((variants) => new Set(variants.map((v) => v.id)).size === variants.length, 'A guidance variant is listed once')
  .refine((variants) => variants.reduce((n, v) => n + v.weight, 0) === 100, 'Guidance variant weights add up to 100')

export const LearningPolicySettings = z.object({
  /** Ceiling on teaching interventions: at most rate/20 of any 5 consecutive turns in a session. */
  injectionRate: Weight(40),
  /** Randomized injection: a turn worth teaching is injected by a coin flip with probability injectionRate/100
   * (a pure function of the turn id) instead of the quota, so injected and skipped turns can be compared. */
  randomizedInjection: z.boolean().default(false),
  /** Prerequisite strictness: a prerequisite below this understanding percent is unmet. 0 disables fallback. */
  progressionLinearity: Weight(60),
  /** How many unmet prerequisite concepts to inject (1-5). */
  prerequisiteCount: z.number().int().min(1).max(5).default(2),
  /** How many hops up the prerequisite hierarchy to look (1-5), or every ancestor. */
  prerequisiteDepth: PrerequisiteDepth.default(2),
  /** Spaced repetition: re-inject a due concept the learner met before when it is related to the turn. */
  spacedRepetition: z.boolean().default(false),
  /** Hop distance for relevancy (1-5): the most edges between a due concept and the turn's concepts; 5 means all. */
  reviewHops: ReviewHops.default(1),
  /** Blind probes: on some injected turns, one neutral check question about a concept related to the turn. The
   * concept is picked from all the related concepts with equal chance, without looking at which are held out,
   * so a held-out and a taught concept are asked equally often. A question, never a lesson. */
  blindProbes: z.boolean().default(false),
  /** Percent of turns that draw a probe (a pure function of the turn id). Fewer are delivered: see probe_outcome. */
  probeRate: Weight(20),
  /** Hop distance for a probe (1-5; 5 means all): the most edges between a probed concept and the turn's concepts.
   * Its own setting, wider than reviewHops by default: one concept in five is held out, so near the turn there
   * is often none, and a wider range reaches more of them. */
  probeHops: ReviewHops.default(2),
  /** The guidance variants a turn is assigned among, by share (a pure function of the turn or session id, stored on
   * the turn as guidance_variant). The default is the one shipped guidance, so nothing is compared. */
  guidanceVariants: GuidanceVariantShares.default([{ id: 'baseline', weight: 100 }]),
  /** `turn`: every turn draws its own variant. `session`: every turn of a session gets the same one. */
  guidanceVariantUnit: z.enum(GUIDANCE_VARIANT_UNITS).default('turn'),
  /**
   * Independent gradings per reading (docs/specs/mastery-change-statistics.md): the published
   * reading is their mean. 1 = one grading, today's behaviour; each extra one costs a full model call.
   */
  gradingReplicates: z.number().int().min(1).max(5).default(1),
  /**
   * Weekly grader-drift panel (docs/specs/mastery-change-statistics.md, "Drift panel"): every week each
   * learner's fixed panel of past evidence is regraded prior-blind, to measure the grader's drift. On by
   * default (owner, 2026-11-11); off, the weekly run regrades nothing and the drift stays unmeasured.
   */
  driftPanel: z.boolean().default(true),
  /** Most panel gradings one weekly run starts (each is one model call, two when the validator's one repair retry fires). */
  driftPanelCallCap: z.number().int().min(0).max(1000).default(60),
  reviewUrgency: Weight(40),
  taskRelevance: Weight(80),
  misconceptionPriority: Weight(80),
  frontierPull: Weight(40),
  uncertaintyProbing: Weight(40),
  repetitionAvoidance: Weight(60),
  transferDepth: Weight(60),
})
export type LearningPolicySettings = z.infer<typeof LearningPolicySettings>
export const DEFAULT_LEARNING_POLICY: LearningPolicySettings = LearningPolicySettings.parse({})

/**
 * A save names only the settings it changes; the rest keep their stored values (review N5). Every
 * setting has a default, and zod applies a default even under `.partial()`, so a full-schema input
 * turned a setting a stale tab did not know about back into its default on every save. Here the
 * defaults are removed, so an absent key stays absent and the server merges what was sent over the
 * stored policy. Unknown keys (a setting since retired) are stripped, never refused.
 */
const withoutDefaults = <S extends z.ZodRawShape>(shape: S) => z.object(Object.fromEntries(Object.entries(shape)
  .map(([k, v]) => [k, (v instanceof z.ZodDefault ? v.unwrap() as z.ZodType : v as z.ZodType).optional()])) as unknown as { [K in keyof S]: z.ZodOptional<S[K] extends z.ZodDefault<infer T> ? T : S[K]> })
export const LearningPolicyUpdate = withoutDefaults(LearningPolicySettings.shape)
export type LearningPolicyUpdate = z.infer<typeof LearningPolicyUpdate>

export const LearningPolicyConfig = LearningPolicySettings.extend({ updatedAt: z.string().nullable() })
export type LearningPolicyConfig = z.infer<typeof LearningPolicyConfig>

/** The injection ceiling counts turns in windows of this size; a 20% slider step is one turn. */
export const INJECTION_WINDOW_TURNS = 5
