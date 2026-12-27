# Learner memory vs. the "SAM" memory design: comparison and upgrade plan

Status: research report, 2026-12-27. Read-only on product code; nothing here is built. Repository state: `origin/main` at `57aa1f9`.

## Verdict

Learner's memory is stronger than the page's design where the page is weakest and empty where the page is fullest. Learner already treats raw logs as the only source of truth, refuses lossy fact extraction, grounds every judgment in an exact quote, and measures itself with randomized experiments; the page describes none of that rigor. But Learner's memory has one derived shape only, a mastery percent per catalog concept, and the live hook hands the coding agent almost none of what the grader has learned: no description of the learner's gaps, no pointer to the evidence, no picture of the person, no record of how they steer the AI. The page's four parallel memories map onto four concrete gaps. The plan below closes them by re-using what Learner already stores, with no new runtime and no LLM call on the hook's hot path.

Top five upgrades, in order:

1. **Put the grader's interpretation into the live guidance, with provenance** (S). The gaps, next check, confidence and evidence date already sit in `learning_concept_assessment_cache`; the default hook path drops them.
2. **Guidance-variant assignment** (S). One column, one draw and one simulated-learner arm, so every later change to what the hook injects can be compared on the existing harnesses.
3. **Hybrid evidence routing for grading** (M). Add Postgres full-text search and the live turn tags to the dense-only cosine selection that decides which messages a concept's grading sees.
4. **A derived, evidence-cited learner profile, always loaded** (M). The page's "holistic theory of mind", built by a durable workflow from readings Learner already has.
5. **Reactive episodes with steering judgments** (L). Turn the dormant episode and outcome-steering code into Learner's episodic and procedural memory; it is also the only path to the stated aim of grading how well a person directs the AI.

## Sources and evidence labels

The page <https://www.leverage.to/learn/dev/ai_memory/sam> was fetched in full (HTTP 200, about 16,000 characters of text including the transcript). "SAM" is not an acronym and not a named architecture: the page is "Sam Whitmore, CEO Of New Computer", a summary and transcript of a talk about the memory of Dot, a conversational journal.

Links followed on the same site: the two sibling pages in the "AI Memory" series, `/learn/dev/ai_memory/will` (LangChain) and `/learn/dev/ai_memory/yash` (Cursor). I read their "Insights" and "Big 3" sections, not their transcripts; the talk refers to the first ("seeing Will kind of say some of the same ones"). Not opened: `new.computer`, `new.computer/dot`, `x.com/sjwhitmore` and the `dub.link` banner (other sites, not needed). The talk's slides are not on the page, so the retrieval-pipeline diagrams it points at are unseen.

Labels on Learner claims:

- **[V]** I opened the code or document named and read it.
- **[D]** Read by a delegated read-only pass that reported file and line; I did not re-open it.
- **[I]** Inferred, not read directly.

Path shorthand: `core/` is `packages/core/src/`, `fn/` is `packages/functions/src/`, `contract/` is `packages/contract/src/learning/`.

## What the page describes

- **History.** Discrete fact extraction ("user has dog") lost nuance and was dropped. A universal linked-schema entity store that users could browse created "too much cognitive overhead" and stress, and the extra JSON structure did not improve retrieval.
- **Four parallel memories**, queried at once and assembled into one "Franken-prompt":
  - *Holistic theory of mind*: who the user is, core values, current focus. Always loaded; updated rarely.
  - *Episodic*: summaries by time (day, then week). Loaded only for temporal questions; formed by periodic summarization.
  - *Entity*: people, places, concepts. Retrieved by hybrid search (BM25, semantic, keyword, "no attachment to any particular approach"). Updated per line of conversation; periodic "dream sequence" jobs find and merge duplicates.
  - *Procedural*: the AI's notes on how to act, triggered by situational similarity, not semantic similarity ("choose this if you have sensed a hidden or implied emotion"). Updated per line.
- **Direction.** With cheap, fast 1M-token contexts the team is testing the removal of episodic and entity compression in favor of real-time Q&A over raw history: "the raw data is always the best source of truth". What remains valuable is interpretation: the AI's own analysis and notes to itself.
- **Closing rule.** No perfect architecture exists; start from what the product must do and re-evaluate as models change.
- **What the page does not say.** No evaluation method, no numbers for cost, latency or quality, nothing on provenance, privacy or hosting. The sibling pages add three relevant claims: updates are harder than extraction (Will); a bad memory is worse than none, and over 90% of a coding conversation is task-specific noise (Yash).

## Learner as it is

### Objectives

