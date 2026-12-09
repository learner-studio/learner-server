# Migration log

Learner was extracted from the Learning app inside the previous host's
monorepo. Source files and their hashes are in `MIGRATION-SOURCE.md`; this file
records what was ported, what changed shape on the way, and what was left
behind on purpose. Nothing was stubbed: every function in the registry is the
ported implementation, and everything not ported is listed below.

## Ported

| Area | Where it lives now | Notes |
|---|---|---|
| Learning domain code (lib, services, seeds, curricula) | `packages/core` | Import paths rewritten; behaviour unchanged. |
| LLM layer (providers, CLI harness, model catalog, Langfuse transport) | `packages/llm` | Langfuse credentials now come from `LEARNER_LANGFUSE_ENV_FILE` (default `/etc/learner/langfuse.env`). |
| 281 server functions (97 session, 143 sessionless, 10 void, 31 workflows) | `packages/server/src/functions` | Same RPC names (the export name), same input/output schemas, same scopes. 96 are exposed over `/rpc`. |
| Function framework (define, validation, scopes, sessions, RPC invoke) | `packages/server/src/runtime` | In-repo replacement: `defineFunction` / `defineSessionlessFunction` / `defineVoidFunction` / `defineWorkflow`; `buildRegistry` refuses duplicate names. |
| Durable workflows | Pikku's durable workflows (`packages/runtime-pikku`) | Steps checkpointed in `learner_workflow_steps`; a killed worker's run resumes on the next worker. Proven by `packages/runtime-pikku/tests/restart-recovery.test.ts` (SIGKILL/SIGTERM mid-step). |
| Queues (14) and schedules (10) | `packages/server/src/wiring/queues.ts` | Same names, handlers and worker settings. Schedules only run with `LEARNER_SCHEDULES_ENABLED=true`. |
| REST routes (17) | `packages/server/src/http/routes.ts` | `/api/learning/*`, playground, `/api/learning/hooks/:provider` (unauthenticated, as before), hindsight bridge (machine key required). |
| Auth | `packages/server/src/auth.ts` | Better Auth + API-key plugin, same `x-api-key` header. Admin scope comes from `LEARNER_ADMIN_EMAILS`, never from the key. |
| Native CLI hook | `clients/hook` | Same toggles, catalog parts, deferral/resume, trace outbox and health reports. `serverUrl` / `keyFile` may be set in `learning-hook.json` (env still wins). The regression and recovery tests are ported (`clients/hook/test`). |
| Learner web pages (Home, Progress, Live Feedback) | `apps/web` | Tailwind on the same glass tokens. |
| Learning admin pages (curriculum map with skill tree, Sigma knowledge graph, concept inspector and policy dialog; curriculum builder; conversation history; playground; vector experiment; concept assessment; hook health; index status) | `apps/web`, under `/learner/osmosis` (`/build`, `/history`, `/playground`, `/status`) | shadcn-style components in `src/components/ui`; sigma, graphology and React Flow kept. Old `/learning/*` links redirect. 19 web RPCs added to the contract. |
| Learning operator scripts and Hindsight runtime launchers | `scripts/learning`, `scripts/hindsight` | See "Scripts and scenarios" below. |
| Remote transcript upload (new) | `uploadTranscript` RPC | Offset-addressed, replay-safe chunks spooled under `LEARNER_TRANSCRIPT_UPLOAD_ROOT` (default `/var/lib/learner/transcript-uploads`), read by the transcript and lossless archives as extra roots. |
| Hindsight Python scripts | `scripts/hindsight` | Run with `/opt/learner-hindsight`, built from `vendor/hindsight` by `deploy/hindsight/install.sh` (2026-10-22). |
| Data: 71 Learning tables + `telemetry_outbox`, Learning workflow runs | `learner` database | See "Data copy" below. |

## Changed shape

- **Client contract.** `packages/contract` holds the wire schemas for the ten
  RPCs the hook and the web app call, plus the pure modules both sides share
  (context delivery, hook context, hook health, live hook packet, teaching
  policy, index status). Core re-exports them, so server code is unchanged.
  `tests/separation.test.ts` fails if either client reaches past the contract.
