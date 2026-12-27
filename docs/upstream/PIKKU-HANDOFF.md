# Learner → Pikku: open issues, workarounds and patches

As of 2026-12-27 (ALL-410, Pikku CLI 0.12.238 and core 0.12.180). Sections 5 and 6 were written against 0.12.221 and
0.12.166; unless an item says so, it was not re-checked on the new versions. Every item below is a place where Learner had to step off the Pikku path, because Pikku
has a bug, lacks an option, or behaves differently from its docs. Each item gives what happens, how Learner works
around it, and what the fix in Pikku would be, so the workaround can be deleted.

The reader is the Pikku agent. This file is self-contained: the two patches are reproduced verbatim in section 3.
The upstream drafts (`docs/upstream/pikku-*.md` in the Learner repo) are folded into the items below.

## 1. Versions

Bun 1.5.0 (the CLI refuses anything older since 0.12.232). The root `package.json` pins these:

| Package | Version | Patched |
|---|---|---|
| `@pikku/cli` | 0.12.238 |  |
| `@pikku/core` | 0.12.180 | yes |
| `@pikku/kysely` | 0.13.58 | yes |
| `@pikku/inspector` | 0.12.139 |  |
| `@pikku/inspector-go` | 0.12.32 |  |
| `@pikku/better-auth` | 0.12.74 |  |
| `@pikku/bun-server` | 0.12.21 |  |
| `@pikku/queue-pg-boss` | 0.12.17 |  |
| `@pikku/kysely-postgres` | 0.12.37 |  |
| `@pikku/deploy` | 0.12.30 |  |
| `@pikku/deploy-cloudflare` | 0.12.27 |  |
| `@pikku/skills` | 0.12.98 |  |

Patches are applied through Bun's `patchedDependencies`:

```json
{
  "@pikku/core@0.12.180": "patches/@pikku%2Fcore@0.12.180.patch",
  "@pikku/kysely@0.13.58": "patches/@pikku%2Fkysely@0.13.58.patch"
}
```

Learner's `pikku.config.json`, for context:

```json
{
  "rootDir": ".",
  "tsconfig": "packages/functions/tsconfig.json",
  "packageMappings": { "packages/functions": "@learner/functions" },
  "ignoreFiles": ["**/*.test.ts", "**/*.spec.ts", "**/*.fixture.ts", "**/node_modules/**", "**/dist/**"],
  "backends": { "api": { "filter": {} } },
  "scaffold": { "pikkuDir": "packages/functions/src/scaffold", "rpc": true, "scenarios": false, "workflow": false, "agent": false, "meshRpc": true },
  "validate": { "rules": { "scaffold-dir-noncanonical": "off" } }
}
```

Learner's rule: a framework fix is a `patches/` file plus an upstream draft. It is never a service subclass that
overrides a framework method, because that hides the fix from Pikku and outlives the upstream fix.

## 2. Summary

Each item's number is its entry in Learner's `CLEANUP.md`.