1. Turn the AI coding sessions and chats a person already has into a record of what they understand (`README.md`, opening paragraph) [V].
2. Capture everything losslessly and locally: Claude Code, Codex and Antigravity transcripts, desktop chats, calls, Read AI meetings (`README.md` "Capture"; `core/lib/learning/lossless-archive-files.ts`, `defaultLosslessArchiveInventory`) [V].
3. Grade demonstrated understanding per concept of a curated catalog (664 concepts, 1,030 edges in `core/functions/learning/computer-science-seed.ts`), conservatively: a question or a term is not evidence (`contract/learning-teaching-policy.ts`, `TASK_TEACHING_DEFAULT`) [V].
4. Teach through the task at hand, starting from the weakest relevant prerequisite, via a native CLI hook (`core/lib/learning/learning-teaching-default.ts`, `taskTeachingContext`) [V].
5. Track mastery over time and report gains only when they exceed grader noise (`docs/specs/mastery-notifications-status.md`, "Gain rule changed") [V].
6. Know whether the teaching works: holdout, randomized injection, blind probes, a simulated learner (`docs/specs/randomized-injection.md`, `blind-probes.md`, `simulated-learner-experiment.md`) [V].
7. Run self-hosted on one machine, restart-proof, as one Pikku project (`CLAUDE.md`, "Restart-proof" and "Rules") [V].
8. Coach speaking habits in calls through the desktop app (`fn/functions/learning/learner-desktop.function.ts`, `recordHabitEvents`) [D].

**Correction to the brief.** Learner does not, as shipped, grade "how well they direct the AI". It grades concept understanding. Code for steering exists (nine dimensions in `core/lib/learning/outcome-steering.ts`, `OUTCOME_STEERING_DIMENSIONS`) [V], but it is started only by an admin RPC, its episodes are supplied by the caller, its curriculum branch returns `deferred` (`fn/functions/workflows/learning/episode-analysis-steps.function.ts`, `curriculumLearningEpisodeHandoffStep`) [V], and `learning_episode_artifacts` held 0 rows at the migration (`MIGRATION-LOG.md`, table counts) [V]. Nothing in the hook path reads it [D].

### Capture

- **Live hook turns.** `clients/hook/src/index.ts` (`runLearningHook`) handles `SessionStart`, `UserPromptSubmit`, `PostToolUse` and `Stop`, and skips subagents [V]. On a prompt it calls `beginLearningFeedbackTurn`; `beginLiveTurn` (`core/lib/learning/learning-live-turn.ts`) stores the prompt verbatim in `learning_live_feedback_turns`, keyed `(user_id, session_id, turn_id)`, and refuses a different message under the same id [V].
- **Archive notification.** The hook also sends `notifyLearningTranscriptChanged`, which starts `learningCoalescedArchiveWorkflow` (`fn/functions/workflows/learning/coalesced-archive.workflow.ts`) [D].
- **Lossless archive.** `learningLosslessArchiveWorkflow` sweeps the provider roots every minute (`fn/wirings/schedules.wiring.ts`, `learning-lossless-archive-sweep`) [V] into `learning_archive_{sources,versions,version_chunks,blobs}`: 1 MiB chunks, gzip, content-addressed by sha256, with triggers that reject updates and deletes of blobs and sealed versions (`db/postgres/0001_baseline.sql`) [D]. Retention is the literal `keep-originals`; there is no redaction (`core/services/learning-lossless-archive-sync-service.ts`) [D].
- **Remote machines.** `uploadTranscript` appends offset-addressed, hash-checked chunks to a file spool that the sweep then archives (`core/lib/learning/transcript-uploads.ts`; `clients/uploader`) [D].
- **Desktop.** Chat exports become append-only JSONL in the spool (`core/lib/learning/learner-desktop-transcripts.ts`); calls go to `learning_call_speech` and are attributed by `core/lib/learning/call-pipeline.ts` (`ingestCalls`); Read AI arrives at `/api/webhooks/readai/:token` (`fn/wirings/http.wiring.ts`) [D, route V].
- **Exposure layer.** Every transport sighting of a message is a `learning_exposure_observations` row with a deterministic id and a pointer to the archive version it came from (`core/services/learning-exposure-service.ts`, `ingestObservation`) [D].
- **A dead path.** `POST /api/learning/hooks/:provider` is wired with `auth: false` (`fn/wirings/http.wiring.ts`) [V] and writes to `learning_hook_events`, which no non-test code reads (`rg` finds only the insert in `core/lib/learning/learning-hook-event-store.ts`) [V]. It held 1,260 rows at the migration [V].

### Storage and derived state