- **The hook no longer compiles in the concept catalog.** It caches the
  catalog the server sends (begin packet or `--catalog`) at
  `<traceDir>/catalog.json`; the catalog companions read that cache. Deferral
  during an outage needs a cached catalog; without one the hook fails open.
- **Hook paths are configurable** (`LEARNER_URL`, `LEARNER_HOOK_KEY_FILE`,
  `LEARNER_HOOK_CONFIG`, `LEARNER_HOOK_TRACE_DIR`). The default trace
  directory is new (`/root/.claude/learner-hook-traces`), so the new hook never
  shares `.off` markers or pending traces with the running one. Cutover must
  carry the `.off` markers across.
- **Curriculum generation** reads pages through `FirecrawlMarkdownReader`
  (`FIRECRAWL_API_URL`) instead of the host's crawler provider service.
- **Audit events** are structured log lines (`event: 'audit'`) instead of the
  host's audit table writer.
- **Provenance source hashes** in experiment manifests now name this repo's
  paths, so a manifest hashed here differs from one hashed on the old host.
- **Runtime role** comes from `LEARNER_RUNTIME_ROLE`; the role fence is a
  Postgres advisory lock. The admission pause file is
  `/run/learner/learning-admission-paused` (`LEARNING_PAUSE_FILE` overrides).
- **Workflow wires.** The previous host stored a run's owner under a
  framework-prefixed key. Copied runs were rewritten once after the copy so
  every wire names its owner `userId` (a one-off `UPDATE` on
  `learner_workflow_runs`, counted below); the engine has no read-side
  fallback.
- **Workflow runs copied from the previous host are never adopted.** The
  engine only re-dispatches runs it leased itself, so the one Learning run
  that was `running` in the source snapshot stays as copied.
- **Test runs** use `TMPDIR=/tmp` (`bun run test`): three ported tests assume
  `tmpdir()` is not `/var/tmp`, which is this box's default. Tests that build
  an isolated schema from a historical migration read vendored copies in
  `packages/core/test/fixtures/source-migrations`.
- **Env names:** the host's environment variable became `LEARNER_ENV`. The
  Learning MVP gate (`LEARNING_LOCAL_MVP_ENABLED`) is kept and set in
  `/etc/learner/learner.env`.

## Carried source commits

Commits that landed in the source after the snapshot are carried as their net
diff. The hashes are in `MIGRATION-SOURCE.md` under "Carried source commits".

- **46ee018d** (net diff `4e07317b~1..46ee018d`), carried 2026-10-21:
  - `LEARNING_ASSESSMENT_PRIOR_MODE=cold|warm` (default cold), frozen per run as `VectorTurnConfig.priorMode`.
  - The cold pass grades every matching turn in four parts, with no prior for part 0.
  - The validator stamps `nodeVersion` by conceptId, and the model schema no longer asks for it.
  - A canonical key-sorted concept version (`conceptVersion`), with `nodeVersionMatches` accepting both legacy hashes.
  - The new admin RPC `readmitLearningReactiveTargets`.
  - New tests: `learning-cold-pass.test.ts`, plus `learning-concept-version.test.ts`, which does a real JSONB round trip on `learner_test`.
  - These are shared definitions, so both runtimes carry the change.

## Two runtimes

Superseded 2026-11-13: the standalone runtime was deleted (see "Amendment 3");
Pikku is the only runtime. This section records how the two coexisted.

The operator's Amendment 2 (2026-10-21) has the shared definitions run under
two runtime packages. The framework one is the default, and
`LEARNER_RUNTIME=standalone` selects the other. `scripts/runtime.ts` makes the
choice; it never names the framework, and it falls back to standalone when the
adapter directory is absent.