| # | Area | Problem in Pikku | Learner today | Patch |
|---|---|---|---|---|
| 31 | kysely, core: recovery | A worker killed mid-unwind leaves the run `compensating` for good | fixed by patch | kysely, core |
| — | core: replay | A failed queued step whose retry job is gone is parked for good | fixed by patch | core |
| — | core: leases | The step and run leases are constants, so a crash test waits a minute per case | env read by patch, set only by the scenario run | core |
| 33 | kysely: schema | The dropped kysely patch looked children up by `wire::jsonb->>'parentStepId'` | migration 0050; its index is now unused | — |
| 28 | core: retry | A step's retry is two writes; a kill between them fails the run | fix-up in worker `beforeStart` | — |
| 29 | deploy-standalone | `schedulerService` starts on every role and stops after pg-boss | rebinding in `services.ts` | — |
| 17 | core: validation | Zod refinements, transforms and nested defaults never run | 30 manual `parse` calls | — |
| 18 | types | A step's result is typed from the schema's input side | the workflow returns the step's result; no `parse` in a body (PKU641) | — |
| 23 | lifecycle | Two `pikkuServerLifecycle` exports means neither runs, silently | `ignoreFiles: **/*.fixture.ts` | — |
| 25 | inspector | The default inspector can't load 179 Zod schemas under Bun; the `inspector` config key is refused | `PIKKU_INSPECTOR=go` everywhere | — |
| 27 | backends | No way to tell `createConfig` or the lifecycle which backend is being served | `LEARNER_RUNTIME_ROLE`, `--serveOnly --no-watch` | — |
| 32 | codegen | `pikku all` writes two `.pikku` trees; the scaffold imports the root one | `scripts/pikku.ts` adds `-o packages/functions/.pikku` to every call; `-o` temp dir in migrate | — |
| 11 | db | `defineTables` has no numeric, smallint, bytea, date, array or identity column types | 23 tables `declareOnly` | — |
| 26 | serve | `pikku serve` runs codegen inspection at boot | accepted (dev only) | — |
| 20 | inspector | PKU563 counts only workflow starts in function bodies; a test-only workflow looks unused | admin starter kept | — |
| 34 | db drivers | `pikku dev`/`serve` inject node-postgres, the standalone build postgres.js; a JSON string bound to jsonb is stored double-encoded in the release only | `$n::text::jsonb` / `jsonbValue`; tests on the release driver | — |

Suggested priority for Pikku:

1. The two patches (hang bugs; upstream them as-is or better).
2. #28, the retry two-write gap.
3. #29, the scheduler start and stop order.
4. #17, Standard Schema validation at run time.
5. #23, the silent duplicate lifecycle.
6. #25, the inspector under Bun and the config key.
7. #32, one generated tree per project.
8. #27, the backend name for `createConfig` and the lifecycle.
9. #11, more column types.
10. #18, typing a step's output from the schema's output side.

## 3. The patches, verbatim

Both apply to the published `dist/` JS of the version named. Each is described in section 4.

### 3.1 `patches/@pikku%2Fcore@0.12.180.patch`

