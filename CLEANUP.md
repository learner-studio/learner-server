# Cleanup log: decisions that took this repo off the Pikku path

Each entry is a choice that made learner drift from how a Pikku project is meant to be built. The goal is to see,
later, which of them Pikku could refuse or warn about with a gate (a CLI diagnostic, a `pikku db check` rule, a lint),
so the next project cannot make the same move silently. Add an entry whenever you find one; mark it fixed with the
commit that removed it.

Format: **What** (what the repo does or did) · **Why it hurt** · **Gate idea** (what Pikku could check) · **Status**.

## Runtime and wiring

1. **A second runtime beside Pikku.** Learner was extracted with its own runtime (Hono API, own durable engine, own
   pg-boss worker); Amendment 2 required it to install without Pikku, so Pikku was added as a generated layer over
   learner's own `defineFunction`/`defineWorkflow` registry (`gen-wiring.ts`, `gen-registry.ts`, `/rpc` adapter).
   Amendment 3 reversed that, but only the standalone runtime was deleted; the starter-layout plan
   (2026-11-10) was never carried out.
   · Hurt: every Pikku tool (`pikku db`, `dev`, `serve`) assumes the template layout and breaks on learner.
   · Gate: warn when wirings are generated from a non-Pikku registry, or when `srcDirectories` contain functions
     defined through a wrapper instead of `pikkuFunc`.
   · Status: fixed in e98ee1e (every function is `pikkuFunc`/`pikkuSessionlessFunc`/`pikkuVoidFunc`/
     `pikkuWorkflowFunc`, wired by hand in `src/wirings/*.wiring.ts`; `/rpc` is Pikku's `scaffold.rpc`); the own
     entry points are #5.
2. **Learner's own service interfaces over Pikku's** (`core/src/runtime/types.ts` WorkflowService, QueueService,
   WorkflowRunService), with subclasses in `runtime-pikku/src/transport.ts` translating between the two shapes.
   · Hurt: two contracts for one service; every Pikku change needs a translation update.
   · Gate: flag a project type that re-declares a Pikku core service interface under the same name.
   · Status: fixed in 8bcc867: core imports `WorkflowRun`/`WorkflowRunService`/`WorkflowService`
     from `@pikku/core/workflow` and `QueueService` from `@pikku/core/queue`; services are plain
     `PgKyselyWorkflowService`/`PgKyselyWorkflowRunService`/`PgBossQueueService`; the owner is read as
     `wire.pikkuUserId`. The one behaviour a subclass added (parent run from the calling step) is a core patch, #22.
3. **Pikku's workflow tables renamed** to `learner_workflow_*` by a Kysely plugin, because learner code queries them
   directly.
   · Hurt: hides Pikku's schema behind a rewrite; Pikku tooling and docs no longer match the database.
   · Gate: `pikku db check` reports framework tables missing under their own names.
   · Status: fixed in 1a88655: `pikku db generate` wrote `0047-pikku-runtime.sql` (Pikku's
     workflow, session, secret, deployment and scope tables); `0048_workflow_state_to_pikku.sql` moves every
     `learner_workflow_*` row onto them (idempotent; an old wire's `userId` gains `pikkuUserId`), keeps learner's two
     extra lookups as indexes, and drops the old tables; the plugin, the four `tables.ts` declarations and every
     `learner_workflow_*` query are gone. The source-migration fixtures are back to the original names.
4. **Pikku bug workarounds as service subclasses** instead of patches with upstream reports
   (runWorkflowJob serialisation, findStalledRunIds, claimStepForExecution).
   · Hurt: the fix is invisible to Pikku and survives after upstream fixes it.
   · Gate: none in Pikku; repo rule: framework fixes are `patches/` with an upstream draft.
   · Status: fixed in 06f5067 (patches/, docs/upstream/); the subclass's last override went in step 4 (#22).
5. **Own entry points** (`scripts/runtime.ts`, `bin/api.ts`, `bin/worker.ts`, `bun --watch`, codegen run at start)
   instead of `pikku dev` / `pikku serve`.
   · Gate: warn when a project has a server entry that is not a Pikku one.
   · Status: fixed in 354b352 (`scripts/runtime.ts`, `bin/api.ts`, `bin/worker.ts`, `bin/sim-worker.ts` and the codegen
     freshness stamp deleted; `pikku dev` / `pikku serve` / the standalone build run learner, the worker's boot is
     `src/lifecycle.ts`, the sim worker is the worker with `LEARNER_SIM=true`). Left off-template: #24 to #27.

## Config, secrets, auth

6. **Config and secrets from `process.env` through learner's own `loadConfig`**, not Pikku's variables and secrets
   services; a second `config.ts` in `packages/server/src` that the CLI finds first.
   · Hurt: `pikku db generate` loads the wrong file, gets no `createConfig`, and the auth factory crashes
     (`config.secret` undefined).
   · Gate: error when a `config.ts` found by the CLI does not export `createConfig`; warn on `process.env` reads
     outside `config.ts`.
   · Status: partly fixed: `createConfig` reads the variables service (and the process environment when the
     standalone build passes none), and the auth secret is read through `secrets` (#7). In 65e9bb4 (review 1) the
     TypeSafe and GrowthBook read keys moved from learner's own env-file reader (`lib/env-file.ts`, deleted) to
     `defineSecret` (`src/secrets.ts`) read in the services factory (Pikku keeps `secrets` out of function bodies),
     and one database variable (`DATABASE_URL`) replaced `LEARNER_DATABASE_URL`. Open: `services.ts` and
     `sim-environment.ts` still read `process.env` for feature switches and paths (ALL-38 moves the switches to flags).
7. **Auth factory reads a custom `authConfig` service** instead of `secrets`/`variables`; `pikkuBetterAuth`
   imported from the package, not `#pikku/auth`.
   · Gate: the CLI already warns "could not statically find a betterAuth({...}) call"; make that an error.
   · Status: fixed: the factory reads `BETTER_AUTH_SECRET` and `GOOGLE_OAUTH` through `secrets`, imports
     `pikkuBetterAuth` from `#pikku/auth` (typed secrets), and calls `betterAuth({...})` itself over `authOptions`, the
     options it shares with `createAuth` (the key-minting script and tests); Google sign-in is the factory's alone.
     `pikku db generate` no longer warns.

## Database

8. **Own migration runner** (Kysely `Migrator`, ledger `learner_migrations`, migrations under
   `packages/server/src/db/migrations`) instead of `db/postgres` + `pikku db migrate`.
   · Hurt: `pikku db check` flags the foreign ledger; `generate` writes where nothing applies it.
   · Gate: `pikku db check` errors on a migrations folder or ledger table it does not own.
   · Status: runner removed in the ALL-41 step 2 commit (`pikku db migrate` via learner/scripts/migrate.ts). Since
     2dc6a66 (review 1, H3) migrate.ts adopts an old-runner ledger into `sql_migrations` (each file's hash, one locked
     transaction) before `pikku db migrate`, so no database needs a commit-pinned `pikku db baseline`. That
     adoption is learner code off the Pikku path; it can go once no database with `learner_migrations` is left
     (the live box after its cutover, learner_sim, any dev clone).
9. **Hand-written auth tables** (`0003_auth.sql`) instead of Pikku's generated Better Auth migration.
   · Status: settled: `pikku db generate` (against a database migrated from db/postgres) reports "better-auth is
     already covered by existing migrations": the tables Pikku derives from `auth.ts`'s options are the ones 0003
     builds. 0003 stays as written, since its hash is recorded in every database's `sql_migrations`; any later
     change to the Better Auth options or plugins is written by `pikku db generate`, never by hand.
10. **kysely-codegen types** (`core/db/db.types.ts`) instead of `pikku db types`.
    · Hurt: the committed file had drifted: about 40 tables (Pikku's runtime, desktop, devices, sim, drift panel)
      were missing, and CHECK-constrained columns were plain strings.
    · Status: fixed: `core/src/db/db.types.ts` re-exports, type-only, the schema Pikku generates from db/postgres
      (`packages/functions/.pikku/db/schema.gen.ts`, written by prepare without a database); `kysely-codegen` is
      gone. Its CHECK types caught two loose writes in the curriculum store (`scale`, an edge's `kind`).
11. **23 tables only `declareOnly`** in `db/tables.ts`, because their column types (numeric, smallint, bytea, date,
    arrays, identity/serial) have no word in the declaration API.
    · Gate: in Pikku, not learner: extend `defineTables` column types.
    · Status: open.
13. **Learner opened its own Postgres pool** (`DatabaseHandle.pool`, `workflowKysely` in `transport.ts`, a pool per
    bin) instead of using the `kysely` that `pikku dev`/`serve` inject from `DATABASE_URL`.
    · Hurt: two pools per process with different plugins and sizes (`LEARNER_POOL_MAX` 20 vs Pikku's 10); the
      runtime's connection is not the one the code uses.
    · Gate: warn when `createSingletonServices` builds a Kysely/Pool while `existingServices.kysely` is present.
    · Status: fixed in f320e14 (services bind to the injected kysely; the bins still build it until step 6).
16. **Learner's services hand back their own `kysely`** (the DatabaseHandle's CamelCase view over the injected one)
    instead of the injected instance; Pikku warns "createSingletonServices returned its own kysely" at every boot.
    · Hurt: two plugin chains over one pool; the framework's coercion plugin is dropped for learner queries.
    · Gate: the warning exists; make it an error outside `allowShadowedServices`.
    · Status: fixed in 8bcc867: `databaseOf` takes the injected (CamelCase) instance as the handle's
      `kysely`, so the services return the runtime's own object.

## Tests and tooling

12. **Agents patched the glue instead of the plan.** For example, the duplicate-migration-number check written
    into the custom runner on 2026-12-05, hours before the runner was due to be deleted.
    · Gate: repo rule: before changing anything under a path the plan deletes, check the plan.
    · Status: reverted.
14. **The runtime package's tests were outside its tsconfig** (`runtime-pikku/tsconfig.json` included only `src` and
    `scripts`), so `bun run typecheck` never saw them; moving them surfaced about 30 type errors against the services
    they boot.
    · Hurt: tests drift from the types they exercise, and the drift shows only at run time.
    · Gate: repo rule / template default: the package tsconfig includes `test/`.
    · Status: fixed: `packages/functions/tsconfig.json` includes `test/`. Its 36 errors were type drift, but one hid a
      real gap: child-claim's "killed between starting the child and recording it" passed `true` for the options, so the
      child was never left unrecorded and the test repeated another case; it now passes `{ unrecorded: true }`.
15. **Device users carry the scope `app`**, a name Pikku reserves for virtual users, with test devices confined by a
    second scope `test-device` instead of a hierarchical `device:test`.
    · Gate: the CLI errors on a function scoped to a reserved scope name.
    · Status: fixed in e98ee1e: `defineScope` declares `device` > `device:test` > `device:test:mastery`;
      admins also hold `device:test:mastery`. The one rule left in the middleware: a confined credential (`ci-mint`,
      `device:test`) cannot call a function that names no scope.
17. **Inputs relied on zod at run time.** Learner's adapter parsed every input with its zod schema; Pikku validates
    against the generated JSON Schema and fills top-level defaults only, so `.refine`/`.superRefine`, `.trim()`,
    `.transform` and nested `.default` never run. The hook, desktop and experiment entry points parse their own
    request input first with `parseInput(Schema, raw)` (`src/lib/parse-input.ts`, 23 calls), which answers 422
    (Pikku's `UnprocessableContentError`) like Pikku's own validation; step bodies parse what a workflow passed on
    with `Schema.parse` (7 calls), whose failure stays a 500 or a failed step (review 2, N2); the playground steps rely on
    `startLearningPlaygroundTurn`, their only starter, having parsed it.
    · Hurt: dropped silently: no diagnostic, and the body sees unparsed data.
    · Gate: in Pikku: warn (PKU) when an input schema holds a refinement, transform or nested default that the JSON
      Schema cannot carry, or run the Standard Schema validator when the schema is one.
    · Status: worked around in e98ee1e; no Pikku option exists (the runner never reads `funcConfig.input`), upstream
      draft `learner/docs/upstream/pikku-zod-input-semantics.md`.
18. **A step's result is typed from its JSON Schema**, where a default makes the field optional, so a workflow that
    returns a step's result does not match its own zod output (3 workflows now `Output.parse(result)`).
    · Gate: in Pikku: type step outputs from the schema's output side.
    · Status: worked around in e98ee1e; open upstream.
19. **Functions nothing reached were kept alive by generated shims** (`getLearningGraphCli`,
    `startLearningExtractionBenchmarkCli`, `chunkLearningIndexStep`, `prepareLearningVectorBatchStep`,
    `scheduledLearningHindsightRealtimeConsolidationReconciliation`): the shims wired every registry entry, so PKU563
    never fired.
    · Status: deleted in e98ee1e.
20. **A workflow started only by a test** (`learningSpacedRepetitionExperimentWorkflow`): PKU563 counts starts in
    function bodies only and has no option or test-only wiring. It gained an admin starter,
    `startSpacedRepetitionExperiment`, that refuses any database whose name does not end in `test`.
    · Gate: in Pikku: count a literal start in a `srcDirectories` test file as a use.
    · Status: settled (owner, 2026-12-08): keep the admin starter; the experiment stays.
21. **A provenance file list names a file that does not exist** (`packages/harness/src/langfuse-export.ts` in
    `learningPromptAbWorkflow`'s audit export, already so before ALL-41; reading it throws).
    · Status: fixed: the list is `PROMPT_AB_CODE_FILES`, naming `packages/llm/src/harness/langfuse-export.ts`;
      learning-prompt-ab-separation.test.ts "every file an experiment freezes exists" fails on the old path.
22. **The parent run was put back by a service subclass.** Pikku's `rpc.startWorkflow` names the calling step's run
    as parent only when no `options.wire` is passed; learner always passes one (the owner), so a
    `LearnerWorkflowService.startWorkflow` override re-added `parentRunId` from learner's own call scope.
    · Hurt: a second source for a fact the framework already holds (`wire.workflowStep`), invisible upstream.
    · Gate: none in Pikku; repo rule as #4.
    · Status: fixed in 8bcc867: `patches/@pikku%2Fcore@0.12.166.patch` (rpc-runner merges the parent
      into an explicit wire), upstream draft `learner/docs/upstream/pikku-rpc-start-workflow-parent.md`; proof:
      restart-recovery "names that step's run as its parent" fails without the patch. Fixed upstream in core 0.12.170:
      patch and draft removed (ALL-398).
23. **Two `pikkuServerLifecycle` exports, and Pikku silently ran neither.** The sim test's worker hands its stubs in
    as a `--platform-services` module whose `serverLifecycle` the inspector also found in `srcDirectories`; with two
    candidates `appLifecycleFactory` picks none, so the worker started with no queues and no fence, and no message.
    · Hurt: every restart test timed out; nothing pointed at the lifecycle.
    · Gate: in Pikku: error (or at least warn) when more than one app lifecycle is found.
    · Status: worked around in 354b352: `pikku.config.json` `ignoreFiles` adds `**/*.fixture.ts` (the defaults kept).
24. **`pikku dev` / `pikku serve` bind 127.0.0.1 only**, with no option, while the standalone build reads `HOST`.
    · Hurt: a dev server in a container cannot be reached from another one.
    · Gate: none needed once upstream: a `--host` option, or `HOST` as the standalone reads it.
    · Status: worked around in 354b352: `patches/@pikku%2Fcli@0.12.221.patch` (both commands read `HOST`, default
      127.0.0.1). Fixed upstream in CLI 0.12.225 (`--host`): patch and draft removed (ALL-398).
25. **The default inspector cannot load learner's Zod schemas under Bun** ("Could not convert Zod schema … without
    Node"; 179 schemas fail, so `pikku serve`'s boot inspection fails), and `inspector` is refused as a
    `pikku.config.json` key although `--inspector`'s help names that key.
    · Hurt: every Pikku command needs `PIKKU_INSPECTOR=go` from the environment (package scripts, units, tests).
    · Gate: in Pikku: accept the config key the help names; make the default inspector load these schemas.
    · Status: open (`PIKKU_INSPECTOR=go` in `bun run pikku|dev|start|...`, the units and `test/pikku-serve.ts`).
26. **`pikku serve` runs a codegen inspection at boot** (`meta functions list` in a child), so a server started with
    it needs the CLI and the source. Accepted for development (owner, 2026-12-05); the release is the standalone build.
    · Gate: none; repo rule: `serve` is never a release entry point.
    · Status: accepted.
27. **Two roles from one build by an environment variable** (`LEARNER_RUNTIME_ROLE`), not two Pikku backends. Pikku's
    multi-backend `pikku dev` runs one process per backend, but nothing tells `createConfig` or the lifecycle which
    backend it serves, and the standalone build would ship one binary per backend. So both roles run the same
    server; the worker's HTTP port is unused (`--port 0`), and on the dev box it runs `pikku dev --serveOnly
    --no-watch`, a flag Pikku made for its own backend children, so that only the API's process writes `.pikku`.
    · Hurt: the worker reloads changed function files but not new wiring until a restart; a second process
      reading `.pikku` while another writes it (deploy starts the worker after the API is healthy for this).
    · Gate: in Pikku: hand the served backend's name to `createConfig`/the lifecycle; a documented "serve only, no
      codegen" mode for a second process of one backend.
    · Status: open.
28. **A Pikku recovery gap filled in learner's boot.** A step's retry is two writes (`setStepError`, then
    `createRetryAttempt`); a process that dies between them leaves the step `failed` with attempts left, and replay
    then fails the run. The worker's lifecycle (`afterStart`, under the role fence) gives every such step its retry
    before Pikku's recovery starts.
    · Hurt: a fix-up Pikku does not know about, in learner's boot.
    · Gate: in Pikku: replay takes back a failed step with attempts left (or the two writes become one).
    · Status: open (moved from `bin/worker.ts` to `src/lifecycle.ts` in 354b352; restart-recovery "a worker killed
      between a step's error and its retry write" guards it).
29. **The standalone build starts `schedulerService` on every role**, before the lifecycle (`deploy-standalone`
    adapter: `await singletonServices.schedulerService?.start()`), and `pikku serve`/`dev` do not; then it stops
    every singleton in its own order, so the pg-boss scheduler's `stop()` ran after `backgroundJobs` had closed
    pg-boss ("Database not opened"). Unfixed, the release API and a worker with `LEARNER_SCHEDULES_ENABLED=false`
    would have run every schedule, ahead of the worker's fence.
    · Hurt: the pg-boss platform module (`src/platform-services.ts`) rebinds `schedulerService.start` to a no-op
      until `jobs.start()` (the worker, in the module's `afterStart`, after the app's fence) and stops the scheduler
      inside `jobs.drain()`, before pg-boss.
    · Gate: in Pikku: one start/stop contract for singleton services across serve, dev and standalone, with an
      opt-out per service; stop in reverse creation order.
    · Status: worked around in 354b352 (found by the standalone smoke run).
30. **App code read the root `package.json` from disk at module load** (`src/version.ts`), which a compiled
    standalone binary does not have (`ENOENT: open '/package.json'` on `learner db migrate`).
    · Status: fixed in 354b352 (a bundled JSON import).
31. **Recovery ignored `compensating` runs** (@pikku/kysely `findIdleRunIds` took `running` only). The unwind works a
    compensate step inline (row `running`, no lease), so a worker SIGKILLed mid-handler left the run `compensating`
    for good: the failure handler never finished and nothing reported it.
    · Hurt: found by failure-handlers.test.ts (review 1, M3); only SIGKILL shows it, SIGTERM hands the step over.
    · Gate: in Pikku: recovery covers every non-settled run state, with a crash test per state.
    · Status: worked around in 64983f3: `patches/@pikku%2Fkysely@0.13.48.patch` takes `compensating` runs too;
      upstream draft `learner/docs/upstream/pikku-recovery-compensating-runs.md`. Review 2 (N5): the stalled-child pass
      (`findStalledRunIds`) now reconciles a `compensating` parent's settled child too (child-claim.test.ts).
      Still needed at kysely 0.13.51 and core 0.12.170: both re-cut in ALL-398, guarded by pikku-patches.test.ts.
32. **Two generated trees.** `pikku all` writes the main package's `learner/packages/functions/.pikku` and also the
    project root's `learner/.pikku`, and the committed scaffold (`packages/functions/src/scaffold`) imports the root
    one. `pikku db migrate` without `-o` rewrites the root tree's db types from whatever database it migrated.
    · Hurt: review 1 took `learner/.pikku` for a stray tree (L5); deleting it breaks typecheck. The deploy has to
      clear both before an install.
    · Gate: in Pikku: one generated tree per project, and the scaffold imports the main package's.
    · Status: stopgap (ALL-227). Every call runs through `learner/scripts/pikku.ts`, which adds
      `-o packages/functions/.pikku`; the scaffold imports that tree, and codegen fails on anything in `learner/.pikku`
      beyond the `backends/`, `sdk/` and (since 0.12.225) `db/` that the CLI writes regardless. Delete it with Pikku's next release.
33. **An index of learner's on Pikku's `workflow_runs`** (`0050_workflow_runs_parent_step_index.sql`), for the kysely
    patch's child adoption lookup (`adoptChildRun`, docs/upstream/pikku-workflow-fanout-double-child.md) by `wire::jsonb->>'parentStepId'`.
    · Hurt: Pikku's schema is Pikku's; a later Pikku migration that rewrites `wire` or the table must keep it.
    · Gate: in Pikku: the parent step id in its own indexed column.
    · Status: the patch is gone (ALL-398: child run ids are deterministic upstream), so the index is unused; a new
      migration can drop it.
34. **Pikku runs the app on two Postgres drivers**: `pikku dev` / `pikku serve` inject node-postgres (`@pikku/cli`
    `local-db.js` `createKysely`, url mode), the standalone release injects postgres.js (`@pikku/deploy-standalone`:
    `PikkuKysely`). A JavaScript string bound to a json/jsonb parameter is stored as the JSON it holds by the first
    and as a JSON string by the second, so every learner write of `JSON.stringify(x)` into jsonb landed
    double-encoded in the release only (curricula's `mastery_goals`, hook `payload`, ...): the graph route answered
    500 and nothing in dev or the suite showed it, because tests ran on node-postgres too.
    · Hurt: found only by running the release stack (docker/compose.yml); 91 tests went red once they ran on the
      release driver.
    · Gate: in Pikku: one driver for dev, serve and the release; until then, `jsonbValue`'s warning in the docs of
      every `pikku db` template.
    · Status: fixed in learner: `createDatabase` (tests, scripts) opens the release's connection (`PikkuKysely`,
      postgres.js) and refuses a string bound as json/jsonb; raw SQL binds JSON as `$n::text::jsonb`, the query
      builder through `jsonbValue` (`@pikku/kysely-postgres`); both hold on either driver. Upstream draft
      `learner/docs/upstream/pikku-two-postgres-drivers.md`.
35. **Learner built the services the runtime already injects** (`services.ts`): its own `PgKyselyWorkflowService`,
    `PgKyselyWorkflowRunService` and lease service on the injected connection (identical to the runtime's, which
    were built, initialised and dropped), and pg-boss for `queueService` / `schedulerService` in place of the
    runtime's in-memory ones, with `allowShadowedServices` silencing Pikku's warning. The only setting of its own,
    `queueConcurrency` (`LEARNER_WORKFLOW_CONCURRENCY`, 8; the sim's 9), never took effect: `wireWorkflowQueueWorkers`
    passes it to the queue workers only under `queueStrategy: 'shared-groups'`, and the default `per-workflow`
    registers each workflow queue with no worker config, so pg-boss's default (`localConcurrency` 10) applies.
    · Hurt: two workflow services per process, a dead setting the sim spec relied on ("slots fixed at 9"), and the
      host's queue choice inside the app's services.
    · Gate: in Pikku: `queueConcurrency` applies under `per-workflow` too (or is refused there); a starter that shows
      a durable queue as a platform module.
    · Status: fixed in learner: `services.ts` takes the injected workflow services (refusing an in-memory one) and the
      queue, scheduler and cancellation from `src/platform-services.ts`, which every launch names
      (`--platform-services` / `--platformServices`); its lifecycle starts the worker's queues after the app's
      `beforeStart` (fence, step repair) and drains pg-boss after the app's `beforeStop`. `allowShadowedServices`
      and `LEARNER_WORKFLOW_CONCURRENCY` are gone; the model-call cap (`LLM_CLI_MAX_CONCURRENT`) is unchanged.