- **`packages/runtime-pikku`.** Every wrapper and wiring file is GENERATED by
  `scripts/gen-wiring.ts` from the shared registry and from the
  route/queue/schedule tables. That covers one function wrapper per RPC name,
  plus wireHTTP, wireQueueWorker and wireScheduler. Workflow bodies are copied
  verbatim as `pikkuWorkflowFunc` files, so their DSL step names stay literal.
  There is no runtime registration. `scripts/generate.ts` runs the generator
  and then `pikku all`, and it fails on any CLI diagnostic.
- **Same rules under both runtimes.** Access checks and input parsing come from
  `packages/server/src/runtime/invoke.ts` in both. Privilege is always
  re-derived from the owning user (`sessionForUser`), never taken from the
  framework's own session mapping. Nested calls are internal (async context in
  `adapt.ts`), because the framework copies the caller's HTTP wire into every
  nested call. `/rpc/:name` keeps the `{data}` body.
- **Durable state shares one pair of tables.** Both runtimes write
  `learner_workflow_runs` / `learner_workflow_steps`. The framework's tables
  are renamed onto these by a Kysely plugin, and migration 0004 adds the
  framework's columns. pg-boss schemas are separate: `learner_boss` for
  standalone, `learner_pikku_boss` for the framework.
- **In-flight runs do not migrate between runtimes.** The standalone engine
  recovers only the runs it leased. The framework worker's boot recovery
  (`src/recovery.ts`) touches only runs carrying the graph hash that this
  runtime records at start, and only when every write predates the worker's
  boot. The framework's own stalled-run query treats a `running` step as
  proof of life, which is why its own recovery is not enough after a
  `kill -9`.
- **Observable differences.**
  - The hindsight bridge without a key answers 403 under the framework and
    401 under standalone.
  - Error bodies under the framework also carry `name` and `errorId`; the
    message text is the same.
  - A 500 under the framework is now opaque (`exposeErrors: false`), as it is under standalone. Until
    2026-10-22, outside NODE_ENV=production, the framework returned the error's message and stack.

### Incident: first framework worker boot (2026-10-21)

The first boot of the framework worker ran with an earlier recovery that had
no graph-hash guard. It resumed run `8b6ed5ff`, a copied
`learningIncrementalGradingWorkflow` run that was still `running`:

- It enqueued about 100 grading jobs, and about two model calls started.
- I killed the worker with `kill -9` within seconds, and no model processes
  were left behind.

Cleanup:

- Deleted the one step-history row it wrote (`2bed3b17`).
- Dropped the `learner_pikku_boss` schema, which held 101 jobs.

Step `baba6977` of that run keeps `updated_at = 2026-10-22 00:15:21`. The
previous value is unknown, because the copy does not record it.

Nothing in the source database was touched. The fix is the graph-hash guard
described above.

## Amendment 3 (2026-11-11): Pikku-native

The owner reversed Amendment 2's "installs without Pikku". Learner is
Pikku-native: Pikku is bundled with Learner on release, supporting it is the
priority, and Pikku's own tests and checks must pass from now on. This is
Decision 1 of the 2026-11-10 Pikku starter-layout plan (superseded by ALL-41 and
removed; in git history), now taken.

- **Code and docs may name and import Pikku.** `tests/separation.test.ts` no
  longer confines it to `packages/runtime-pikku`. It still keeps the hook, the
  uploader and the web app on `@learner/contract` only, and the contract on
  zod only.
- **New work targets the Pikku runtime only**, built from Pikku constructs
  (workflows and steps, queues, schedules).
- **One runtime (2026-11-13).** The standalone runtime (Hono API, its own
  pg-boss worker and durable engine) is deleted. Its tests either had a Pikku
  twin (reactive stall check, spaced-repetition experiment), are covered by
  `restart-recovery.test.ts` (kill -9 resume), or moved onto Pikku
  (`settle-abandoned-runs.test.ts`). Left in the database, unused:
  `learner_workflow_runs.lease_owner` / `lease_until` and the `learner_boss`
  pg-boss schema.
