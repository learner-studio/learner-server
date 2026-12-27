# Checks: what runs when, and why it is this small

Three tiers. Each one runs the cheapest checks that can catch what it is there
to catch, and leaves the rest to the next tier. They get slower and harder to
skip as code gets closer to `main`.

| Tier | Where | When | Runs | Measured | Skippable? |
|---|---|---|---|---|---|
| pre-commit | your machine | `git commit` | tests co-located with the staged files | ~1–5s | `--no-verify` |
| pre-push | your machine | `git push` | framework codegen (`bun scripts/generate.ts` in `packages/functions`: `pikku all`, red on any CLI diagnostic but the untyped contract fields it counts, PKU466), `pikku update` (red when a newer `@pikku/*` is published; warns only when the registry is unreachable or takes over 15 s; `LEARNER_SKIP_PIKKU_UPDATE=1` skips this check alone), then `typecheck` + the required tests, in parallel; those on a fresh database in CI's Postgres image (`scripts/test-clean-db.ts`) | ~15s with an empty list | `--no-verify` |
| CI | GitHub Actions | every push to `main`, every PR | the same two (`typecheck` always; `test` = the required tests), on a clean checkout with a throwaway Postgres | ~2 min | no: a PR cannot merge red |

Timings measured 2026-10-27 on the dev box: typecheck 15s, full suite 44s
(130 files, 798 pass, 84 skip). Since ALL-182 (2026-12-09) neither pre-push nor
CI runs the full suite: see "Which tests run" below.

## Which tests run (ALL-182)

**By default, no test file runs** in CI's `test` job or in the pre-push hook.
They run only the files the **reviewer or the owner** says are necessary.
`typecheck` is unchanged and always runs.

- **The list:** `ci/required-tests.txt`, checked in, **empty by
  default**. One path per line, relative to the repository root: a
  `*.test.ts` / `*.test.tsx` file or a directory of them. `#` starts a comment.
- **Who sets it:** the reviewer (in the review, naming the tests the change
  needs) or the owner. An author does not add tests to it on their own say-so.
  A required test that should stop being required is taken off the same way.
- **Per PR:** a PR description may also hold a block, which CI's `test` job
  adds to the list for that run only:

  ```
  Required-Tests:
  - packages/functions/test/example.test.ts
  ```

  It reaches `run-tests.ts` as `REQUIRED_TESTS_PR_BODY` (env only, never
  interpolated into a shell). The pre-push hook reads only the file.
- **Empty list:** `run-tests.ts` prints `0 tests required
  (ci/required-tests.txt is empty)` and exits 0, so the required
  `test` check on `main` stays green.
- **A listed path that does not exist** (or is outside the repository, or is
  not a test file, or a directory holding none) **fails the run**. It is never
  skipped.

**Run one test locally** (the pre-commit hook does the same with the files
next to what you staged):

```bash
bun run test -- packages/functions/test/foo.test.ts     # dev box: reads /etc/learner/db.env
bun scripts/run-tests.ts packages/functions/test/foo.test.ts   # no env file
bun scripts/test-clean-db.ts packages/functions/test/foo.test.ts   # on a fresh CI-like database
```

**Run the full suite by hand** (manual or scheduled, never a gate):

```bash
bun run test -- --all          # every *.test.ts except integrations/ and the long sim test
bun scripts/test-clean-db.ts --all
```

`--all` leaves out `packages/functions/test/simulated-learner.test.ts`
(the simulated-learner workflow end to end, ~30 min, 1,900,000 ms budget); it
runs only when named, by hand or in the list. Keep load modest on the shared
dev box: `TEST_CONCURRENCY=2`.

## Setup (once per clone)

```bash
bun run hooks:install        # = git config core.hooksPath .githooks
```

Git does not carry hook config inside the repo, so a fresh clone has no hooks
until you run this. CI does not depend on it.

## Why each tier holds what it holds

**pre-commit: co-located tests only.** You commit far more often than you
push, so every second here is paid many times. It runs `foo.test.ts` when you
stage `foo.ts` (or the test itself), nothing else; a docs-only commit runs
nothing. It does **not** typecheck (15s) or follow imports: a change to `foo.ts`
that breaks `bar.test.ts` is caught at push. A hook that is slow gets skipped
by habit, and a skipped hook catches nothing.

