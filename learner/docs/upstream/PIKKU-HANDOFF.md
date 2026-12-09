# Learner → Pikku: open issues, workarounds and patches

As of 2026-12-08. From the Learner repo, branch `refactor/all-41-starter-layout` (ALL-41: Learner moved onto the Pikku
starter-template layout). Every item below is a place where Learner had to step off the Pikku path, because Pikku
has a bug, lacks an option, or behaves differently from its docs. Each item gives what happens, how Learner works
around it, and what the fix in Pikku would be, so the workaround can be deleted.

The reader is the Pikku agent. This file is self-contained: the three patches are reproduced verbatim in section 3.
The upstream drafts (`learner/docs/upstream/pikku-*.md` in the Learner repo) are folded into the items below.

## 1. Versions

Bun 1.4.4. The root `package.json` pins these through `overrides`:

| Package | Version | Patched |
|---|---|---|
| `@pikku/cli` | 0.12.221 | yes |
| `@pikku/core` | 0.12.166 | yes |
| `@pikku/kysely` | 0.13.48 | yes |
| `@pikku/inspector` | 0.12.126 | |
| `@pikku/inspector-go` | 0.12.21 | |
| `@pikku/better-auth` | 0.12.67 | |
| `@pikku/bun-server` | 0.12.18 | |
| `@pikku/queue-pg-boss` | 0.12.15 | |
| `@pikku/kysely-postgres` | 0.12.33 | |
| `@pikku/deploy` / `deploy-cloudflare` | 0.12.25 | |
| `@pikku/node-http-server` | 0.12.22 | |
| `@pikku/skills` | 0.12.82 | |

Patches are applied through Bun's `patchedDependencies`:

```json
{
  "@pikku/kysely@0.13.48": "patches/@pikku%2Fkysely@0.13.48.patch",
  "@pikku/core@0.12.166": "patches/@pikku%2Fcore@0.12.166.patch",
  "@pikku/cli@0.12.221": "patches/@pikku%2Fcli@0.12.221.patch"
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
  "scaffold": { "pikkuDir": "packages/functions/src/scaffold", "rpc": true, "scenarios": false, "workflow": false, "agent": false, "meshRpc": true }
}
```

Learner's rule: a framework fix is a `patches/` file plus an upstream draft. It is never a service subclass that
overrides a framework method, because that hides the fix from Pikku and outlives the upstream fix.

## 2. Summary

Each item's number is its entry in Learner's `CLEANUP.md`.

| # | Area | Problem in Pikku | Learner today | Patch |
|---|---|---|---|---|
| 22 | core: rpc | `rpc.startWorkflow` with `options.wire` drops `parentRunId` | fixed by patch | core |
| — | core: workflow | Concurrent orchestration passes of one run renumber its looped steps (found by reading the code, not reproduced) | fixed by patch | core |
| — | kysely: recovery | A parent step waits forever on a child that already settled | fixed by patch | kysely |
| — | kysely: claim | A fan-out of child workflows starts each child 2 to 4 times | fixed by patch | kysely |
| 31 | kysely: recovery | A worker killed mid-unwind leaves the run `compensating` for good | fixed by patch | kysely |
| 33 | kysely: schema | The child-adoption lookup needs an index on `wire::jsonb->>'parentStepId'` | Learner migration 0050 | — |
| 24 | cli | `pikku dev` / `pikku serve` always bind 127.0.0.1 | fixed by patch | cli |
| 28 | core: retry | A step's retry is two writes; a kill between them fails the run | fix-up in worker `beforeStart` | — |
| 29 | deploy-standalone | `schedulerService` starts on every role and stops after pg-boss | rebinding in `services.ts` | — |
| 17 | core: validation | Zod refinements, transforms and nested defaults never run | 30 manual `parse` calls | — |
| 18 | types | A step's result is typed from the schema's input side | 3 `Output.parse` calls | — |
| 23 | lifecycle | Two `pikkuServerLifecycle` exports means neither runs, silently | `ignoreFiles: **/*.fixture.ts` | — |
| 25 | inspector | The default inspector can't load 179 Zod schemas under Bun; the `inspector` config key is refused | `PIKKU_INSPECTOR=go` everywhere | — |
| 27 | backends | No way to tell `createConfig` or the lifecycle which backend is being served | `LEARNER_RUNTIME_ROLE`, `--serveOnly --no-watch` | — |
| 32 | codegen | `pikku all` writes two `.pikku` trees; the scaffold imports the root one | `scripts/pikku.ts` adds `-o packages/functions/.pikku` to every call; `-o` temp dir in migrate; deploy clears both | — |
| 11 | db | `defineTables` has no numeric, smallint, bytea, date, array or identity column types | 23 tables `declareOnly` | — |
| 26 | serve | `pikku serve` runs codegen inspection at boot | accepted (dev only) | — |
| 20 | inspector | PKU563 counts only workflow starts in function bodies; a test-only workflow looks unused | admin starter kept | — |
| 34 | db drivers | `pikku dev`/`serve` inject node-postgres, the standalone build postgres.js; a JSON string bound to jsonb is stored double-encoded in the release only | `$n::text::jsonb` / `jsonbValue`; tests on the release driver | — |