- **Release scope.** The downloadable release is the application plus the
  lightweight Pikku runtime basics, vendored in. It does not include the test
  suite or any development tools: the Pikku CLI and code generator, the
  Console, scenario and test tooling. Pikku's tests and checks are a
  development and CI gate, not release content. Two rules follow:
  1. Generated wiring is produced at build time and shipped, because the code
     generator is not in the release. Gap: `scripts/runtime.ts` runs the
     `prepare` codegen at start today; the release build must change that.
  2. Runtime code never imports a dev-only Pikku package.
- **Diagnosis.** The Console and the workflow graph are development-box
  diagnosis tools, not release features. Today the Console is NOT installed
  (Pikku CLI 0.12.218+ replaced it with Studio, which learner does not
  scaffold), so on the dev box the diagnosis tools are
  `pikku meta workflows list/get` (static step graphs) plus the run tables
  (`learner_workflow_runs`, `learner_workflow_steps`) for run state. Health
  signals (hook health, reactive grading health) must work without any of
  them, in the app's own health surface.

## Scripts and scenarios

The scenarios belonged to the previous host's end-to-end harness, which was not
ported. Each one was either ported as a `learner_test` integration test, or
left behind because its workflow is covered elsewhere:

- the shared workflow it drives is ported;
- `bun run gate` covers the API, the queues and durable workflows end to end.

| Source | Now | Notes |
|---|---|---|
| scripts/learning-turn-count-audit.ts | scripts/learning/turn-count-audit.ts | Read-only. Proven on `learner`. |
| scripts/learning-playground-export.ts | scripts/learning/playground-export.ts | Proven on `learner`: 181 runs, 0 steps, because historical steps were not copied. |
| scripts/learning-context-ablation-export.ts | scripts/learning/context-ablation-export.ts | Read-only. Proven on `learner`. |
| scripts/learning-hindsight-cohort.ts | scripts/learning/hindsight-cohort.ts | Output goes to /var/lib/learner/learning-experiments/. |
| scripts/learning-hindsight-pilot-prepare.ts (+ test) | scripts/learning/hindsight-pilot-prepare.ts (+ test) | |
| scripts/learning-vector-selection-audit.ts | scripts/learning/vector-selection-audit.ts | Needs `LEARNER_HINDSIGHT_DATABASE_URL`. |
| scripts/learning-seed-v1-reconcile-hindsight.ts | scripts/learning/seed-v1-reconcile-hindsight.ts | Writes to `learner`. |
| scripts/learning-prompt-ab-dashboard.ts | scripts/learning/prompt-ab-dashboard.ts | Needs the Langfuse env. |
| scripts/learning-freeze-blinded-prompt-ab.ts | scripts/learning/freeze-blinded-prompt-ab.ts | |
| scripts/learning-active-archive-probe.ts | scripts/learning/active-archive-probe.ts | Calls the API on :3010 and enqueues work. |
| scripts/learning-exposure-integration.ts, learning-hindsight-consolidation-trigger-integration.ts | scripts/learning/isolated-suites.ts | Prints its plan unless given `--run`, which creates disposable databases (operator approval needed). |
| scripts/learning-hindsight-runtime-lifetime.sh, learning-seed-v1-hindsight-runtime.sh, learning-hindsight-agy-runtime.sh (+ runtime test) | scripts/hindsight/{runtime-lifetime,seed-v1-runtime,agy-runtime}.sh, runtime.test.ts | |
| scripts/learning-seed-v1-hindsight*.test.py | scripts/hindsight/ | They run only under the Hindsight venv and are not part of `bun run test`. |
| scripts/learning-claude-hook.test.ts, learning-hook-recovery.test.ts, learning-hook-recovery.preload.ts | clients/hook/test/ | |
| scenarios/learning-hook-health | packages/server/src/functions/learning/learning-hook-health.integration.test.ts | |
| scenarios/learning-curriculum (graph half) | packages/server/src/functions/learning/get-learning-graph.integration.test.ts | The turn-context half calls a model. |
| scripts/learning-claude-hook.ts, learning-hook-recovery.ts | left behind | Already ported as `clients/hook/src`. |
| scripts/learning-worker.ts, learning-worker-build.ts | left behind | The previous host's worker and its release tooling, replaced by the runtime packages. |
| Browser checks and reviews of the previous host's UI | left behind | These are the curriculum-build, graph-dataset, playground and seed-v1 checks, the cycle reviews, the node-evidence proof and the vector review. The new UI has its own Playwright e2e tests (`apps/web/e2e/*.e2e.ts`). |
| Dated one-off publications | left behind | These are the cycle and vector-turn reports, the flash-abc proofs, the model-ab preflight, the blinded-review recorder, node-evidence selection, and the rolling audit and monitor. Their results stay in the previous host's `docs/experiments`. |
| scripts/learning-agy-context-fidelity-probe.ts | left behind | A one-off transport diagnostic that calls a model. |
| scripts/learning-vector-turn-probe.ts, learning-vector-dev-deploy-monitor.ts | left behind | They drive the previous host's scenario harness and deploy. |
| scripts/learning-hindsight-native-pilot.py (+ test) | left behind | The ported native-pilot workflow does not invoke it. |
| Scenarios that call models | left behind | classifier-native-schema, cli-vector-e2e, the concept-tag variants, gradual-assessment, hindsight-native-pilot, hook-delivery, incremental-grading-experiment, mastery-model-comparison, seed-v1, three-turn-effort, curriculum-generation-probe, and the concept-assessment probe. |
| Scenarios that need a running API and worker | left behind | archive-coalescing, concept-tag-experiment, concept-tag-readiness, hindsight-realtime-consolidation, outcome-steering, playground, prompt-ab-audit, reactive-consolidation, worker, the transcript and lossless archives, exposure, feedback-traces, live-feedback and curriculum-generation. `bun run gate` and the core service tests cover these paths. |
| Scenarios that assert the operator's real data | left behind | hook-context, node-evidence, vector-turn-evidence, semantic-index, prompt-ab, incremental-grading, exposure-parity, and the concept-assessment maintenance half. |
| Scenario helpers (_learning-vector-turn-proof, _learning-worker-lifecycle, learning-vector-turn-proof.test) | left behind | Helpers for the scenario harness. |

