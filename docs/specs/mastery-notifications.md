# Mastery notifications MVP: build brief and acceptance criteria

From: Ben, through the coordinating session `session_01BysNdGEv3M6N8KVsvGP3vC` ("Mastery notification UI prototype"). Ben's instruction, verbatim: "send learner-desktop and learner-server agents this spec and coordinate with both of them. have learner-server go into a loop using the "/loop" command and make sure that it is building this and testing this until all of the acceptance criteria are accepted from the backend and front end and that it has been tested on the front end through the website and that there has been an adversarial review against the acceptance criteria. in parallel initiate a loop for the learner-desktop agent to build and iterate the same thing until it's done according to spec and they are in sync. minimal self-healing durable workflows, and adversarial reviews required." He wants a final status only when the work is done, live, tested live in both codebases, and both agents and the coordinator have given the okay.

**Built; no loop runs from this brief any more.** It was written when the server and the desktop app were two repositories with an agent each. Both are in this repository now: the server in `packages/`, the app in `apps/desktop`. Results: [server](mastery-notifications-status.md) (S0–S8), [desktop](../../apps/desktop/docs/mastery-notifications-status.md) (D1–D8, J1–J4).

## Reference

Private claude.ai pages: they open only signed in as Ben, e.g. with an Artifact tool. This brief is self-contained without them.