**pre-push: typecheck + the required tests.** Typecheck catches what the commit
tier skipped; the tests are the ones in `ci/required-tests.txt` (none by
default, "Which tests run" above). The two run side by side. It is
exactly what CI runs, on the same kind of database: `scripts/test-clean-db.ts`
(when the list is not empty) creates a fresh database in a long-lived `postgres:17` container
(`learner-ci-pg`, 127.0.0.1:55440, data on tmpfs, ~600 MB), migrates it, runs
the suite and drops it. Measured 2026-11-11: ~55s for the suite including the
migration. Without Docker the hook falls back to `learner_test` and says so in
its output.

**CI: the same checks, but on the commit itself.** Both hooks read your
*working tree*: uncommitted edits, yours or another agent's in a shared
checkout, a stale generated file, a local env var. Any of those can make a hook
pass on code that does not work from a fresh clone. CI checks out the exact
commit on a machine that has never seen this box, installs with
`--frozen-lockfile`, migrates an empty Postgres, and runs the required tests. Only CI
can block a merge.

## Deliberately left out

| Check | Why not in a tier | When to run it |
|---|---|---|
| `bun run gate` | boots the API + worker, needs `/etc/learner/*.env` and a free :3010 | by hand, before a release |
| `bun run build:web` | the UI build; typecheck already covers its types | when you touch `apps/web` build config |
| `integrations/*` | separate toolchains, rarely changed | when you touch them |
| lint / format | there is no linter in this repo; adding one is its own decision | — |

If one of these starts catching real breakage, add it to the cheapest tier
that can hold it, and update the table above with its measured cost.

## Scenarios: the running server, through its API (ALL-227)

The behaviour tests that need a running Learner (API and worker) are Pikku
scenarios in `packages/functions/test/scenarios/` (`*.scenario.ts`,
shared steps in `learner.steps.ts`). A scenario drives and checks only through
RPCs, as a virtual user (`operator`, `otherOperator`; `virtual-users.virtual-user.ts`).
Those two are admins only because the runner sets `LEARNER_ADMIN_EMAILS` for
its own server; no production path grants them anything, and virtual-user
sign-in is open only under `pikku dev`.

```bash
docker run -d --rm --name learner-scen-pg -e POSTGRES_PASSWORD=scen -p 127.0.0.1:55427:5432 postgres:17
docker exec learner-scen-pg createdb -U postgres learner_scenarios_test
TEST_CONCURRENCY=2 PIKKU_MAX_CPUS=2 \
  DATABASE_URL=postgres://postgres:scen@127.0.0.1:55427/learner_scenarios_test bun run scenarios   # every scenario, then the crash proof
#   --features operatorRunsFeature  --flows a,b   only those (export names; no crash proof unless --crash crash-grading,…)   --no-crash   skip it
docker rm -f learner-scen-pg
```

`scripts/scenarios.ts` migrates the database, starts an API on `LEARNER_PORT`
(default 3019; the dev API holds 3010) and a worker with a configuration of its
own (nothing from `/etc/learner`, an empty `HOME`), runs `pikku scenario run
local`, then the **crash proof**: per entry of `CRASHES` and per signal
(SIGKILL, SIGTERM) it starts the worker (or the API) holding a step after its
side effect and before what records it, runs that entry's tagged scenarios,
kills the held process group, starts a new one, and passes only if the run
completes over the API with one effect. Every service is the app's own: only
what leaves the process is faked. `claude`, `codex` and `agy` are `/bin/false`,
except on the worker of a grading case, whose `codex` is a fake slow CLI that
counts its calls (`fakeCli`, `crash-harness.ts`); the API-kill cases put a TCP
hop (`dbHold`) between the API and Postgres that holds one decision write
before it reaches the database or after it commits. A grading case (a
prepared grading, a drift week) and the stall check are seeded and started by
`test/scenarios/seed.fixture.ts`, not by their RPCs: `startLearningConceptAssessment`
needs vector-turn evidence of the session user's, and `runLearningDriftPanel`
starts once per week, so a second signal's case would read `existing: true`.
The fixture names the runs to the scenario in `LEARNER_SCENARIO_RUNS` and
afterwards checks what the API does not show (replicates, leases, reclaims,
model generations, the takeover log, the paid calls); a run the scenario reads
belongs to the operator who reads it. The plain run holds back the `graded`
scenarios (they run only in their crash cases, where the worker has the fake
model) and the `stall-check` one, which runs last (`--crash stall-check`): it
switches reactive grading on for both operators, and the runner removes those
rows after. A case that fails, by its check or an exception, is reported and the
next one runs on a live stack. The database name must end in `_test` and must not be `learner_test`: the
runner refuses any other (the experiments refuse other names too). It prints `ok`
or `FAIL` per part and exits non-zero on any failure, keeping its logs under
`/var/tmp/learner-scenarios/`. `scripts/stack.ts` is the one way the gate and the
runner launch and stop a server process.