## Left behind, and why

| What | Why |
|---|---|
| The host's generated-graph test for the native Hindsight pilot | Tested the old framework's code generator output, which no longer exists. The pilot workflow itself is ported. |
| `learning-worker-runtime.test.ts` | Tested the old process-role plumbing that was rewritten (`learning-worker-runtime.ts`). Role behaviour is covered by the worker smoke. |
| The typesafe credential wire | A framework credential-injection hook. The typed-decision provider reads `TYPESAFE_API_KEY` through Pikku's `secrets` (ALL-41; before it, from `LEARNER_TYPESAFE_ENV_FILE` directly); the units load `/etc/learner/typesafe.env` as an `EnvironmentFile`. |
| Steps of terminal (completed/failed/cancelled) Learning workflow runs | Runs are copied with output and error; their step rows are history only, and the engine never replays a terminal run. Steps of non-terminal runs are copied. |
| Non-Learning workflow runs | Not Learning data. |
| Storybook stories for the Learner and Learning pages | No Storybook in this repo. The render-only Playwright smokes that stood in for them were removed on 2026-10-27; the behavioural `apps/web/e2e/*.e2e.ts` tests remain. |
| Provider brand icons on the admin pages | Replaced by text badges. |
| Users other than the operator; sessions and accounts | Only the operator's `user` row (and any user a Learning row references) is copied. Sessions are not: sign in again. API keys are minted fresh (`packages/server/scripts/mint-api-key.ts`). |

## Data copy

`scripts/copy-learning-data.ts` copies inside one exported repeatable-read
snapshot of the source database (read-only), so the source counts describe
exactly the rows copied. Per-table results are recorded below.

Copy run: 2026-10-21 22:56–23:35 UTC (the first attempt loaded every table,
then failed on the workflow-run query and lost its snapshot; it was re-run
from scratch with `--reset`). Verified with `scripts/verify-copy.ts`:

Source snapshot 0000005F-00AD2CB7-1: 72 tables, 52,061,249 rows, 0 mismatches

| table | source | learner | match |
|---|---:|---:|---|
| learning_active_archive_notifications | 5612 | 5612 | yes |
| learning_active_archive_sessions | 5 | 5 | yes |
| learning_archive_blobs | 119689 | 119689 | yes |
| learning_archive_checkpoints | 150497 | 150497 | yes |
| learning_archive_errors | 382921 | 382921 | yes |
| learning_archive_runs | 67653 | 67653 | yes |
| learning_archive_sources | 135377 | 135377 | yes |
| learning_archive_version_chunks | 5255152 | 5255152 | yes |
| learning_archive_versions | 82272 | 82272 | yes |
| learning_cli_vector_e2e_runs | 3 | 3 | yes |
| learning_concept_assessment_active | 1 | 1 | yes |
| learning_concept_assessment_attempts | 7248 | 7248 | yes |
| learning_concept_assessment_cache | 759 | 759 | yes |
| learning_concept_assessment_receipts | 12769 | 12769 | yes |
| learning_concept_assessment_runs | 12802 | 12802 | yes |
| learning_concept_edges | 2794 | 2794 | yes |
| learning_concept_tag_budgets | 3 | 3 | yes |
| learning_concept_tag_experiments | 16 | 16 | yes |
| learning_concept_tag_items | 937 | 937 | yes |
| learning_concept_tag_reservations | 63 | 63 | yes |
| learning_concepts | 1585 | 1585 | yes |
| learning_consolidator_prompt_experiments | 17 | 17 | yes |
| learning_consolidator_prompt_exports | 1447 | 1447 | yes |
| learning_curricula | 3 | 3 | yes |
| learning_curriculum_generation_runs | 2 | 2 | yes |
| learning_curriculum_lanes | 34 | 34 | yes |
| learning_curriculum_module_concepts | 1595 | 1595 | yes |
| learning_curriculum_module_dependencies | 254 | 254 | yes |
| learning_curriculum_modules | 183 | 183 | yes |
| learning_curriculum_sources | 6 | 6 | yes |
| learning_episode_artifacts | 0 | 0 | yes |
| learning_exposure_imports | 16515 | 16515 | yes |
| learning_exposure_observations | 397747 | 397747 | yes |
| learning_exposure_projection_cursors | 5953 | 5953 | yes |
| learning_exposure_work | 5951 | 5951 | yes |
| learning_extraction_benchmark_cases | 2471 | 2471 | yes |
| learning_extraction_benchmark_results | 2103 | 2103 | yes |
| learning_extraction_benchmark_runs | 63 | 63 | yes |
| learning_extraction_human_reviews | 0 | 0 | yes |
| learning_extractor_config | 1 | 1 | yes |
| learning_feedback_traces | 645 | 645 | yes |
| learning_hindsight_agy_bridge_requests | 0 | 0 | yes |
| learning_hindsight_consolidation_triggers | 0 | 0 | yes |
| learning_hook_events | 1260 | 1260 | yes |
| learning_hook_health_events | 13 | 13 | yes |
| learning_index_admission | 1 | 1 | yes |
| learning_index_notifications | 387610 | 387610 | yes |
| learning_live_feedback_turns | 702 | 702 | yes |
| learning_outcome_steering_dimensions | 0 | 0 | yes |
| learning_outcome_steering_evaluations | 0 | 0 | yes |
| learning_outcome_steering_evidence | 0 | 0 | yes |
| learning_playground_response_attempts | 2 | 2 | yes |
| learning_playground_response_receipts | 2 | 2 | yes |
| learning_reactive_admission | 1467 | 1467 | yes |
| learning_reactive_admission_settled_20261021 | 192 | 192 | yes |
| learning_reactive_embeddings | 8 | 8 | yes |
| learning_reactive_notifications | 38844 | 38844 | yes |
| learning_reactive_routes | 7309 | 7309 | yes |
| learning_reactive_settings | 1 | 1 | yes |
| learning_reactive_targets | 1273 | 1273 | yes |
| learning_semantic_index_chunks | 14206 | 14206 | yes |
| learning_semantic_index_members | 44539650 | 44539650 | yes |
| learning_semantic_index_messages | 17638 | 17638 | yes |
| learning_semantic_index_operations | 2836 | 2836 | yes |
| learning_semantic_index_runs | 3401 | 3401 | yes |
| learning_transcript_archive_checkpoints | 375 | 375 | yes |
| learning_turn_context_decisions | 5 | 5 | yes |
| learning_vector_arrivals | 12579 | 12579 | yes |
| learning_vector_turn_assessments | 8034 | 8034 | yes |
| learning_vector_turn_experiments | 7174 | 7174 | yes |
| telemetry_outbox | 20875 | 20875 | yes |
| @workflow_runs(learning*) | 322644 | 322644 | yes |