- MVP (what to build): [Mastery Notifications MVP](https://claude.ai/artifact/JyeKUWwJi4znSy5rHu39bJ)
- Full spec (the longer-term target; only the MVP is in scope): [Mastery Notifications Spec](https://claude.ai/artifact/JN9EHaKpzAs9c1Emvea7KH)
- Web prototype (look of the progress strip): [Learner Map Mastery](https://claude.ai/artifact/66z93j8mFX9AekN4yCcY3U)
- Desktop prototype (tray lines, toast, call hold): [Learner Desktop Mastery](https://claude.ai/artifact/SxnUum4P3Yaef6piboFRkv)

## Scope

The MVP plus one web piece: the progress strip on the Osmosis Map. Decisions already made by Ben:

- **Positive only.** Progress updates (toasts, tray rows, strip counts) report gains only, never decreases. True values may show anywhere (a concept at 70% after 75% reads 70%), but no update ever announces a drop. Declines are still measured on the back end.
- **No daily digest.** Rejected: rollups are typically annoying; incremental progress belongs in the progress strip. No cadence setting.
- **Baseline display A** (always visible lines). No milestone notifications, no A/B switch.
- A concept's **baseline** is set by one clear (high-confidence) reading, or two medium ones. Low never counts. Keep both as named constants.
- **Out of scope:** web bell/tray, graph rings, tile chips, progress panel, inspector timeline, efficacy notifications and `receiveGrowthBookEvent`, heartbeat `notificationsVersion`, server-side notification settings.

## Facts from the code (verify, do not trust blindly)

- History already exists: every finished assessment run's receipt stores `assessment.understandingPercent`, `assessment.confidence` and `completedAt` (`learning_concept_assessment_receipts` join `learning_concept_assessment_runs`). The incremental merge only combines demonstration lists. So history is a VIEW, not a new table.
- Live-only filter (my reading of the code; AC S1 proves or corrects it): manual runs have no `snapshot->>'experimentId'`; reactive runs set it to their dispatch id (`learning_reactive_admission.dispatch_id`); everything else is an experiment.
- `due()` in `learning-concept-assessment.ts` has no caller; passive readings come from reactive consolidation (`learningReactiveConsolidation`, gated by `enabled` and `assessmentEnabled`).
- The policy's `excluded` set only filters the review queue (`reviewQueue`); a holdout also needs a filter where the turn's main lesson concepts are chosen.
- The coach GrowthBook experiment `exp_3pqkl2kbmtry3gcv` mixes timing versions; count only `metadata.timing_version = 'confirmed_speech_span_v1'`, non-suspect rows.

## Acceptance criteria

Each AC is accepted only with evidence (commit SHA, test name and result, query output, or screenshot path) AND after a fresh-context adversarial reviewer failed to falsify it.

### learner-server (S)

- **S0 Replay on real data.** `scripts/mastery-replay.ts` (accepted 2026-10-30, removed 2026-11-14; source at a48f7f9), read-only, no model calls. Prints: (1) view vs cache: every cache row's run is in the view and the latest reading per concept equals the cache (must be 100%, else fix the view); (2) per week for 8 weeks: live readings, first clear readings, gains of +5/+10/+15 at medium or high confidence; (3) spread of repeated gradings of the same concept in comparison/experiment runs; (4) 20 recent qualifying gains with quotes, written to a file for Ben to label real/not real; plus coach inputs (current-version rows per arm, measured 30 s breach rate, 14-day pace of new clear readings). Numbers recorded in the status file. Gates 2 to 4 are reported, not blocking; gate 1 blocks.
- **S1 Migration.** View `learning_mastery_readings` (live-only) and table `learning_notification_feedback(run_id, action, at)` with a unique (run_id, action). Migrates on `learner_test` and the dev DB.
- **S2 `getMasteryNotifications({ since, limit })`.** Returns first clear readings and gains of at least +10 (constant) at medium or high confidence, completed after `since`, newest first, keyed by run id, never a negative delta. Works with the device key (desktop) and an admin session (web). In `packages/contract/src/rpc.ts`; `contract-coverage.test.ts` passes; `bun run contract:json` regenerated.
- **S3 `getBaselineStatus()`.** Learning: have/need over concepts with any exposure, tracking per the baseline rule, pace = new tracking concepts per day over 14 days, `daysLeft` null when fewer than 3 days of data. Coach: per-arm current-version non-suspect counts from `habits`, speech turns only (`habit_type = 'monologue_streak'`; the same table holds `pavlok_intervention` rows with 0-second turn lengths, which must not count), per-arm target n = ceil(7.84 × (p0(1−p0) + p1(1−p1)) / d²) with d = 0.10 and p0 measured from the baseline arm (0.35 until it has 50 rows), `daysLeft` from the slowest arm at the 14-day turn pace ÷ 4.
- **S4 `recordNotificationFeedback({ runId, action })`.** action ∈ opened, nice, not_right, ignored; idempotent.
- **S5 Progress strip (web front end).** On the Osmosis Map (`LearningPage.tsx`), above the tree and graph: curriculum before → now % for 24h / 7d / 30d, "N due for review", and the learning baseline line (have/need, days left or "estimating your pace"). No decline markers. A window shows ▲ only when its prior-blind gains exceed what chance alone gives across the concepts it compared (a one-sided test at 99 % with the sitting as the unit, `beyondChance`; review 7, S1′); otherwise they read "within chance" with the expected count over the window's comparisons (review 6, S1; feed toasts use the same gate over a 30-day window, see mastery-change-statistics.md "Chance gate"). Playwright e2e in `apps/web/e2e`.
  - *Review round 3, B2, and the strip review: which grader each number is.* before → now is the mean of the LIVE (anchored) grader's scores, which rise on their own; it is shown bare (no colour, sign or words). The label says so in the Progress page's words (`stripLabel` and the strip's other lines live in `progress-statistics-model.ts`, built from the same phrases as `anchoredLine`): "Before → now are the live grader's scores: each grading starts from the previous score, and the grader alone raises a score about +N points per grading, so they are not evidence of learning.", followed by a link "Measured change (prior-blind grader) →" to the Progress page. The only ▲ is "▲ N of M rose beyond grader noise (prior-blind)": `up` (`BLIND_GAIN`) out of `compared` (both against earlier measurements by the same grader prompt revision only, which the drift rule can cover; strip review B-R2b), since about 5 % of compared concepts rise by chance; the glyph is aria-hidden. While the server withholds gains for the grader's drift (`gainsWithheldForDrift`, the statistics module's drift rule; the web layer never computes it) no ▲ is shown and the line reads "prior-blind: no verdict yet (grader drift not measured)", with ": N of M rose beyond grader noise" (M = `compared`) when the window has some. Once drift is measured, `up` counts only rises that clear it (`blindGain`), and rises beyond noise that do not (`withheldForDrift`) read "prior-blind: no verdict yet: N of M rose beyond grader noise, not beyond the grader’s possible drift", beside a ▲ or instead of one, never as "no rise". Otherwise a window without a ▲ reads "prior-blind: no verdict yet (no concept measured twice by the same grader prompt without the previous score)" when `compared` is 0, else "prior-blind: no rise beyond grader noise (M concepts …)" (not "no change": `up` counts rises only). When all three windows say the same, the strip says it once. A first clear reading is the live grader's event: plain text "N first clear reading(s) (live grader)", never a ▲ or a coloured badge.
- **S6 Concept holdout.** `osmosis-concept-holdout`: one in five concepts by hash; excluded from the review queue AND from the turn's main lesson; a query shows no held-out concept in `taughtConceptIds` after the start time. Unit tests for both filters.
- **S7 GrowthBook.** A read-only datasource on the learner DB, a fact table on the view, an assignment query for the holdout, the experiment created, GrowthBook's own alert turned on; the coach experiment gets a phase filtered to the current timing version. If you lack GrowthBook admin access, record the exact blocker and move on.
- **S8 Live.** On dev.biztoolz.app: `bun scripts/gen-registry.ts`, the framework runtime `prepare` (`bun scripts/runtime.ts prepare`) under `flock /run/learner/prepare.lock`, restart only if env changed; the three RPCs answer live; `bun run gate` passes.

### learner-desktop (D)

- **D1** Contract pinned to the learner-server commit that has S2 to S4; `contract/PINNED_COMMIT` and `contract/contract.json` updated; `ContractTests` pass.
- **D2 Feed job.** `Mastery.swift`: a `Job` every 5 minutes calling `getMasteryNotifications(since:)`, with the last time seen kept in UserDefaults; a restart never re-shows a toast; failures back off through `Job`.
- **D3 Toast.** `MasteryToastController`, a copy of `MonologueToastController` (non-activating NSPanel, HUD material, 340 × 90, radius 18, `sharingType = .none`), with Open (deep link to `<web>/learner/osmosis?conceptId=<id>`), Nice and Not right; outcome sent with `recordNotificationFeedback`; no click within 8 s is `ignored`.
- **D4 Call hold and summaries.** No toast during a call; when the call ends, one toast or one summary; more than two at once is one summary.
- **D5 Tray.** A "🎓 Mastery" section after the learner-server lines with the learning baseline line; a coach baseline line under Speaking Coach; "waiting for learner-server" when offline; Settings › "Hold while I'm in a call".
- **D6** Positive only everywhere on the desktop.
- **D7 Tests.** Light/Medium tests for dedupe across restart, call hold, summary, feedback; `TrayMenuClickTests` and the tray UI test updated; all lanes green.
- **D8 Live.** Installed on Ben's Mac against the live server; one real notification shown end to end; its feedback row present on the server.

### Joint (J)

- **J1 Contract parity:** the desktop's pinned contract equals the server's `contract.json` for the new RPCs.
- **J2 Live end to end:** an assessment on dev (a reactive run, or one manual `startLearningConceptAssessment` on a concept Ben just practised) produces a toast on the Mac within 5 minutes; Open lands on the Map at that concept with the strip counting the gain; the feedback row exists.
- **J3 Adversarial review** against all ACs by a fresh-context reviewer in each repo, then a cross-check by the coordinator. Every finding fixed, or explicitly accepted by Ben.
- **J4** Status files in both repos show every AC accepted with evidence.

## Evidence time (migration 0018, 2026-11-11)

A reading has two times, and they answer different questions.

| Column | Means | Used by |
|---|---|---|
| `completed_at` | when the reading went live (the grader ran) | the notification feed's cursor and page order; the baseline pace (how fast readings are being collected) |
| `evidence_at` | when the learner said the newest thing the reading rests on | the progress strip (windows, before → now, up), the replay's evidence-week table, the rule for what is news |

Why: the grader works through archived conversations long after they happened. On dev the median counted reading was graded 33 days after its evidence (46 days after its newest cited message), so anything windowed by `completed_at` plotted the grading backlog. The strip showed 1.5 % → 4.4 % and 28 concepts up in 30 days on 2026-10-31; by evidence time it is 4.1 % → 4.3 % and 2.

Where `evidence_at` comes from (`evidence_basis`):

- `cited`: the newest message the assessment cites under `demonstrated`. `sourceId` is the id of an item in the run's own evidence snapshot, whose `occurredAt` is the message's `observed_at`.
- `evidence_set`: the assessment cites nothing (417 of 1,046 counted readings on dev: all medium, none with a `demonstrated` entry; the ids themselves always match). Then the newest learner-authored message in the run's evidence set, else the newest message of any role. This is an upper bound: the set can hold a recent message the grade does not turn on.
- `graded`: no usable time. `evidence_at` falls back to `completed_at` and `evidence_dated` is false. An epoch-zero time (1970) counts as missing.

An `unchanged` copy takes its origin's evidence time. The times are stored once per receipt in `learning_concept_assessment_evidence_times` by a trigger on the receipt insert (receipts are immutable), because the view must not read the ~240 kB run snapshot.

What is announced. The feed stays in completion order: `previous_best` and `had_clear` are over the readings that were live before, so a notification never changes after it is sent. On top of that a reading is announced only when it is **news**: its evidence is strictly newer than the evidence of every counted reading already live for the concept. So:

- a backfilled reading (old evidence, graded today) is never a gain or a first clear reading once a reading on newer evidence has been shown;
- a second grading of the same evidence that scores higher is not a gain;
- when it is news, every earlier-live counted reading rests on older evidence, so "best already shown" and "best on older evidence" are the same number;
- a reading with no evidence time behaves as before 0018.

The strip and the replay's evidence-week table are retrospective, so they use pure evidence order (`EVIDENCE_HISTORY`): the latest reading is the one on the newest evidence, and a gain is over the best reading on older evidence. `nowPercent` can therefore differ from the mean of the map's scores, which show the most recently graded reading.

Not changed: the feed's output shape and cursor; `learningBaseline` (tracking pace is about collection, so it stays on grading time). GrowthBook's fact table still uses `completed_at` as its timestamp; it should move to `evidence_at` (status file).