Suggested priority for Pikku:

1. The three patches (data-loss and hang bugs; upstream them as-is or better).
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

All three apply to the published `dist/` JS of the version named. Each is described in section 4.

### 3.1 `patches/@pikku%2Fcli@0.12.221.patch`

```diff
diff --git a/dist/src/functions/commands/dev.js b/dist/src/functions/commands/dev.js
index b28f95e5e502b6063c9a061db00df2504e855893..854f8ea09c0a2c4bc0ddb2a34bd86013671601df 100644
--- a/dist/src/functions/commands/dev.js
+++ b/dist/src/functions/commands/dev.js
@@ -164,7 +164,8 @@ export const dev = pikkuSessionlessFunc({
         // reach it. '127.0.0.1' binds IPv4 on both Node and Bun (Node otherwise
         // relies on --dns-result-order=ipv4first for the same effect). `hostname`
         // stays 'localhost' for the user-facing content URL below.
-        const bindHostname = '127.0.0.1';
+        // HOST picks the interface, as a standalone build's entry already reads it; unset, loopback only.
+        const bindHostname = process.env.HOST || '127.0.0.1';
         // A backend process never watches: its parent runs codegen and signals it.
         const enableWatch = watch !== false && !serveOnly;
         const enableHmr = hmr !== false;
diff --git a/dist/src/functions/commands/serve.js b/dist/src/functions/commands/serve.js
index 5a77bc2bc5d54af9e555fb45875fe1855916f872..c2787da97ef5fdab524d9680dd25541bf61cdde2 100644
--- a/dist/src/functions/commands/serve.js
+++ b/dist/src/functions/commands/serve.js
@@ -67,7 +67,8 @@ export const serve = pikkuSessionlessFunc({
             : undefined;
         const resolvedPort = parseInt(port || '3000', 10);
         const hostname = 'localhost';
-        const bindHostname = '127.0.0.1';
+        // HOST picks the interface, as a standalone build's entry already reads it; unset, loopback only.
+        const bindHostname = process.env.HOST || '127.0.0.1';
         const pikkuDir = resolve(config.rootDir, config.outDir);
         const stateFile = codegenStateFile();
         try {
```

### 3.2 `patches/@pikku%2Fcore@0.12.166.patch`