After the copy:

- 9,868 copied workflow wires had their owner key renamed to `userId`; 0 remain.
- `user` rows copied: the operator and `ada@scenarios.biztoolz.app` (a
  scenario fixture user that Learning rows reference). `canonical-index` is a
  pseudo-owner used by the semantic index, not a user.
- `@workflow_runs(learning*)` counts Learning runs; steps were copied only for
  the one non-terminal run.

## Open problems

- **Concept assessment (resolved 2026-10-22).** The operator granted `learner` read access to
  `hindsight.public.biztools_learning_vectors`:
  - The view has no `security_invoker` option, so no grants on its base tables were needed.
  - Reads use a read-only connection.
  - `typesafe.env` and `langfuse.env` now exist.

  Proven under the standalone runtime with `worker --once`:
  - Assessment `533ca2dc` (workflow run `3c47ddc6`) on `programming-errors-tests--exception` made one codex call
    (15 s, 17,477 input tokens).
  - The worker was killed with `kill -9` while paused after the checkpointed model step.
  - A second `worker --once` resumed the run at the publish step. The model step was not repeated: it shows
    one attempt and one `learning_concept_assessment_attempts` row. The run ended `completed`.

  Under the default pikku runtime:
  - Assessment `1c4bd278` (workflow run `6c78d96d`) ran on `hci-accessibility--color-contrast`.
  - It made one codex call: 13.6 s, 15,970 input and 1,680 output tokens.
  - `LEARNER_FAULT_PAUSE_AFTER_STEP_RPC` held the model step after its receipt was written but BEFORE the
    framework checkpointed it. At that point the step row still said `running`.
  - Worker pid 1558735 was killed with `kill -9`.
  - New worker pid 1563793 recovered the run at boot (`workflow-recovery`), replayed the step in place, and
    finished `completed`. The replay found the receipt, so there is still one attempt row and the model was
    not called twice.

  An earlier pikku run on `programming-errors-tests--exception` (workflow `464fb7bb`) ended `unchanged`: the
  evidence cache answered, so no model was called.

  `scripts/learning/vector-selection-audit.ts` proves the read path, read-only with 0 paid calls. Audit
  `13db4b4b` passed against the native bank: 470 concepts, 7,183 sources, 0 mismatches.
  - Live `relevant`/`all` experiments since the carry keep only the latest 50 turns, so they are not
    exhaustive.
  - The audit refuses those by design (`turns != matchingTurns`), and only the exhaustive experiments of
    2026-09-07 qualify.
- **The assessment budget refuses large concepts.** Live evidence for some concepts now exceeds the
  400,000-byte prompt budget, and `prepare` refuses rather than truncate (see TODO.md).
- **Opt-in integration suites** gated by their own `*_TEST_DATABASE_URL`
  variables still expect purpose-built databases: the exposure suites
  `TRUNCATE` a table that the full schema references by foreign key, so
  they fail against `learner_test`. With those variables unset (the default)
  they skip, as on the previous host.
- **Sign-in for people** needs `LEARNER_GOOGLE_CLIENT_ID/SECRET` and the
  Learner origin registered as a Google OAuth redirect. Until then the web
  app works only with a machine key header (the smoke uses one).