The run takes about four minutes (27 before ALL-554), for two reasons:

- **Lanes.** The crash cases are dealt out to `--lanes` lanes (default 4; `--lanes 1` for one stack). A lane is the
  same script on the next port (`LEARNER_PORT`, +1, +2, …) with its own API, worker and database: a copy of the
  migrated one (`<name>_lane<n>_test`, created from it as a template and dropped at the end by that name). The role
  needs `CREATEDB` and a `postgres` database to connect to; a lane holds about 25 connections. The first lane also
  runs the plain scenarios. Any lane's failure fails the run; the summary names each part, its time and its lane.
- **A short lease.** A killed worker's step is taken back when its lease lapses and a recovery sweep sees it. The
  runner's servers hold a step for 15 s, not 60 s (`PIKKU_WORKFLOW_STEP_LEASE_MS=15000`; a run's lease is half, 7.5 s)
  and sweep every 3 s, not 30 s (`LEARNER_WORKFLOW_RECOVERY_MS=3000`, `config.ts`). A lease is still renewed three
  times in its length (every 5 s), so a live step is never taken. No unit or environment file sets either variable:
  production keeps 60 s and 30 s. The lease is a constant in Pikku, read from the environment by a patch
  (`docs/upstream/pikku-workflow-lease-configurable.md`).

## Merge rule on `main` (GitHub ruleset "main")

- Changes reach `main` through a pull request.
- The PR needs the `typecheck` and `test` CI jobs green. GitHub requires no
  human approval (since 2026-12-23). Our own rule still stands: an independent
  agent reviews each change before it merges.
- No force-pushes to `main`, and it cannot be deleted.
- Repository admins can bypass the rule, so the owner's direct pushes from the
  dev box keep working. Those still run the pre-push hook and CI.

Anyone can fork the public repo and open a PR. Only people with write access
can merge, and the ruleset above also applies to them.

**Fork PRs and CI.** A PR can edit `.github/workflows/ci.yml` itself, so a
first-time contributor's workflow runs wait for a maintainer to press
"Approve and run" (repo setting: approval required for all outside
contributors). The workflow uses `pull_request`, never `pull_request_target`,
holds no secrets, and has a read-only token.

## Agents pushing as the owner

Agents on the dev box push to `main` directly, with no PR and no human
approval. They authenticate as the owner's GitHub account (an admin, via the
stored git credential), and the ruleset lets admins bypass. What they must
clear is the gate: the pre-push hook runs on every push, and a red hook stops
the push. CI then re-runs the same checks on the pushed commit.

Rules for agents:
- Never `--no-verify`. The bypass exists so humans can skip a broken hook on
  purpose, not so a failing push can get through.
- A red pre-push means fix it and push again; do not ask the owner.
- In a shared checkout the hook reads other agents' uncommitted edits too. If
  it fails on a file you did not touch, commit from your own worktree
  (`git worktree add`) rather than skipping the hook.
- If CI goes red on `main` after a push, the next push fixes it.

## What the local gate missed, and why the database matters (2026-11-11)

7 of 12 CI runs on `main` failed while the same commits passed pre-push. Four
causes, all fixed; the first two only show on a database like CI's:

1. **Collation.** CI's `postgres:17` is `en_US.utf8`; the dev box's
   `learner_test` is `C.UTF-8`. `ORDER BY concept_id` puts `kt-…-c10-0` before
   `kt-…-c1-1` in en_US (it ignores `-`) and after it in C. The prior-blind
   statistics bootstrap resamples concepts by position, so the order moved the
   intervals in the third digit while every estimate stayed equal
   (`mastery-known-truth-seed.integration.test.ts`, about half of all runs on
   CI, never here). Fix: `groupByConcept` returns concepts in code-point order
   of their id, so no statistic depends on the order rows arrive in.
2. **A test that disabled a trigger for everyone.**
   `learning-assessment-run-digest.integration.test.ts` cleaned up with
   `ALTER TABLE … DISABLE TRIGGER`. That waits for every open transaction on
   the table and queues every later insert behind it, and it is table-wide:
   when its hook timed out, the immutability trigger stayed off for the rest of
   the run and an unrelated file failed (`learning-curriculum-generation-store`,
   "expected DELETE to be refused"). Fix: it deletes through a purge
   (`learner.curriculum_purge`), row locks only. **Tests never run DDL on
   shared tables**; use a temp table, a transaction, or the app's own path.
3. **The 5 s per-test default.** On a slow runner the database tests ran 3–5 s
   and passed at up to 4.98 s; the ones that crossed 5 s were killed, and their
   `afterEach` closed the client under the running query, so the failure read
   `error: Connection terminated`. `scripts/run-tests.ts` now passes
   `--timeout 30000` (`TEST_TIMEOUT_MS`): still a hang detector, no longer at
   the normal duration.

4. **A livelocked SQLite backup** (`lossless-archive-sqlite-concurrency`, runs
   43031827372 and 43071341657, 60 s timeout). The archiver copied a live
   SQLite database 256 pages at a time; a commit from another connection
   between steps restarts the copy, so it finished only when a whole pass fit
   between two of the test writer's commits (every ~5 ms). Instrumented: one
   restart per copy at normal speed, 29 with 2 ms added per step. Fix in
   `lossless-archive-files.ts`: one step (`pages=-1`), one read transaction,
   no restart possible; in WAL mode it does not block the writer. This was a
   production bug too: archiving a busy provider database could stall the
   same way.

5. **The gate itself under concurrent pushes** (2026-11-11 evening). One gate
   run peaks at ~75 connections; the gate container allowed 100, so two agents
   pushing at once failed with `sorry, too many clients already` (647 refusals
   in 40 minutes). And the sim and drift tests, which create a database of
   their own, used one per CHECKOUT (or the shared `learner_sim_test`), so
   concurrent runs shared it and every run leaked one (42 databases, 914 MB of
   the 2 GB tmpfs). Fixes: `scripts/test-clean-db.ts` takes one of
   `floor((max_connections - 20) / 90)` slots under `flock` and a push past
   that waits ("all N slot(s) busy; waiting"); a new container gets
   `max_connections=300` (3 slots). Every test that needs its own database
   calls `ownTestDatabaseUrl(kind)` (`packages/core/src/db/own-test-database.ts`):
   one per RUN where the role may create it, tagged with the run, dropped with
   it; the admin-created one per checkout on the dev box otherwise.

Rule for new tests: a result that depends on row order needs an `ORDER BY` that
does not depend on collation (or code that sorts itself); a database test must
leave nothing behind that another file can see. A test that needs a database of its own
calls `ownTestDatabaseUrl`, never a fixed name and never a copy of that helper.

## CI on every push to `main`

Kept. Agents push to `main` directly, so the push run is the only check of the
exact commit on a clean machine; dropping it would leave the PR rule (which
covers outside contributors) as the only CI.

What changed (2026-11-11) is cancellation. GitHub emails "Run cancelled" as
well as "Run failed", and with `cancel-in-progress` on `ci-<ref>` every push to
`main` that landed within ~2 minutes of the next one produced a cancellation
email and a commit with no verdict. Now a PR keeps cancel-on-supersede, and a
push to `main` runs in its own group (`ci-<sha>`) to the end: one email only
when a commit is actually red, and that email names the commit that broke it.
The cost is runner minutes, which are free for a public repo.

## Skipping

`--no-verify` skips a hook for one commit or push. Say why in the commit
message. CI cannot be skipped.