```diff
diff --git a/dist/wirings/workflow/pikku-workflow-service.js b/dist/wirings/workflow/pikku-workflow-service.js
index 9897d79e3a2add72828b731c34b63c91a78e03f4..578f75b4e7bb820b3f8ffe6d9d3b7cdb43640df9 100644
--- a/dist/wirings/workflow/pikku-workflow-service.js
+++ b/dist/wirings/workflow/pikku-workflow-service.js
@@ -608,7 +608,14 @@ export class PikkuWorkflowService {
         }
         if (run.status === 'compensating') {
             const host = createUnwindHost(this.compensationApi(rpcService));
-            await this.withReplayUnderRunLease(runId, () => driveUnwind(host, runId));
+            // LEARNER PATCH (docs/upstream/pikku-recovery-compensating-runs.md): an unwind waits while a forward step
+            // is `running`, so one whose sub-workflow settled without telling it is given that outcome first, as a
+            // replay of a running run does (`rpcStep`).
+            await this.withReplayUnderRunLease(runId, async () => {
+                for (const step of await this.getRunSteps(runId))
+                    await settleStepFromChild(this, runId, step.stepName, step);
+                return driveUnwind(host, runId);
+            });
             return;
         }
         const resolved = resolveWorkflowMeta(run.workflow);
@@ -791,9 +798,11 @@ export class PikkuWorkflowService {
             if (leaseAttemptsExhausted(stepState))
                 throw failedStepError(stepState, stepName);
             if ((await this.stepTarget(runId, rpcName, stepName, internal?.graphNode)) === 'queue') {
-                if (stepState.childRunId)
-                    throw failedStepError(stepState, stepName);
-                throw new WorkflowAsyncException(runId, stepName);
+                // LEARNER PATCH (docs/upstream/pikku-workflow-failed-step-parked.md): the stock code parks a replay on a
+                // failed queued step with attempts left, trusting the queue to redeliver its retry. With that delivery
+                // gone nothing dispatches the step again and the run stays `running` for good. As in 0.12.166, the
+                // replay takes the failure.
+                throw failedStepError(stepState, stepName);
             }
         }
         if (stepState.status === 'scheduled') {
diff --git a/dist/wirings/workflow/workflow-constants.js b/dist/wirings/workflow/workflow-constants.js
index 7205d07055f9d754d44e911dc7b70caabfb94734..096aaad5bff17c617dce1da0568597c28b006c19 100644
--- a/dist/wirings/workflow/workflow-constants.js
+++ b/dist/wirings/workflow/workflow-constants.js
@@ -85,7 +85,9 @@ export const REDISPATCH_BACKOFF_MAX_MS = 10 * 60_000;
  * through declares no duration of its own. Sits above the queue's own lock so
  * the two never disagree about who owns the job.
  */
-export const DEFAULT_STEP_LEASE_MS = 60_000;
+// LEARNER PATCH (docs/upstream/pikku-workflow-lease-configurable.md): the stock value is a constant. The scenario
+// run (scripts/scenarios.ts) names a shorter one, so a killed worker's step is taken back in seconds; unset, it is 60 s.
+export const DEFAULT_STEP_LEASE_MS = Number(process.env.PIKKU_WORKFLOW_STEP_LEASE_MS) || 60_000;
 /**
  * The refresh interval below which a lease is short enough to be worth saying
  * so. It is a warning threshold, not a floor: applied as one it would push the
diff --git a/dist/wirings/workflow/workflow-run-lease.js b/dist/wirings/workflow/workflow-run-lease.js
index 6ba24239ef2c532e42784ebb15bfc3c29dc3c674..2fe0ace3942d91cfe802c7e689916f1983cf8cde 100644
--- a/dist/wirings/workflow/workflow-run-lease.js
+++ b/dist/wirings/workflow/workflow-run-lease.js
@@ -1,6 +1,6 @@
 import { pikkuState } from '../../pikku-state.js';
 import { mapConcurrent } from '../../utils/map-concurrent.js';
-import { RUN_LEASE_RETRY_MS, WORKFLOW_TERMINAL_STATES, } from './workflow-constants.js';
+import { DEFAULT_STEP_LEASE_MS, RUN_LEASE_RETRY_MS, WORKFLOW_TERMINAL_STATES, } from './workflow-constants.js';
 import { holdLease, LeaseLostError, LeaseTakenError, } from '../../services/lease-service.js';
 /** The run is, or was meanwhile, orchestrated by someone else. */
 export const isRunLeaseError = (error) => error instanceof LeaseTakenError || error instanceof LeaseLostError;
@@ -12,7 +12,9 @@ export const holdWorkflowLease = (service, leases, key, fn, options = {}) => {
     if (!leases) {
         throw new Error(`${service.constructor.name} was constructed without a leaseService, so it cannot exclude a second process from a run or step. Pass the app's leaseService to its constructor.`);
     }
