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
   · Status: fixed in the ALL-41 step 5 commit: `pikku db generate` wrote `0047-pikku-runtime.sql` (Pikku's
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
   · Status: being removed (ALL-41).

## Config, secrets, auth

6. **Config and secrets from `process.env` through learner's own `loadConfig`**, not Pikku's variables and secrets
   services; a second `config.ts` in `packages/server/src` that the CLI finds first.
   · Hurt: `pikku db generate` loads the wrong file, gets no `createConfig`, and the auth factory crashes
     (`config.secret` undefined).
   · Gate: error when a `config.ts` found by the CLI does not export `createConfig`; warn on `process.env` reads
     outside `config.ts`.
   · Status: being fixed (ALL-41).
7. **Auth factory reads a custom `authConfig` service** instead of `secrets`/`variables`; `pikkuBetterAuth`
   imported from the package, not `#pikku/auth`.
   · Gate: the CLI already warns "could not statically find a betterAuth({...}) call"; make that an error.
   · Status: being fixed (ALL-41).

## Database

8. **Own migration runner** (Kysely `Migrator`, ledger `learner_migrations`, migrations under
   `packages/server/src/db/migrations`) instead of `db/postgres` + `pikku db migrate`.
   · Hurt: `pikku db check` flags the foreign ledger; `generate` writes where nothing applies it.
   · Gate: `pikku db check` errors on a migrations folder or ledger table it does not own.
   · Status: runner removed in the ALL-41 step 2 commit (`pikku db migrate` via learner/scripts/migrate.ts; old DBs baselined once, CLAUDE.md "Migrations").
9. **Hand-written auth tables** (`0003_auth.sql`) instead of Pikku's generated Better Auth migration.
   · Status: open.
10. **kysely-codegen types** (`core/db/db.types.ts`) instead of `pikku db types`.
    · Status: open.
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
    · Status: open (the starter layout keeps `test/` outside the tsconfig, as before).
15. **Device users carry the scope `app`**, a name Pikku reserves for virtual users, with test devices confined by a
    second scope `test-device` instead of a hierarchical `device:test`.
    · Gate: the CLI errors on a function scoped to a reserved scope name.
    · Status: fixed in e98ee1e: `defineScope` declares `device` > `device:test` > `device:test:mastery`;
      admins also hold `device:test:mastery`. The one rule left in the middleware: a confined credential (`ci-mint`,
      `device:test`) cannot call a function that names no scope.
17. **Inputs relied on zod at run time.** Learner's adapter parsed every input with its zod schema; Pikku validates
    against the generated JSON Schema and fills top-level defaults only, so `.refine`/`.superRefine`, `.trim()`,
    `.transform` and nested `.default` never run. 24 functions (the hook, desktop and experiment entry points and
    some steps) now parse their own input first (`const x = Schema.parse(raw)`); the playground steps rely on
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
    · Status: open: Ben to confirm the admin starter, or say the experiment may go.
21. **A provenance file list names a file that does not exist** (`packages/harness/src/langfuse-export.ts` in
    `learningPromptAbWorkflow`'s audit export, already so before ALL-41; reading it throws).
    · Status: open.
22. **The parent run was put back by a service subclass.** Pikku's `rpc.startWorkflow` names the calling step's run
    as parent only when no `options.wire` is passed; learner always passes one (the owner), so a
    `LearnerWorkflowService.startWorkflow` override re-added `parentRunId` from learner's own call scope.
    · Hurt: a second source for a fact the framework already holds (`wire.workflowStep`), invisible upstream.
    · Gate: none in Pikku; repo rule as #4.
    · Status: fixed in 8bcc867: `patches/@pikku%2Fcore@0.12.166.patch` (rpc-runner merges the parent
      into an explicit wire), upstream draft `learner/docs/upstream/pikku-rpc-start-workflow-parent.md`; proof:
      restart-recovery "names that step's run as its parent" fails without the patch.