```diff
diff --git a/dist/wirings/rpc/rpc-runner.js b/dist/wirings/rpc/rpc-runner.js
index b9d4d288e3dc9b0b44f88782057a2d176f6105fb..cd14a1c804694537aed6c966c015debfd40a3ec5 100644
--- a/dist/wirings/rpc/rpc-runner.js
+++ b/dist/wirings/rpc/rpc-runner.js
@@ -577,15 +577,19 @@ export class ContextAwareRPCService {
         }
         const parentRunId = this.wire.workflowStep?.runId ?? this.wire.graph?.runId;
         const traceparent = options?.wire?.traceparent ?? this.traceparent;
+        // A run started from inside a step is that step's run's child, whether or not the caller passes a wire
+        // (one naming the owner, say); a wire that names its own parent keeps it.
         const wire = {
-            ...(options?.wire ?? {
-                type: this.wire.wireType ?? 'unknown',
-                id: this.wire.wireId,
-                ...(parentRunId ? { parentRunId } : {}),
-                ...(this.wire.pikkuUserId
-                    ? { pikkuUserId: this.wire.pikkuUserId }
-                    : {}),
-            }),
+            ...(options?.wire
+                ? { ...(parentRunId ? { parentRunId } : {}), ...options.wire }
+                : {
+                    type: this.wire.wireType ?? 'unknown',
+                    id: this.wire.wireId,
+                    ...(parentRunId ? { parentRunId } : {}),
+                    ...(this.wire.pikkuUserId
+                        ? { pikkuUserId: this.wire.pikkuUserId }
+                        : {}),
+                }),
             ...(traceparent ? { traceparent } : {}),
         };
         return this.services.workflowService.startWorkflow(workflowName, input, wire, this, options);
diff --git a/dist/wirings/workflow/pikku-workflow-service.js b/dist/wirings/workflow/pikku-workflow-service.js
index 7d58887eb755a96db61526230b5422097eb05965..bcaca9c89b0b3ba100a5d3a62afdaebc3208e943 100644
--- a/dist/wirings/workflow/pikku-workflow-service.js
+++ b/dist/wirings/workflow/pikku-workflow-service.js
@@ -562,13 +562,31 @@ export class PikkuWorkflowService {
         context.lastStep = stepName;
         return stepName;
     }
+    /**
+     * One orchestration pass of a run at a time in this process, in arrival order. Every pass of a run shares one
+     * replay context, and `beginReplay` resets its step ordinals before the pass takes the run lease, so a second
+     * pass arriving mid-run would renumber the first one's looped steps (`name#n`) even though the lease then turns
+     * it away. Other processes have their own contexts and are fenced by the run lease.
+     */
     async runWorkflowJob(runId, rpcService) {
-        await this.beginReplay(runId);
+        const passes = (this.runPasses ??= new Map());
+        const mine = (passes.get(runId) ?? Promise.resolve()).then(async () => {
+            await this.beginReplay(runId);
+            try {
+                await this.runWorkflowJobInner(runId, rpcService);
+            }
+            finally {
+                this.endReplay(runId);
+            }
+        });
+        const tail = mine.catch(() => { });
+        passes.set(runId, tail);
         try {
-            await this.runWorkflowJobInner(runId, rpcService);
+            return await mine;
         }
         finally {
-            this.endReplay(runId);
+            if (passes.get(runId) === tail)
+                passes.delete(runId);
         }
     }
     async runWorkflowJobInner(runId, rpcService) {
```

### 3.3 `patches/@pikku%2Fkysely@0.13.48.patch`

The original `claimStepForExecution` is renamed `claimStepAttempt`, and the original `findStalledRunIds` is renamed `findIdleRunIds`. The new methods with the old names wrap them.

```diff
diff --git a/dist/src/kysely-workflow-service.js b/dist/src/kysely-workflow-service.js
index 209dd0f9cf3c1846f09660b051aca2df63e9dece..646999b6ba5df4f539c0fe5ced2a0168608ae176 100644
--- a/dist/src/kysely-workflow-service.js
+++ b/dist/src/kysely-workflow-service.js
@@ -6,6 +6,8 @@ import { parseJson } from './kysely-json.js';
 import { requirePikkuSchema } from './schema/index.js';
 import { insertOrIgnore, isMysql } from './kysely-upsert.js';
 import { workflowSchema } from './schema/workflow.schema.js';
+/** A run in one of these states has settled (core's WORKFLOW_TERMINAL_STATES). */
+const SETTLED_RUN_STATES = new Set(['completed', 'failed', 'cancelled', 'compensated', 'compensation_failed']);
 /**
  * What a step read returns, one list for the single read and the whole-run
  * read alike, so the replay snapshot cannot drift from `getStepState`.
@@ -400,7 +402,7 @@ export class KyselyWorkflowService extends PikkuWorkflowService {
      * proceed. Whether it has lapsed is the database's call, on its own clock:
      * a live lease simply matches no row.
      */
-    async claimStepForExecution(runId, stepName, rpcName, leaseMs) {
+    async claimStepAttempt(runId, stepName, rpcName, leaseMs) {
         const stepState = await this.getStepState(runId, stepName);
         // knowledge: decisions/security/a-step-runs-the-function-the-workflow-dispatched-it-with.md
         if (stepState.rpcName !== undefined &&
@@ -654,11 +656,14 @@ export class KyselyWorkflowService extends PikkuWorkflowService {
             stepId: row.workflowStepId,
         }));
     }
-    async findStalledRunIds(before, limit) {
+    async findIdleRunIds(before, limit) {
         const rows = await this.db
             .selectFrom('workflowRuns as r')
             .select('r.workflowRunId')
-            .where('r.status', '=', 'running')
+            // A `compensating` run idles the same way: its unwind works a compensate step inline under the run's
+            // lease, so a worker killed mid-unwind leaves that step `running` with no lease and nothing else will
+            // drive the run again (the orchestrator job resumes a compensating run through driveUnwind).
+            .where('r.status', 'in', ['running', 'compensating'])
             .where(({ not, exists, selectFrom }) => not(exists(selectFrom('workflowStep as s')
             .select('s.workflowStepId')
             .whereRef('s.workflowRunId', '=', 'r.workflowRunId')
@@ -689,6 +694,126 @@ export class KyselyWorkflowService extends PikkuWorkflowService {
             .execute();
         return rows.map((row) => row.workflowRunId);
     }
+    /**
+     * A step whose child run is already settled is not in flight, whatever its own row says: a child settles in one
+     * write and tells its parent step in another (workflow-dsl-pass), so a kill or one failed write between them
+     * leaves the parent waiting for good. Before answering, every unsettled step of a running run whose child settled
+     * before `before` is handled: the current attempt's child tells the step now (`tellParentOfChild`); a child of an
+     * earlier attempt (a retry keeps `childRunId`) on a `running` step with a lapsed lease puts the run on the list,
+     * so its resume reaches the claim, which adopts the retry's child or starts it.
+     */
+    async findStalledRunIds(before, limit) {
+        const candidates = this.db.selectFrom('workflowRuns as p')
+            .innerJoin('workflowStep as s', 's.workflowRunId', 'p.workflowRunId')
+            .innerJoin('workflowRuns as c', 'c.workflowRunId', 's.childRunId')
+            .select(['p.workflowRunId as runId', 's.workflowStepId', 's.status as stepStatus', 's.currentAttempt', 's.leaseExpiresAt', 'c.workflowRunId as childId'])
+            .select((eb) => {
+            const start = this.stepAttemptStart(eb.ref('s.workflowStepId'), eb.ref('s.currentAttempt'));
+            return eb.or([
+                eb.and([eb(start, 'is', null), eb(eb.fn.coalesce('s.currentAttempt', eb.val(1)), '<=', 1)]),
+                eb.and([eb(start, 'is not', null), eb('c.createdAt', '>=', start)]),
+            ]).as('current');
+        })
+            .select('c.status as childStatus')
+            // A `compensating` parent waits on its children too (its unwind waits while a forward child step is in flight).
+            .where('p.status', 'in', ['running', 'compensating'])
+            .where('s.status', 'in', ['pending', 'scheduled', 'running'])
+            .where('c.status', 'in', [...SETTLED_RUN_STATES])
+            .where('c.updatedAt', '<', before);
+        const rows = await this.db.selectFrom(candidates.as('u')).selectAll()
+            .where((eb) => eb.or([
+            eb.and([eb('u.current', '=', true), eb.or([eb('u.childStatus', '=', 'completed'), eb('u.stepStatus', '=', 'running')])]),
+            eb.and([eb('u.current', '=', false), eb('u.stepStatus', '=', 'running'), eb('u.leaseExpiresAt', '<', this.nowMs())]),
+        ]))
+            .limit(limit)
+            .execute();
+        const reclaim = [];
+        for (const row of rows) {
+            if (!row.current) {
+                reclaim.push(row.runId);
+                continue;
+            }
+            try {
+                const child = await this.getRun(row.childId);
+                if (child)
+                    await this.tellParentOfChild(row.runId, row, child);
+            }
+            catch (error) {
+                this.logger?.error?.(`workflow-recovery: could not tell run ${row.runId} of its settled child ${row.childId}: ${error instanceof Error ? error.message : String(error)}`);
+            }
+        }
+        return [...new Set([...reclaim, ...(await this.findIdleRunIds(before, limit))])];
+    }
+    /** When the step's current attempt began: its first history row (one per attempt). With none, null. */
+    stepAttemptStart(stepId, attempt) {
+        return this.db.selectFrom('workflowStepHistory as h')
+            .select((eb) => eb.fn.min('h.createdAt').as('t'))
+            .where('h.workflowStepId', '=', stepId)
+            .where('h.attempt', '=', attempt);
+    }
+    /**
+     * What a settling child does (onChildWorkflowCompleted / onChildWorkflowFailed), fenced by the step's attempt: a
+     * step taken by a newer attempt meanwhile does not get this attempt's outcome.
+     */
+    async tellParentOfChild(runId, step, child) {
+        const attempt = step.currentAttempt ?? 1;
+        try {
+            if (child.status === 'completed')
+                await this.setStepResult(step.workflowStepId, child.output, attempt);
+            else
+                await this.setStepError(step.workflowStepId, new Error(child.error?.message ?? `child workflow ${child.status}`), attempt);
+        }
+        catch (error) {
+            if (error instanceof WorkflowStepSupersededError)
+                return;
+            throw error;
+        }
+        await this.resumeWorkflow(runId);
+    }
+    /**
+     * A step whose current attempt already has a child run is that child's, never a dispatch's to run again: a replay
+     * re-arms a waiting child step (`scheduled`), and a parallel fan-out replays on every sibling that settles, so the
+     * claim would start each still-waiting child a second time. A settled child that never told its step tells it
+     * now; a step with no recorded child adopts the run started for it in this attempt (`wire.parentStepId`), which a
+     * kill between the child's start and `setStepChildRunId` leaves unrecorded. Otherwise the claim is the ordinary one.
+     */
+    async claimStepForExecution(runId, stepName, rpcName, leaseMs) {
+        const step = await this.db.selectFrom('workflowStep as s')
+            .select(['s.workflowStepId', 's.status', 's.childRunId', 's.leaseExpiresAt', 's.currentAttempt'])
+            .select((eb) => this.stepAttemptStart(eb.ref('s.workflowStepId'), eb.ref('s.currentAttempt')).as('attemptStart'))
+            .where('s.workflowRunId', '=', runId)
+            .where('s.stepName', '=', stepName)
+            .executeTakeFirst();
+        if (!step || step.status === 'succeeded' || step.status === 'failed')
+            return this.claimStepAttempt(runId, stepName, rpcName, leaseMs);
+        const since = step.attemptStart == null ? null : new Date(Number(step.attemptStart));
+        const recorded = step.childRunId ? await this.getRun(step.childRunId) : null;
+        const current = recorded && (since ? recorded.createdAt >= since : (step.currentAttempt ?? 1) <= 1);
+        const child = current
+            ? recorded
+            : step.leaseExpiresAt == null || (!since && (step.currentAttempt ?? 1) > 1)
+                ? null
+                : await this.adoptChildRun(rpcName, step.workflowStepId, since, step.childRunId);
+        if (!child)
+            return this.claimStepAttempt(runId, stepName, rpcName, leaseMs);
+        if (child.id !== step.childRunId)
+            await this.setStepChildRunId(step.workflowStepId, child.id);
+        if (SETTLED_RUN_STATES.has(child.status))
+            await this.tellParentOfChild(runId, step, child);
+        return null;
+    }
+    /** The newest run of `rpcName` started for this step in its current attempt, if any. */
+    async adoptChildRun(rpcName, stepId, since, earlier) {
+        let query = this.db.selectFrom('workflowRuns').select('workflowRunId')
+            .where('workflow', '=', rpcName)
+            .where(sql `wire::jsonb->>'parentStepId'`, '=', stepId);
+        if (since)
+            query = query.where('createdAt', '>=', since);
+        if (earlier)
+            query = query.where('workflowRunId', '!=', earlier);
+        const row = await query.orderBy('createdAt', 'desc').executeTakeFirst();
+        return row ? this.getRun(row.workflowRunId) : null;
+    }
     async findScheduledSteps(limit, offset) {
         const rows = await this.db
             .selectFrom('workflowStep as s')
```

## 4. Bugs fixed by the patches

### 4.1 `rpc.startWorkflow` with a wire drops the step's run as parent (#22, core patch)

**What happens.** Inside a workflow step, `rpc.startWorkflow(name, input)` records the step's run as the new run's
`parentRunId`, taken from `wire.workflowStep.runId`. When the caller passes `options.wire`, the default wire is
replaced whole and `parentRunId` is lost. For example, a caller may pass `{ wire: { type: 'http', pikkuUserId } }` to
name the run's owner. So the same call from the same step starts an orphan or a child, depending only on whether it
named an owner.

Learner starts every run with an explicit wire, because the owner is checked on read. Without the fix, no run
started from a step names its parent. Learner used to work around this with a `PgKyselyWorkflowService` subclass.

**Fix (in the patch).** In `ContextAwareRPCService.startWorkflow` (`dist/wirings/rpc/rpc-runner.js`):

- When `options.wire` is passed, merge it over `{ parentRunId }` from the calling step.
- A wire that names its own `parentRunId` keeps it.
- With no `options.wire`, nothing changes.

**Regression test.** `learner/packages/functions/test/pikku-patches.test.ts`, "rpc.startWorkflow from inside a step names that step's run as the
parent, even with an explicit wire". It fails unpatched and passes patched.

### 4.2 Concurrent orchestration passes of one run renumber its looped steps (core patch)

**This was found by reading the code; it has not been reproduced against a running server.**

**What happens.** Every pass of a run in one process shares one replay context. `runWorkflowJob` calls
`beginReplay`, which resets the context's step ordinals, before the pass takes the run lease. A second pass that
arrives mid-run resets the ordinals under the first, so the first pass's looped steps (`name#n`) are renumbered. The
lease turns the second pass away, but only after the ordinals are already reset.

**Fix (in the patch).** `PikkuWorkflowService.runWorkflowJob` runs one pass per run at a time in each process, in
arrival order, through a per-run promise chain (`this.runPasses`). A failed pass releases the run for the next one.
Other processes have their own contexts and are fenced by the run lease. A cleaner upstream fix would take the lease
before `beginReplay`, or give each pass its own replay context.

**Regression test.** `learner/packages/functions/test/workflow-orchestration-serial.test.ts`:

- Three passes of one run never overlap and run in order.
- Passes of different runs still overlap.

### 4.3 A parent step waits forever on a child that already settled (kysely patch)

**What happens.** A child run settles in one write. Its parent step hears of it in a second write
(`onChildWorkflowCompleted` or `onChildWorkflowFailed`). If the process dies between the two, or the second write
fails once:

- The parent step stays `running` (or `pending`/`scheduled`), with a `childRunId` that points at a settled run.
- `findStalledRunIds` counts a `running` step with a `childRunId` as in flight, so the sweep never picks the parent up.
- The parent waits for good.

Reproduced with `pikku serve`: SIGKILL while a trigger holds the parent-step write. After a restart, the child is
`completed` and the parent stays `running`.

**Fix (in the patch).** `findStalledRunIds` first finds every unsettled step of a `running` (or `compensating`) run
whose child settled before `before`:

- **The child belongs to the step's current attempt** (created at or after the attempt's first
  `workflow_step_history` row): `tellParentOfChild` writes the child's outcome to the step, fenced by the attempt,
  then resumes the parent. A `WorkflowStepSupersededError` means a newer attempt owns the step, and it is ignored.
- **The child belongs to an earlier attempt** (a retry keeps `childRunId`) and the step is `running` with a lapsed
  lease: the run is returned for resume, and the claim (4.4) adopts or starts the retry's child.

The result is merged with the original idle-run query (`findIdleRunIds`).

**Upstream suggestion.** Make the child's settle and the parent step's update one transaction. Failing that, treat
"step has a settled child" as not in flight in the recovery query.

**Regression tests.** In `learner/packages/functions/test/pikku-patches.test.ts`, "recovery tells a parent whose child settled without telling it".

### 4.4 A fan-out of child workflows starts children twice (kysely patch)

**What happens.**

1. Core releases a queued child step's lease once the child starts.
2. A replay of the parent re-arms the waiting step (`scheduled`) and dispatches it.
3. `claimStepForExecution` claims it and starts a second child.
4. A parallel fan-out (`Promise.all` of child `workflow.do`) replays every time a sibling settles, so every child
   still waiting is started again.

In Learner's simulated-learner experiment, one wave ran its learners 2 to 4 times. A related gap: a kill between the
child's start and `setStepChildRunId` leaves the child unrecorded, and once the lease lapses the claim starts
another.

**Fix (in the patch).** A new `claimStepForExecution` reads the step and its current attempt's start before it
claims:

- **The current attempt already has a child run:** the claim returns `null`. A child that has already settled tells
  the step now.
- **No recorded child, but the step has been claimed before (it has a lease):** the step adopts the newest run started
  for it in this attempt. `adoptChildRun` matches `workflow = rpcName AND wire::jsonb->>'parentStepId' = stepId`. The
  adopted run is recorded with `setStepChildRunId`.
- **Anything else** (a first claim, a retry starting its child, a failed or succeeded step): the original claim, now
  named `claimStepAttempt`.

**Upstream suggestion.** Store the parent step id in its own indexed column, as `parent_run_id` is (see #33). Make
"start child" and "record `childRunId`" atomic, or idempotent on `(parentStepId, attempt)`.

**Regression tests.** In `pikku-patches.test.ts`, "the claim never starts a second child (fix c)", among them "killed
between starting the child and recording it". The cases that would start a second child also run the original claim
on an identical row, to show that it does.

### 4.5 A worker killed mid-unwind leaves the run `compensating` for good (#31, kysely patch)

**What happens.** A failed run with a compensate handler goes `compensating`. `driveUnwind` then works the compensate
step inline under the run's lease (`compensateFunctionStep` → `runInline`), so the step row is `running` with
`lease_expires_at` NULL. If the worker is SIGKILLed there, nothing drives the run again: `findIdleRunIds` only looks
at runs whose status is `running`. SIGTERM is fine, because the graceful stop hands the step over.

A second form: a run that goes `compensating` while a forward child step is in flight waits for that child
(`plan.forwardInFlight`). If the child settles and the kill loses its tell to the parent:

- Idle recovery skips the run, because a `running` step with a child counts as in flight.
- The stalled-child pass covered `running` parents only.

**Fix (in the patch).**

- `findIdleRunIds` takes `status in ('running', 'compensating')`. The orchestrator job sends a `compensating` run to
  `driveUnwind`, which finds the step `running` with no lease, dispatches it again and finishes the unwind once.
- The stalled-child pass (4.3) also takes `compensating` parents.

**Upstream suggestion.** Recovery should cover every non-settled run state, with a crash test per state.

**Regression tests.**

- In `pikku-patches.test.ts`, "a worker killed mid-unwind (a compensate step running, no lease): the compensating run
  is listed (#31)". Unpatched, the run is not listed.
- In `pikku-patches.test.ts`, "a compensating parent waiting on its settled child is told too".

### 4.6 `pikku dev` / `pikku serve` always bind 127.0.0.1 (#24, cli patch)

**What happens.** Both commands hard-code `const bindHostname = '127.0.0.1'`, overriding any `hostname` that
`createConfig` returns, and neither has a `--host` option. A server in a container (a dev compose) cannot be reached
from another container or from a published port. The standalone build's generated entry already does
`process.env.HOST || config.hostname || '0.0.0.0'`.

**Fix (in the patch).** `const bindHostname = process.env.HOST || '127.0.0.1'` in `dev.js` and `serve.js`. When `HOST`
is unset, the bind stays loopback-only. The user-facing `hostname` (`localhost`) is unchanged. Learner's
`docker/compose.yml` sets `HOST=0.0.0.0`.

**Caveat for upstream.** zsh sets a shell parameter named `HOST` (not exported by default). A `--host` option, a
`PIKKU_HOST` variable, or honouring `config.hostname` would avoid the clash.

## 5. Gaps Learner works around in its own code

These have no patch. Each workaround is Learner code that should be deleted once Pikku fixes the gap.

### 5.1 A step's retry is two writes (#28)

**What happens.** A step's retry is `setStepError`, then `createRetryAttempt` (in core's `workflow-step-retry.js`).
A process that dies between the two leaves the step `failed` with attempts left, and replay then fails the whole run.

**Learner's workaround.** The worker lifecycle's `beforeStart` (`learner/packages/functions/src/lifecycle.ts`) calls
`retryInterruptedSteps` (`learner/packages/core/src/lib/workflow/workflow-runs.ts`) under Learner's role fence, before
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

**Guard test.** `learner/packages/core/src/lib/workflow/workflow-runs.test.ts`, "a step left failed between its error
and its retry write gets its retry".

### 5.2 The standalone build starts `schedulerService` everywhere and stops it in the wrong order (#29)

**What happens.** The `deploy-standalone` adapter calls `await singletonServices.schedulerService?.start()` on every
role, before the lifecycle runs; `pikku serve` and `pikku dev` don't. It then stops singletons in its own order, so
the pg-boss scheduler's `stop()` ran after pg-boss had closed ("Database not opened").

Unfixed, the release API (and a worker with schedules disabled) would have run every schedule, ahead of the
worker's fence.

**Learner's workaround** (in `learner/packages/functions/src/platform-services.ts`, the pg-boss platform module):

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

A default in the output schema makes the field optional in the step result's type. So a workflow that returns a
step's result does not match its own Zod output type. Three Learner workflows call `Output.parse(result)` to get past
this. **Fix in Pikku:** type step outputs from the schema's output side (`z.output<>`).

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
  that tree, and codegen fails if `learner/.pikku` holds more than the `backends/` and `sdk/` that `pikku all`
  writes there regardless.
- `scripts/migrate.ts` passes `-o` to a temporary directory.
- The deploy clears both locations.

**Fix in Pikku.** One generated tree per project, and the scaffold imports the main package's tree.

### 5.9 An index of Learner's on Pikku's `workflow_runs` (#33)

The kysely patch's `adoptChildRun` (4.4) looks up runs by `wire::jsonb->>'parentStepId'`. Learner adds this
migration (`db/postgres/0050_workflow_runs_parent_step_index.sql`):

```sql
CREATE INDEX IF NOT EXISTS idx_workflow_runs_workflow_parent_step ON workflow_runs (workflow, ((wire::jsonb ->> 'parentStepId')));
```

With the index, an EXPLAIN on 50,000 runs shows an index scan. Any later Pikku migration that rewrites `wire` or the
table must keep the index. **Fix in Pikku:** a `parent_step_id` column with its own index, as `parent_run_id` has.
Learner would then drop 0050.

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
| core: `startWorkflow` merges `parentRunId` (4.1) | Drop the rpc-runner hunk of the core patch | pikku-patches "names that step's run as the parent" |
| core: one orchestration pass per run (4.2) | Drop the `runWorkflowJob` hunk | `workflow-orchestration-serial.test.ts` |
| kysely: settled-child recovery (4.3) | Drop `findStalledRunIds`, `tellParentOfChild` and `stepAttemptStart` | pikku-patches "recovery tells a parent whose child settled" |
| kysely: claim adopts the child (4.4), plus a parent-step column (5.9) | Drop `claimStepForExecution` and `adoptChildRun`; add a migration that drops index 0050 | pikku-patches "the claim never starts a second child" |
| kysely: recovery covers `compensating` (4.5) | Drop the `findIdleRunIds` change | pikku-patches "a worker killed mid-unwind", "a compensating parent … is told too" |
| cli: `--host` or `HOST` (4.6) | Drop the cli patch; adjust `docker/compose.yml` if the name changes | Compose smoke test |
| core: retry in one write (5.1) | Delete `retryInterruptedSteps` and its call in `lifecycle.ts` | `workflow-runs.test.ts` "a step left failed between its error and its retry write" |
| standalone scheduler contract (5.2) | Delete the `schedulerService.start` rebinding in `services.ts` | Standalone smoke run: API role runs no schedule; clean SIGTERM |
| Standard Schema at run time (5.3) | Delete `parseInput` (23 calls) and the 7 step `parse` calls | Function input tests (422 on a refinement) |
| Step output typing (5.4) | Delete 3 `Output.parse` calls | `bun run typecheck` |
| Duplicate-lifecycle error (5.5) | Optional: keep `**/*.fixture.ts` in `ignoreFiles` | `pikku serve` boots with queues |
| Inspector under Bun plus config key (5.6) | Remove `PIKKU_INSPECTOR=go` from scripts, units and `scripts/stack.ts` | `pikku serve` boot; full suite |
| Backend name for config and lifecycle (5.7) | Replace `LEARNER_RUNTIME_ROLE` with the backend name | Deploy health and worker heartbeat |
| One generated tree (5.8) | Delete `scripts/pikku.ts`'s `-o` (callers run the CLI directly), the `-o` in migrate and the second clear in the deploy | Cold `bun run generate`, then `bun run typecheck` |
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