-    return holdLease(leases, key, (_lease, signal) => fn(signal), options);
+    // LEARNER PATCH (docs/upstream/pikku-workflow-lease-configurable.md): a run's lease is half a step's, as stock
+    // (30 s to 60 s), so it shortens with it.
+    return holdLease(leases, key, (_lease, signal) => fn(signal), { ttlMs: DEFAULT_STEP_LEASE_MS / 2, ...options });
 };
 /** A step whose lease is held elsewhere belongs to another dispatch. */
 export const nullWhenStepHeld = async (claim) => {
```

### 3.2 `patches/@pikku%2Fkysely@0.13.58.patch`

```diff
diff --git a/dist/src/kysely-workflow-service.js b/dist/src/kysely-workflow-service.js
index e5e003c..d9cc917 100644
--- a/dist/src/kysely-workflow-service.js
+++ b/dist/src/kysely-workflow-service.js
@@ -708,7 +708,10 @@ export class KyselyWorkflowService extends PikkuWorkflowService {
         const rows = await this.db
             .selectFrom('workflowRuns as r')
             .select('r.workflowRunId')
-            .where('r.status', '=', 'running')
+            // LEARNER PATCH (docs/upstream/pikku-recovery-compensating-runs.md): a `compensating` run idles the same
+            // way. Its unwind works a compensate step inline under the run's lease, so a worker killed there leaves
+            // the step `running` with a lease that lapses, and nothing else drives the run again.
+            .where('r.status', 'in', ['running', 'compensating'])
             .where(({ not, exists, selectFrom }) => not(exists(selectFrom('workflowStep as s')
             .select('s.workflowStepId')
             .whereRef('s.workflowRunId', '=', 'r.workflowRunId')
```

## 4. Bugs in the patches, and those upstream has fixed

The tests named here are in `packages/functions/test/pikku-patches.test.ts`. On the stock packages exactly the four
marked PATCHED fail.

### 4.1 A run left `compensating` for good (#31, kysely and core patches)

Draft: `pikku-recovery-compensating-runs.md`. Recovery lists only `running` runs, so an unwind whose worker was
SIGKILLed is never driven again; and an unwind waits on a forward step whose child settled without telling it.
**Upstream suggestion.** Recovery should cover every non-settled run state, with a crash test per state.

### 4.2 A failed queued step whose retry job is gone is parked for good (core patch)

Draft: `pikku-workflow-failed-step-parked.md`. **Upstream suggestion.** Re-dispatch the retry from the replay, or let
recovery find such a step.

### 4.3 The step and run leases cannot be set (core patch, ALL-554)

Draft: `pikku-workflow-lease-configurable.md`. Not a bug. The patch reads the step lease from
`PIKKU_WORKFLOW_STEP_LEASE_MS` (60 s when unset) and makes a run's lease half of it (30 s when unset); only
`scripts/scenarios.ts` sets it, so its 25 kill cases wait 15 s each, not 60 s. **Upstream suggestion.** Lease lengths
in the `workflow` config, beside `recovery`.

### 4.4 Fixed upstream: the patches Learner dropped at 0.12.225 (ALL-398)

| Old patch | What upstream does now | Test that stays |
|---|---|---|
| cli: `HOST` read by `pikku dev` / `serve` (#24) | A `--host` option | none |
| core: `rpc.startWorkflow` keeps `parentRunId` beside an explicit wire (#22) | The same merge | "rpc.startWorkflow from inside a step names that step's run as the parent" |
| kysely: a parent waiting on a child that already settled | Recovery lists the parent, and the replay settles the step (`settleStepFromChild`) | "a child that settled without telling its parent" |
| kysely: a fan-out starting children twice | Child run ids are deterministic (`<run>~<step>~child~<n>`) | "a fan-out never starts a child twice" |

## 5. Gaps Learner works around in its own code

These have no patch. Each workaround is Learner code that should be deleted once Pikku fixes the gap.

### 5.1 A step's retry is two writes (#28)

**What happens.** A step's retry is `setStepError`, then `createRetryAttempt` (in core's `workflow-step-retry.js`).
A process that dies between the two leaves the step `failed` with attempts left, and replay then fails the whole run.

**Learner's workaround.** The worker lifecycle's `beforeStart` (`packages/functions/src/lifecycle.ts`) calls
`retryInterruptedSteps` (`packages/core/src/lib/workflow/workflow-runs.ts`) under Learner's role fence, before
Pikku's recovery:

```ts
for (let offset = 0, page; (page = await workflowRunService.listRuns({ status: 'running', limit: 500, offset })).length; offset += 500) {
  for (const run of page) for (const step of await workflowRunService.getRunSteps(run.id)) {
    if (step.status === 'failed' && step.attemptCount <= (step.retries ?? DEFAULT_STEP_RETRIES)) await workflowService.createRetryAttempt(step.stepId, 'pending')
  }
}
```

**Fix in Pikku.** Do one of the following:

- Make the two writes one.
- Have replay take back a `failed` step with attempts left.

**Guard test.** `packages/core/src/lib/workflow/workflow-runs.test.ts`, "a step left failed between its error
and its retry write gets its retry".

### 5.2 The standalone build starts `schedulerService` everywhere and stops it in the wrong order (#29)

**What happens.** The `deploy-standalone` adapter calls `await singletonServices.schedulerService?.start()` on every
role, before the lifecycle runs; `pikku serve` and `pikku dev` don't. It then stops singletons in its own order, so
the pg-boss scheduler's `stop()` ran after pg-boss had closed ("Database not opened").

Unfixed, the release API (and a worker with schedules disabled) would have run every schedule, ahead of the
worker's fence.

**Learner's workaround** (in `packages/functions/src/platform-services.ts`, the pg-boss platform module):

```ts
const schedulerService = factory.getSchedulerService()
const startSchedules = schedulerService.start.bind(schedulerService)
let started = false
schedulerService.start = async () => { if (started) await startSchedules() }
// ...jobs.start() (the module's afterStart, worker only, after the app's fence) sets started = true and then
// starts schedules; jobs.drain() (its beforeStop) calls schedulerService.stop() before boss.stop().
```

**Fix in Pikku.**

- One start/stop contract for singleton services across `serve`, `dev` and standalone.
- An opt-out per service.
- Stop in reverse creation order.

### 5.3 Zod refinements, transforms and nested defaults never run (#17)

**What happens.** The skill `pikku-concepts/references/functions.md` says Pikku uses Standard Schema. At run time,
though, `function-runner.js` never reads `funcConfig.input`. It validates against the JSON Schema generated from the
Zod schema (`validateSchema` through `SchemaService`), and `applyDefaultsFromSchema` fills only top-level defaults.
As a result:

- `.refine` and `.superRefine` are skipped.
- `.trim()`, `.transform`, `.preprocess` and coercions are not applied.
- A nested `.default` is not filled, although the TypeScript type says the field is present.

Nothing reports any of this. The `SchemaService` contract (`compileSchema(key, jsonSchema)`,
`validateSchema(key, data)`) can't fix it from outside: it never receives the Standard Schema object, and it cannot
return the parsed value.

**Learner's workaround.**

- Entry points parse their own input with `parseInput(Schema, raw)` (`src/lib/parse-input.ts`, 23 calls). On failure
  it throws `UnprocessableContentError`, a 422.
- Step bodies use `Schema.parse` (7 calls).

**Fix in Pikku.** When `input` is a Standard Schema (`'~standard' in input`), run `input['~standard'].validate(data)`
after the JSON Schema check, and pass the parsed `value` to the body. Until then, the inspector should warn when an
input schema holds a refinement, transform or nested default that the JSON Schema drops.

### 5.4 A step's result is typed from its JSON Schema (#18)

A default in the output schema makes the field optional in the step result's type, so a workflow that returns a step's
result may not match its own Zod output type. Learner used to call `Output.parse(result)`; a workflow body may no longer
do that (PKU641), so the workflows return the step's result or an object literal. **Fix in Pikku:** type step outputs
from the schema's output side (`z.output<>`).

### 5.5 Two `pikkuServerLifecycle` exports: neither runs, silently (#23)

**What happens.** A test worker passes its stubs as a `--platform-services` module whose `serverLifecycle` the
inspector also found in `srcDirectories`. With two candidates, `appLifecycleFactory` picks neither, and gives no
message. The worker started with no queues and no fence, and every restart test timed out.

**Learner's workaround.** `ignoreFiles` adds `**/*.fixture.ts`.

**Fix in Pikku.** Error, or at least warn, when more than one app lifecycle is found.

### 5.6 The default inspector cannot load Learner's Zod schemas under Bun (#25)

**What happens.** "Could not convert Zod schema … without Node": 179 schemas fail, so the boot inspection in
`pikku serve` fails. `inspector` is also refused as a `pikku.config.json` key, although the help for `--inspector`
names that key.

**Learner's workaround.** `PIKKU_INSPECTOR=go` in every package script, the systemd units and
`scripts/stack.ts`.

**Fix in Pikku.** Accept the config key, and make the default inspector load these schemas under Bun.

### 5.7 Two roles from one build (#27)

**What happens.** Multi-backend `pikku dev` runs one process per backend, but nothing tells `createConfig` or the
lifecycle which backend it serves, and the standalone build would ship one binary per backend.

**Learner's workaround.**

- Both roles run the same server, selected by `LEARNER_RUNTIME_ROLE`.
- The worker uses `--port 0`.
- On the dev box the worker runs `pikku dev --serveOnly --no-watch`, so that only the API process writes `.pikku`.

As a result, the worker doesn't pick up new wiring until a restart.

**Fix in Pikku.**

- Pass the served backend's name to `createConfig` and the lifecycle.
- Document a "serve only, no codegen" mode for a second process of one backend.

### 5.8 Two generated trees (#32)

**What happens.** `pikku all` writes the main package's `packages/functions/.pikku`, and also the project root's
`.pikku`. The committed scaffold (`scaffold.pikkuDir`) imports the root one. `pikku db migrate` without `-o` rewrites
the root tree's DB types from whatever database it migrated.

**Learner's workaround (until Pikku's next release).**

- Every call goes through `scripts/pikku.ts`, which adds `-o packages/functions/.pikku`; the scaffold then imports
  that tree, and codegen fails if `.pikku` holds more than the `sdk/` and `db/` that the CLI writes
  there regardless.
- `scripts/migrate.ts` passes `-o` to a temporary directory.

**Fix in Pikku.** One generated tree per project, and the scaffold imports the main package's tree.

### 5.9 An index of Learner's on Pikku's `workflow_runs` (#33)

Learner's migration `db/postgres/0050_workflow_runs_parent_step_index.sql` indexes `workflow_runs` by
`(workflow, wire::jsonb ->> 'parentStepId')` for the child lookup of a kysely patch that is gone (4.4). No Learner code
uses it now; a new migration can drop it.

### 5.10 `defineTables` column types (#11)

23 Learner tables are only `declareOnly` in `db/tables.ts`, because the declaration API has no word for their column
types: numeric, smallint, bytea, date, arrays, and identity/serial. **Fix in Pikku:** extend the `defineTables`
column types.

The test that keeps `tables.ts` honest imports a non-exported CLI path:

```ts
// node_modules/@pikku/cli/dist/src/functions/db/local-db.js
const { computeDeclaredTablesDrift } = await import(cli)
const drift = await computeDeclaredTablesDrift({ dialect: 'postgres', mode: 'pglite', rootDir: ROOT, pgliteExtensions: [], migrationsDir: join(ROOT, 'db/postgres'), tablesFile: join(ROOT, 'db/tables.ts') })
expect(drift).toEqual({ pending: false, refusals: [], destructive: [], notes: [] })
```

Exporting `computeDeclaredTablesDrift`, or adding a `pikku db check --json`, would let projects stop reaching into
`dist`.

### 5.11 Two Postgres drivers (#34)

`pikku dev` / `pikku serve` build the injected `kysely` with node-postgres (`local-db.js` `createKysely`); the
standalone build with `PikkuKysely` (postgres.js). Bound to a json/jsonb parameter, a JavaScript string holding JSON is
stored as that JSON by node-postgres and as a JSON string by postgres.js. Learner wrote `JSON.stringify(x)` into jsonb
everywhere (node-postgres needs it for arrays), so the release stored curricula and hook payloads double-encoded and
the graph route answered 500, while dev and the whole suite were green.

| Bound value | `$1::jsonb`, node-postgres | `$1::jsonb`, postgres.js | `$1::text::jsonb`, both |
|---|---|---|---|
| `'["a","b"]'` | array | **string** | array |
| `{ a: 1 }` | object | object | object |
| `['a', 'b']` | error | array | error |

**Learner's fix.** Tests and scripts open the release's connection, whose json serializer throws on a JavaScript string.
Raw SQL binds JSON as `$n::text::jsonb`, and the query builder binds it through `jsonbValue`. **Fix in Pikku:** one
driver for dev, serve and the release.

### 5.12 Smaller items

| # | Item | Suggested change in Pikku |
|---|---|---|
| 26 | `pikku serve` runs a codegen inspection at boot (`meta functions list` in a child), so it needs the CLI and the source. Learner accepts this for development; the release is the standalone build. | Document that `serve` is not a release entry point, or let it skip inspection. |
| 20 | PKU563 ("workflow never started") counts only starts in function bodies. A workflow started only by a test needs an admin starter function to stay. | Count a literal start in a test file under `srcDirectories` as a use. |
| 7 | The CLI warns "could not statically find a betterAuth({...}) call" when the auth factory doesn't call `betterAuth` itself. Learner fixed its side. | Make the warning an error. |
| 16 | "createSingletonServices returned its own kysely" is only a warning. Learner fixed its side. | Make it an error outside `allowShadowedServices`. |

## 6. Verifying a fix and removing the workaround

For each upstream fix, the matching Learner change, and the Learner test that must stay green:

| Upstream fix | Learner change | Test that must stay green |
|---|---|---|
| recovery covers `compensating` (4.1) | Drop the kysely patch and the `runWorkflowJobInner` hunk of the core patch | pikku-patches "PATCHED (core, kysely)", "PATCHED (kysely)" |
| a failed queued step is dispatched again (4.2) | Drop the other hunk of the core patch | pikku-patches "PATCHED (core)": the run must not stay `running` |
| lease lengths in the `workflow` config (4.3) | Drop the `workflow-constants.js` and `workflow-run-lease.js` hunks; set the config in `config.ts` from the same variable | pikku-patches "PATCHED (core): a step's lease"; `bun run scenarios` |
| core: retry in one write (5.1) | Delete `retryInterruptedSteps` and its call in `lifecycle.ts` | `workflow-runs.test.ts` "a step left failed between its error and its retry write" |
| standalone scheduler contract (5.2) | Delete the `schedulerService.start` rebinding in `services.ts` | Standalone smoke run: API role runs no schedule; clean SIGTERM |
| Standard Schema at run time (5.3) | Delete `parseInput` (23 calls) and the 7 step `parse` calls | Function input tests (422 on a refinement) |
| Duplicate-lifecycle error (5.5) | Optional: keep `**/*.fixture.ts` in `ignoreFiles` | `pikku serve` boots with queues |
| Inspector under Bun plus config key (5.6) | Remove `PIKKU_INSPECTOR=go` from scripts, units and `scripts/stack.ts` | `pikku serve` boot; full suite |
| Backend name for config and lifecycle (5.7) | Replace `LEARNER_RUNTIME_ROLE` with the backend name | Deploy health and worker heartbeat |
| One generated tree (5.8) | Delete `scripts/pikku.ts`'s `-o` (callers run the CLI directly) and the `-o` in migrate | Cold `bun run generate`, then `bun run typecheck` |
| More column types (5.10) | Turn the 23 `declareOnly` tables into declarations | `db/tables.test.ts` (no drift) |

To bump a patched package after upstream lands, run `bun install` with the new version. Bun refuses a
`patchedDependencies` entry whose version no longer matches, so delete or regenerate the patch file
(`bun patch @pikku/<pkg>`, then `bun patch --commit`). Then run the Learner gates:

```bash
bun run typecheck
bun run test
LEARNER_PORT=3019 bun run gate
```

The `gate` script needs a running Learner stack.