- **Canonical messages.** `learning_semantic_index_messages` holds one row per logical message with immutable identity and text (`db/postgres/0044_semantic_message_immutable.sql`) [D], chunked at most 2,500 characters and 480 tokens (`core/lib/learning/learning-semantic-index-tokenize.py`, `chunk_text`) [D].
- **Vectors.** Chunks are retained into the vendored Hindsight 0.9.2 store on loopback, embedded locally with `BAAI/bge-small-en-v1.5` (384 dimensions) [D]. Learner refuses to run unless Hindsight is in chunks mode with observations and auto-consolidation off (`core/lib/learning/transcript-archive.ts`, `verifyHindsightArchiveOnlyConfig`) [V]. Learner's own database has no `vector`, `tsvector` or trigram index [D].
- **Mastery.** One assessment per `(user, concept)` in `learning_concept_assessment_cache`: `understandingPercent` in steps of 5, `confidence`, up to 5 `demonstrated` items with quotes, up to 5 `gaps` (`untested` or `observed_difficulty`, with a description), and a `nextCheck` (`core/lib/learning/learning-gradual-assessment.ts`, `GradualAssessmentProposalSchema`) [V]. History is the view `learning_mastery_readings` over immutable runs and receipts (`db/postgres/0015`, `0031`) [V, existence].
- **Provenance chain.** Assessment `sourceId` leads to a semantic message, then an observation and `raw_version_id`, then archive version, chunk and blob hash [D].
- **Curriculum.** Concepts and prerequisite edges; generated curricula come from open course material, not from the user's transcripts (`fn/wirings/learning-curriculum-generation.workflow.ts`) [D].
- **Scope.** The archive, exposure and index tables carry no `user_id`; reactive grading supports one owner ("Canonical local archive currently supports one reactive learner owner", `core/lib/learning/learning-reactive-consolidation.ts`) [D].

### Indexing and consolidation

- **Semantic index.** `learningSemanticIndexWorkflow` (`fn/wirings/learning-semantic-index.workflow.ts`), every 2 minutes [V schedule]: freeze, chunk, retain 32 chunks per operation, verify byte-exact, then wake reactive routing [D].
- **Reactive routing.** `routeReactive` scores up to 100 new arrivals against cached concept embeddings of `title\ndescription` and marks concepts dirty; unverifiable arrivals are held with backoff (`core/lib/learning/learning-reactive-consolidation.ts`) [V].
- **Evidence selection.** `selectEvidence` (`core/services/learning-vector-turn-service.ts`) is exact cosine over Learner's own table `learning_semantic_vectors`, threshold 0.65, materialized to avoid top-K truncation. Dense only: no lexical leg, and a chunk without a vector cannot match any concept [V].
- **Grading.** `learningReactiveConceptWorkflow` grades with `codex/gpt-5.6-luna` at `xhigh` (`core/lib/learning/learning-concept-assessment.ts`) [D]. The default is *cold*: each pass regrades the concept's whole matching history from no prior, in 4 chronological slices under a 400k budget, because cold "won the holdout 0.63 vs 0.41 level agreement" over warm (`core/lib/learning/learning-vector-turn-schemas.ts`, `assessmentPriorMode`) [V]. Every quote must be a substring of a human message (`validateGradualAssessment`) [D].
- **Forgetting.** None is applied to mastery; a score changes only when a later grading replaces it [I]. Spaced repetition is an exposure schedule (1, 2, 4, 8, 16 days by mastery band) that re-injects one due concept, off by default (`contract/learning-policy.ts`, `REVIEW_SCHEDULE`, `spacedRepetition`) [V].
- **No summarizing job.** The ten schedules are sweeps, drains, recoveries, the index, a stall check and the daily drift panel (`fn/wirings/schedules.wiring.ts`) [V].
- **Hindsight's richer features** (LLM fact extraction, entities, observations, reflect, its four-way BM25/semantic/graph/temporal recall) are used only in pilots or the admin search [D].

### Retrieval and injection

The default path does no server-side retrieval. The coding agent is the retriever.

1. Once per session the hook injects the whole catalog as `id | title` lines: 37,243 characters in 5 parts (measured from the seed with `liveCatalogContexts`) [V]. The default install wires exactly 5 companion hooks, and the last part has about 640 characters of room; `install.ts --check` reports a shortfall but only when someone runs it (`clients/hook/src/install.ts`) [V].
2. Each prompt gets an instruction block and up to 3 of the session's recent feedback turns (`contract/learning-live-hook.ts`, `liveFeedbackContext`; `core/lib/learning/learning-feedback-history.ts`, `readRecentLiveFeedback`: same session, 24 hours, 12 rows) [V].
3. The agent tags the prompt against the catalog and runs `--submit`. Each tag carries a concept id, a quote that must occur verbatim in the stored prompt, a relationship and an outcome (`core/lib/learning/learning-live-feedback.ts`, `validateLiveFeedbackMessage`) [V].
4. `submitLiveTurnFeedback` reads the policy row, session feedback, the graphs and cached assessments, and builds the guidance in `taskTeachingContext`: at most 5 targets and 4,000 characters, made of unmet prerequisites (`selectPrerequisites`), one task anchor, optionally one due review and one blind probe; one concept in five is held out [V]. `decideTurnInjection` then applies the quota or the coin and stores `injected`, `guidance_concept_ids` and the exact `guidance_context` [V].

Each target node carries `conceptId`, `title`, `understandingPercent`, a `remainingGap` taken from this session's live feedback only, and a role [V]. It does not carry the consolidated assessment's gap descriptions, `nextCheck`, confidence, evidence date or source ids.

The hot path calls no LLM and no embedding model; the spaced-repetition run measured 27 ms mean per submit (`docs/specs/spaced-repetition.md`, "Experiment results") [V].

A second path exists for `liveFeedback: false`: `getLearningHookContext` runs a Hindsight recall on the prompt (limit 12, 1.8 s) and keeps cached assessments whose evidence ids intersect the hits, with 2 demonstrated items, 2 gaps and `nextCheck` per concept (`core/lib/learning/learning-playground-retrieval.ts`, `resolveRetrievalLookup`) [V]. It is not the installed default.

Live tags are provisional and never write mastery; no grading module reads `learning_live_feedback_turns` [D].

### Evaluation

- **Randomized injection**: a coin per turn id; outcome `evidence_per_unit` in the next N turns (`core/lib/learning/learning-intervention-policy.ts`, `turnDraw`, `injectionAnalysisSql`) [V, D for the SQL].
- **Concept holdout and blind probes**, with a GrowthBook twin (`core/lib/learning/learning-concept-holdout.ts`, `learning-blind-probes.ts`, `mastery-holdout-growthbook.ts`) [D].
- **Mastery change statistics** with grader noise (σ about 11.8) and a noise-aware gain rule [V, status file].
- **Grader drift panel**, daily schedule (`fn/wirings/learning-drift-panel.workflow.ts`) [V schedule].
- **Grader comparisons**: prompt A/B, mastery model comparison, incremental grading (`levelAgreement`, `within10`, `mae`), extraction benchmark (2,471 cases at the migration) [D].
- **Simulated learner**: arms `on`, `off`, `anchor` (`core/lib/learning/learning-sim-experiment.ts`, `SIM_ARMS`) through the real `beginLiveTurn` and `submitLiveTurnFeedback`, scored on a closed-book exam [V].
- **Spaced-repetition fixture run**: 30 frozen cases through the live path, a regression check of the guidance text [V].
- **Feedback traces**: the exact injected prompt per turn, exported to Langfuse [D].

### Known weaknesses visible in the repo

- **No verdict is possible from one learner.** About 0.25 usable held-out units a month; 335 twice-measured concepts are needed to detect 5 points (`docs/specs/blind-probes.md`, "One learner is not a sample"; `mastery-notifications-status.md`) [V]. The last recorded aggregate change was −1.3 points (95% −4.4 to +1.9), `conclusive: false` [V].
- **The simulated learner's main batch read "inconclusive (stopped for futility)"**, and its evidence selection "is term matching, not the product's retrieval" (`simulated-learner-experiment.md`, status and "Known limits") [V].
- **Blind probes have never run live**: "No live turn has been probed yet: the switch is off" [V].
- **Reactive grading stalled silently for twelve days** behind four vectorless chunks (`db/postgres/0024_reactive_isolation.sql`) [D]; the health check still reads idle when the hook or indexer is down (`core/lib/learning/learning-reactive-health.ts`) [D].
- **Seven policy weights are stored but unread** (`contract/learning-policy.ts`, header comment) [V].
- **The manual single-concept path refuses concepts over 400k** (`TODO.md`) [V].
- **Hindsight is pinned to exactly 0.9.2** by the safety check [V].
- **No test runs by default**: `ci/required-tests.txt` is empty and every integration suite is gated on a database variable [V]. No test is hard-skipped and there are no `TODO`/`FIXME` comments in the code [V, `rg`].
- **`CLEANUP.md`** records framework drift, not memory defects; its open items (#11 `declareOnly` tables, #17 and #18 zod semantics) do not block this plan [V].
- **Privacy debt**: no purge or retention path for a user's data, no owner column on the archive, an unauthenticated ingress into a table nothing reads [V for the ingress, D for the rest].

## Side by side

| Concept | The page (Dot) | Learner today | Assessment |
|---|---|---|---|
| Write path | Per line of conversation: entity and procedural updates by LLM; periodic summaries | Verbatim capture into an immutable, content-addressed archive; derivation runs later in durable workflows | Learner is stricter. Good reason: restart safety and replay |
| Source of truth | Raw logs, stated as a principle; summaries are lossy | Raw logs, enforced: immutable rows, hash chain, quotes validated as substrings | Already done, and further than the page |
| Fact extraction | Tried and abandoned | Never adopted: Hindsight is forced into chunks mode with no LLM | Already done |
| Holistic profile | Always-loaded theory of mind | None. Per-concept percents only; "No current reading of this learner" when empty | Real gap |
| Episodic memory | Daily and weekly summaries, loaded for temporal questions | None. Same-session feedback for 24 hours; `lastExposedAt` on a review node | Real gap, in a different form: Learner needs session episodes, not calendar digests |
| Entity memory | Free-form entities, hybrid search, duplicate merging | A curated concept catalog with a prerequisite graph | Different for a good reason: a closed ontology has no duplicates. Gap: topics outside the catalog leave no trace |
| Procedural memory | Per-user behavioral modules, triggered by situation | One global teaching policy; seven stored weights unread; steering code dormant | Real gap |
| Retrieval | Four systems in parallel; hybrid BM25, semantic and keyword | Live: the agent matches against the full catalog in its own context. Grading: dense cosine at 0.65 only | Live path is different for a good reason and matches the page's large-context direction. Grading selection is a real gap |
| Ranking | Whatever improved recall | Weakest unmet prerequisite, then anchor, review, probe; 5 targets, 4,000 characters | Learner is more principled |
| Consolidation | "Dream sequence" duplicate merges; periodic summaries | Per-concept cold regrade of the whole matching history; identical input is not re-paid | Already done; cold beating warm (0.63 vs 0.41) is local evidence for the page's raw-over-summary claim |
| Forgetting | Not described | No decay; version staleness; optional spaced review | Neither has one. Evidence age is not shown to the agent |
| Interpretation | The future: the AI's notes about the user | The grader writes gaps and a next check per concept, then the live path does not inject them | Real gap with the cheapest fix |
| Grounding and provenance | Not described | Exact quotes, source ids, immutable receipts | Learner far ahead; the injected guidance carries no pointer back |
| Evaluation | Not described | Holdout, randomized injection, blind probes, drift panel, simulated learner | Learner far ahead, but underpowered with one learner |
| Cost and latency | Per-message LLM routing across four systems; large-context Q&A | Hot path: SQL only, 27 ms. Agent pays about 37k characters of catalog per session. Grading on a flat-rate local CLI | Learner cheaper on the hot path by design |
| Privacy and hosting | Not described; a hosted consumer app moving to a multi-person "hive mind" | Self-hosted, local embeddings, loopback vector store; no purge path, no owner column | Learner ahead on hosting, behind on deletion |

**Where Learner already does what the page describes.** Raw data as truth; no fact extraction; minimal schema; large-context reading of raw history in the background grader; a memory the user does not have to garden.

**Where it differs for a good reason.** A closed catalog instead of free entities; agent-side matching instead of server retrieval; a fixed, stored, hashed guidance text instead of an ever-changing prompt, because replay and measurement depend on it; no per-line LLM writes, because every effect must be a durable, idempotent step.

**Real gaps.** The interpretation is not injected; no learner profile; no episodes; no per-learner procedural notes; dense-only evidence selection; no trace of uncatalogued topics; no purge.

## Proposed upgrades, ranked

| # | Upgrade | Value | Effort | Depends on |
|---|---|---|---|---|
| 1 | Interpretation and provenance in live guidance | High | S | none |
| 2 | Guidance-variant assignment (measurement plumbing) | High, as the enabler | S | none |
| 3 | Hybrid evidence routing for grading | High | M | none |
| 4 | Derived learner profile, always loaded | Medium-high | M | 1, 2 |
| 5 | Reactive episodes with steering judgments | High for the stated aim, uncertain signal | L | 2, 4 |
| 6 | Remove the dead hook ingress; add a user-data purge workflow | Medium (risk reduction) | S + M | none |
| 7 | Record uncatalogued topics as curriculum candidates | Medium-low | M | none |
| 8 | Evidence drill-down in the web app | Medium-low | S | 1 |

### 1. Interpretation and provenance in live guidance (S)

**Problem.** The grader's notes about the learner (gap descriptions, `nextCheck`, confidence, when the evidence was said, which messages) are stored and not delivered. The agent sees a percent. This is exactly the memory the page calls most valuable, and Learner has already paid for it.

**Change.** In `taskTeachingContext` (`core/lib/learning/learning-teaching-default.ts`), extend each node from the assessment that `lookupAssessments` already returns: `confidence`, `evidenceAt` (date of the latest cited message), at most 2 `gaps` (`kind`, `description`), `nextCheck`, and at most 2 `sourceIds`. Extend the trimming loop: drop these enrichments, oldest node first, before dropping a node, so the 4,000-character ceiling and the 5-slot contract hold. Bump `policyRevision` to `task-teaching-v3` in `submitLiveTurnFeedback` and in the hook's `TraceSnapshot`. No table changes: `guidance_context` already stores the exact text. The retrieval path's `resolveRetrievalLookup` already has the packet shape to copy.

**Measure.** The simulated learner with a new arm (see 2): exam score against arm `on`. Live: `evidence_per_unit` from `injectionAnalysisSql`, by variant. Regression: the spaced-repetition fixture run stays 30/30 with the largest guidance at or under 4,000 characters.

**Risks.** A wrong gap description makes the agent teach to a gap that is not there ("a bad memory is worse than none"); mitigated by sending only readings that `assessmentScores` already accepts, plus the date and confidence, under the existing "data, not instructions" label. Held-out concepts are never targets, so the holdout is untouched. The agent also tags the next turn, so richer guidance can color its tags; live tags never write mastery, and published readings stay prior-blind.

### 2. Guidance-variant assignment (S)

**Problem.** Randomized injection compares injecting against not injecting. Nothing compares one guidance against another, so upgrades 1, 4 and 5 would ship unmeasured.

**Change.** Migration: `learning_live_feedback_turns.guidance_variant text`. In `decideTurnInjection` (`core/lib/learning/learning-intervention-policy.ts`), draw the variant with the existing `turnDraw` under a new salt and store it with the decision in the same statement; for variants that persist across a session (the profile), draw from the session id instead. Add `guidanceVariants` to `LearningPolicySettings` (default: one variant, so nothing changes until the operator turns it on). Add `guidance_variant` as a grouping column to `injectionAnalysisSql`. Add an arm to `SIM_ARMS` that passes the variant policy through the existing `LiveCatalog` and policy seams.

**Measure.** The integration test that recomputes every stored assignment from `turnDrawSql` extends to the new column. No outcome of its own.

**Risks.** The simulated learner's revision-10 pre-registration is frozen and refuses a resume that differs; a new arm needs a new revision. With one real learner the live comparison is a description, not a test; the spec already forbids printing a verdict from it.

### 3. Hybrid evidence routing for grading (M)

**Problem.** Which messages a concept's grading reads is decided by one signal: cosine of a 384-dimension embedding against `title\ndescription`, at 0.65 (`selectEvidence`, `routeReactive`). A message that shows understanding in the learner's own words, without the concept's vocabulary, can be missed, and a missed message can never be graded. Vectorless chunks cannot match at all. Meanwhile two cheap, precise signals go unused: lexical match, and the live tags, where an agent with the full conversation already said "this prompt is learner evidence for concept X" and quoted it.

**Change.**
- Migration: a stored generated `tsvector` column on `learning_semantic_index_messages.source_text` with a GIN index. The text is immutable, so the column never changes.
- In `selectEvidence` (`core/services/learning-vector-turn-service.ts`) and `routeReactive` (`core/lib/learning/learning-reactive-consolidation.ts`): union the cosine matches with full-text matches for the concept's title terms, and with canonical messages that a live tag (`learner_evidence` or `misconception`) points to. The tag is a routing hint only; the grader still has to find and quote the evidence itself.
- Joining a live turn to its canonical message needs the session id and a text hash; whether `source_sha256` is computed over the same bytes as the stored prompt is unverified [I] and is the first thing to check.
- Bump the routing revision so `learning_reactive_routes` re-routes; cold passes that turn out identical are republished as `unchanged` without a model call.

**Measure.** Primary, computed from tables that exist: recall of live-tagged learner evidence in the selected set (share of `learner_evidence` turns whose message is among `matchingMessages`), before and after. Secondary: `matchingTurns` and parts per concept from a `startLearningVectorExperiment` run with each selection (cost), and grading agreement on the incremental grading experiment's metrics (`levelAgreement`, `within10`, `mae`). Guards: the drift panel's slope, the reactive health no-match warning, and `getHoldoutEffect` reported with and without tag-routed evidence.

**Risks.** More evidence means more parts and more grader time. Lexical matches on common words lower precision; start with title phrases, not descriptions. Taught concepts get tagged more often than held-out ones, so tag routing can widen the "how often we looked" bias that blind probes were built to remove; hence the with-and-without report. Probe-answer turns must be excluded from tag routing as they are from `readRecentLiveFeedback`.

### 4. Derived learner profile, always loaded (M)

**Problem.** Nothing tells the agent who it is teaching beyond per-concept numbers. When no target has a reading it is told there is "No current reading of this learner".

**Change.**
- Table `learning_learner_profiles` (`user_id`, `revision`, `profile jsonb`, `evidence_ids text[]`, `inputs_sha256`, `created_at`), append-only; the latest row is current.
- Workflow `learningLearnerProfileWorkflow` in a new `fn/wirings/learning-learner-profile.workflow.ts`, started by the settle step of `learningReactiveConceptWorkflow` through the existing coalescer, at most once a day. Steps: collect inputs (strongest and weakest areas from the cache, recurring `observed_difficulty` gaps, mastery changes beyond noise); skip when `inputs_sha256` is unchanged; one LLM call through the existing call step under `llm-attempt-lease`; validate that every sentence cites concept ids or source ids present in the inputs, and that the whole is under 600 characters; publish.
- Injection: one line block in the `taskTeachingContext` prefix, replacing `NO_READING_LINE` when a profile exists. It goes in the post-submit guidance, not the begin packet, so the agent tags the prompt before it sees the profile.

**Measure.** Session-level variant from upgrade 2; outcome `evidence_per_unit` and the share of injected turns followed by a `demonstrated` tag. Simulated learner arm for the exam outcome. Profile stability: regenerate from identical inputs and compare, in the style of the drift panel.

**Risks.** A confident, wrong profile is the page's sibling warning made concrete; the citation validator and a visible date limit it. It takes characters from the 4,000 ceiling. The profile is sensitive text and would reach Langfuse through the trace export; keep it out of the trace or accept it knowingly. It is per user by key, but the archive beneath is not (see 6).

### 5. Reactive episodes with steering judgments (L)

**Problem.** Learner has no episodic unit and no procedural memory, and the code that would grade how a person directs the AI has never run on real sessions.

**Change.**
- Episode boundary v1: one canonical conversation, closed after an idle gap. A step at the end of `learningSemanticIndexWorkflow` admits closed conversations through the coalescer (new admission table modeled on `learning_reactive_admission`).
- `learningEpisodeAnalysisWorkflow` runs on each: build the canonical episode from immutable messages (references, not text), run the existing outcome-steering judge, and store judgments with quotes in the existing `learning_outcome_steering_*` tables and `learning_episode_artifacts`. Each episode also gets a three-line note (what was attempted, how it ended, one steering observation), every line cited.
- Use: the profile workflow (4) reads the per-dimension trend. `taskTeachingContext` may add one steering line when the current turn's situation matches a weak dimension. The trigger is the situation, as on the page; the situation label is one more field in the agent's submit.

**Measure.** Judge stability first: replicate judgments on a fixed panel of episodes (the drift panel's design, `grader-noise.ts`) before anything is injected. Then the per-dimension slope with an interval, as `mastery-change-statistics.ts` does for concepts. Injection effect through upgrade 2.

**Risks.** One judge call per episode on a metered or shared CLI. Steering quality is harder to ground in a quote than concept understanding. Signal from one learner will be thin for months. Build the capture and the stability check; hold the injection until the judge's noise is known.

### 6. Remove the dead ingress; add a purge workflow (S + M)

**Problem.** An unauthenticated route stores prompt text in a table nothing reads. No workflow can delete a person's data.

**Change.** Delete `receiveLearningHook`, its route, the `learning.hook-ingest` queue wire, `learning-hooks.ts`, `learning-hook-event-store.ts` and, by migration, `learning_hook_events`. Add `learningUserDataPurgeWorkflow`, modeled on `learningCurriculumPurgeWorkflow` and its scoped trigger exceptions (`db/postgres/0007_curriculum_purge.sql`), covering live turns, traces, assessments, profiles and episodes. An owner column on archive sources, propagated to observations and messages, is the larger follow-up and only matters when a second learner arrives.

**Measure.** Crash-recovery test for the purge; `pikku graph` shows no caller left for the removed functions. No experiment metric.

**Risks.** Whether anything outside this repository still posts to the route is unknown [I]; check the access log first.

### 7. Uncatalogued topics as curriculum candidates (M)

**Problem.** The policy says a missing catalog node must not prevent teaching and that no id may be invented, so what the learner works on outside the catalog vanishes.

**Change.** Optional `uncatalogued: [{label, quote}]` in `SubmitLearningTurnFeedbackInput`, stored in the `feedback` json and validated like other quotes. A weekly workflow groups labels by normalized text and by cosine through the existing `embeddings` call, the one place a "dream sequence" merge fits, and writes candidates for the curriculum generation UI.

**Measure.** Share of submitted turns with zero matches, before and after candidates are promoted.

**Risks.** More output tokens per turn for the agent; noisy labels.

### 8. Evidence drill-down in the web app (S)

**Problem.** `searchLearningIndex` and `hydrateLearningIndexSource` exist as admin RPCs and nothing in the web app calls them, so a learner cannot open the message behind a reading.

**Change.** Add both to `packages/contract/src/rpc.ts`; link each `demonstrated` and `gap` item in the concept view to its source with two neighbors either side.

**Measure.** `opened` rows in `learning_notification_feedback`. No experiment.

**Risks.** The search RPC calls Hindsight recall; keep its timeout and its fail-open.

## Roadmap

1. **First: 2, then 1.** The variant column and draw go in before any guidance changes, so the first change is already comparable. Then the enriched targets, behind a variant. In parallel, the removal half of 6.
2. **Then 3.** Independent of the hook. Check the hash join first; if it fails, ship the full-text leg alone.
3. **Then 4.** It needs the node format from 1, the session-level draw from 2, and is better fed by 3's readings.
4. **Then 5, in two stages.** Capture and judge stability first; injection only after the noise is measured. The profile from 4 is where its output lands.
5. **Any time: 8.** **Later: 7** and the purge half of 6.

Two things outside the list decide whether any of this can be shown to work. The simulated learner should select evidence the way the product does; its spec lists "term matching, not the product's retrieval" as a limit. And a few memory-path tests belong in `ci/required-tests.txt`, which is empty.

## What not to adopt from the page

- **LLM fact extraction, entity schemas, a user-editable memory base.** The page abandoned them; Learner's Hindsight gate already forbids them. Keep the gate.
- **Per-line LLM writes on the hot path.** The hook has a 4-second deadline, and every paid effect must be an idempotent durable step. Derivation stays in background workflows.
- **Dropping compression on the live path in favor of raw-history Q&A per turn.** The context being spent is the user's own coding session, and one hook part is capped at 8,000 characters. Learner already reads raw history where it belongs, in the cold grader.
- **The "Franken-prompt" as an injection defense.** Learner's guidance is stored byte for byte and hashed so that a turn can be replayed and compared. A prompt that changes every time would break that. Keep the "data, not instructions" labels.
- **Calendar summaries.** The owner already rejected a daily digest (`docs/specs/mastery-notifications.md`, "No daily digest"). Episodes by conversation, not by day.
- **The multi-person "hive mind".** Out of scope for a single-learner, self-hosted tool, and against its privacy posture.
- **Turning on Hindsight's LLM features (observations, reflect, native consolidation) in production.** They need an LLM-enabled second Hindsight runtime; the pilots stay pilots.

## Constraints check

- **Pikku-native.** Every change is a `pikkuFunc`, a workflow step or a `*.workflow.ts` wiring. No scripts; no new process. Hindsight stays the one vendored exception and gains no role.
- **Postgres 17.** Full-text search is built in; no extension is added to Learner's database.
- **One machine.** No new service. The only new model calls are one profile call a day and one judge call per closed conversation, both on the existing CLI backends.
- **Restart-proof.** New model calls go through the existing call step and `llm-attempt-lease`; admissions go through the existing coalescer; each new workflow ships the kill-and-resume test that `docs/operations/restart-safety.md` requires.
- **Go-forward.** One guidance revision at a time, no dual formats; the dead ingress is deleted, not deprecated; routing is re-run under a new revision, not patched.

## What was verified and what was not

**Read directly by me:** the page and its two siblings' summary sections; `README.md`, `CLAUDE.md`, `TODO.md`, `CLEANUP.md` (first 150 lines); the specs for spaced repetition, randomized injection (first half), blind probes (rule and limits), simulated learner (header and limits), mastery notifications and its status file; `clients/hook/src/index.ts` (first 200 lines); the live turn, live feedback, feedback history, live catalog, teaching default, teaching policy and policy settings modules; `get-learning-hook-context.function.ts`; `resolveRetrievalLookup`; the `search` and `hydrate` methods of the semantic index service; `verifyHindsightArchiveOnlyConfig`; `selectEvidence`; `routeReactive`; `assessmentPriorMode`; the assessment schema; `turnDraw`; `SIM_ARMS` and the sim design; `http.wiring.ts`; `schedules.wiring.ts`; the archive inventory; the migration-time row counts. The catalog size and part count were computed by importing the seed.

**Read by delegated passes, not re-opened:** the archive services and their triggers, the exposure layer, desktop and call capture, the uploader, the semantic index workflow steps, the grading service internals, reactive health, the Hindsight internals, the evaluation harness internals and their metric names, and the hook's install defaults.

**Inferred or unknown:**
- Row counts are from the migration log, not the live database, which I did not query.
- The live policy row was not read, so which switches are on today is unknown.
- That no mastery decay exists is an absence across the files read.
- The hash join in upgrade 3 is unverified.
- Whether the incremental grading experiment exercises evidence selection, or only grades fixed evidence, was not checked; the recall metric in upgrade 3 does not depend on it.
- All sizes are estimates from reading, not from a spike.
