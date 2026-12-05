# Learner

The Learning app on its own: a Bun workspace with no dependency on the host it
was extracted from. `MIGRATION-LOG.md` says what came over and what did not.

Two Pikku projects share this workspace (ALL-35): `learner/` (the server, its
clients and their tooling) and `studio/` (the desktop app, brought in with its
history, and the web app). Root holds only the workspace files, the git hooks and CI.

## Layout

| Path | What |
|---|---|
| `learner/packages/contract` | Wire contract for the clients: RPC schemas, typed fetch client, shared pure hook modules. Imports only `zod`. |
| `learner/packages/core` | Learning domain code: services, lib, seeds, generated DB types. |
| `learner/packages/llm` | LLM providers, CLI harness, Langfuse transport. |
| `learner/packages/functions` | Shared definitions: functions, workflows, the route/queue/schedule tables, migrations. No host code. |
| `learner/packages/functions` | The runtime, on the Pikku framework (the only one). Wirings are GENERATED from the shared tables by `learner/packages/functions/scripts/gen-wiring.ts`; never hand-register a function there. |
| `studio/apps/web` | Vite + React + Tailwind Learner UI. |
| `studio/` (rest) | learner-desktop's Swift menu-bar app, as it was in its own repo. |
| `learner/clients/hook` | Claude/Codex native hook (`src/index.ts`). |
| `learner/clients/uploader` | `learner-upload`: tails a remote machine's Claude/Codex transcripts into `uploadTranscript` (device key). Durable + self-healing; see its README. |

The hook, the uploader and the web app import **only** `@learner/contract` (enforced by
`learner/tests/separation.test.ts`). A new RPC a client needs goes into
`learner/packages/contract/src/rpc.ts`; `contract-coverage.test.ts` checks it exists on
the server.

## Commands

```bash
bun run typecheck                      # tsc --noEmit over the whole workspace
bun run test                           # bun test with /etc/learner/db.env (integration tests hit learner_test)
bun --env-file=/etc/learner/db.env learner/scripts/migrate.ts [--test|--sim]   # `pikku db migrate` on learner/db/postgres (ledger sql_migrations)
bun learner/scripts/gen-registry.ts            # after adding/removing a *.function.ts or *.workflow.ts
bun run build:web
bun run contract:json                  # regenerate learner/packages/contract/contract.json

# run (port 3010)
bun run start                          # API  (learner/scripts/runtime.ts api: runs the runtime's `prepare` codegen first)
bun run worker                         # worker
LEARNER_PORT=3019 bun run gate         # api + upload + uploader + queue + hook + kill -9/resume + pairing (both configurations); the dev API holds :3010, and the gate pauses learner-worker while it runs

# pairing with learner-desktop (learner/docs/specs/server-desktop-pairing.md)
bun learner/scripts/install.ts --out DIR [--api-url URL] [--growthbook ...] [--apply]   # render (and install) a new server's endpoint config
bun --env-file=/etc/learner/db.env --env-file=/etc/learner/learner.env learner/packages/functions/scripts/mint-api-key.ts --device ID --pairing-code   # PRINTS the one-paste code learner-pair-v1:… for the operator
bun --env-file=/etc/learner/db.env --env-file=/etc/learner/learner.env learner/packages/functions/scripts/mint-api-key.ts --ci-mint [--revoke]   # PRINTS a key that can only create/seed/revoke CI test devices (spec, round 2)
bun --env-file=/etc/learner/db.env --env-file=/etc/learner/learner.env learner/scripts/pairing-server.ts --topology same-machine|remote [--port 3019] [--pairing-dir DIR] [--check]   # a real server on the TEST DB + throwaway pairing file

# framework runtime codegen (also run by `prepare`; fails on any CLI diagnostic)
cd learner/packages/functions && bun run generate     # gen-wiring.ts + `bun ../../../node_modules/@pikku/cli/dist/bin/pikku.js all` (never bunx)
# pikku.config.json is at learner/ (the inspector must see learner/packages/functions/src); any other writing pikku
# command takes `-o learner/packages/functions/.pikku`, or it writes a stray learner/.pikku
bun ../../../node_modules/.bin/pikku graph <functionId> --inspector go -o /var/tmp/<scratch>   # from learner/packages/functions
```

## Checks: hooks, CI, merge rule

Three tiers, each kept as small as it can be; `learner/docs/checks.md` has the why.
Turn the hooks on once per clone: `bun run hooks:install`.

| Tier | Runs | Budget |
|---|---|---|
| pre-commit (`.githooks/pre-commit`) | only the tests co-located with staged files | seconds |
| pre-push (`.githooks/pre-push`) | `typecheck` + full suite, in parallel | < 1 min |
| CI (`.github/workflows/ci.yml`) | the same two, clean checkout, throwaway Postgres | required to merge |

`main` takes changes only through a PR with a green CI and the owner's
approval; repo admins bypass that, so direct pushes from the dev box still
work. `bun run gate` is in none of them (it needs `/etc/learner/*.env` and a
running stack): run it by hand before a release.

Agents push straight to `main` as the owner without asking: the pre-push hook
is the gate. Never `--no-verify`; a red hook means fix and push again. See
"Agents pushing as the owner" in `learner/docs/checks.md`.

## Dev box: everything hot-reloads

On dev.biztoolz.app nothing is rebuilt or restarted by hand. `learner-web`
runs the Vite dev server (:5180, base `/learner/`) behind nginx, so UI edits
hot-update in the open browser. `learner-api` and `learner-worker` run
`runtime.ts dev` / `worker-dev`: a source change under `packages/` stops the
server (graceful), re-runs `prepare` (codegen), and starts it again (a new
migration is applied at the next restart, i.e. `bun run deploy`); a server that dies or fails to load exits the unit non-zero so systemd
restarts it. A new `*.function.ts` / `*.workflow.ts` still needs
`bun learner/scripts/gen-registry.ts`. The watcher reloads code, not the environment:
a new key in `/etc/learner/*.env` needs a restart.

**Moving `/root/learner` to a new `main`: `bun run deploy`, never a bare
`git pull`.** It first drains: stops the API, pauses the schedules and
waits (`LEARNER_DEPLOY_DRAIN_SECONDS`, default 300; 0 skips it) until no
workflow run is in flight and no queue job is due; on a timeout it lists the
runs, brings both units back on the old code and exits 1. The API is down
for the whole drain (hooks retry about 45 s), so deploy at a quiet moment. A
listed run that never moves (an orphan) blocks every deploy: settle it, or
deploy with `=0`. Then it stops both
units, pulls fast-forward, runs `bun install --frozen-lockfile`, clears the
git-ignored `learner/packages/functions/.pikku`, starts both units (each runs
prepare and migrate before serving) and waits for API health and a fresh
worker heartbeat; non-zero means look at
`/var/log/learner/{deploy,api,worker}.log`. From an interactive session run
the command in the header of `learner/scripts/deploy.ts` (a `systemd-run` transient
unit with `HOME=/root` and an `ExecStopPost` that brings the units back if
the deploy is killed), so an ssh hang-up cannot kill a pull mid-checkout. Starting a server
through `runtime.ts` applies pending migrations to its `DATABASE_URL`, so run
`bun run start|worker|gate` only from a `main` checkout against a shared DB.
`build:web:proxied` / `dist-proxied` are not used on dev.

## Migrations

`learner/db/postgres` holds every migration; `pikku db migrate` (through `learner/scripts/migrate.ts`) applies
them and records them in `sql_migrations`. A database the old runner migrated (ledger `learner_migrations`)
is baselined ONCE, at the commit that switched runners (ALL-41, before any later migration is added), and
only then migrated:

```bash
cd learner && set -a && . /etc/learner/db.env && set +a && \
  LEARNER_DATABASE_URL="$DATABASE_URL" PIKKU_SKIP_TYPE_IDENTITY_CHECK=1 \
  bun ../node_modules/@pikku/cli/dist/bin/pikku.js db baseline --inspector go
```

Repeat with `DATABASE_URL`/`LEARNER_DATABASE_URL` set to `learner_sim` (and `learner_test` where it
exists). `learner_migrations` and `learner_migrations_lock` can be dropped after.


- Secrets live in `/etc/learner/*.env` (mode 600). Never print them; read key
  names with `sed 's/=.*//'`.
- Functions: the RPC name is the export name. `expose: true` puts it on
  `/rpc/<name>`; `scopes: ['admin']` requires an admin session.
- Workflow step bodies must be idempotent: a step that was running when its
  process died runs again on resume.
- Schedules are off unless `LEARNER_SCHEDULES_ENABLED=true`.
- Learner is Pikku-native (owner decision 2026-11-11, `MIGRATION-LOG.md`
  "Amendment 3"). Pikku is the runtime; shared code and docs may name and
  import it. Build with Pikku constructs (functions, workflows and steps,
  queues, schedules); it is the only runtime (the standalone engine was
  removed 2026-11-13). The hook, the uploader and the web app still import
  only `@learner/contract` (`learner/tests/separation.test.ts`).
- The release ships the application plus the Pikku runtime basics, vendored
  in. It does NOT ship the test suite or development tools (the Pikku
  CLI/codegen, the Console, scenario and test tooling); Pikku's tests and
  checks are a development and CI gate. So: (1) generated wiring is produced
  at build time and shipped, because the code generator is not in the release
  (gap: `learner/scripts/runtime.ts` still runs the `prepare` codegen at start);
  (2) runtime code never imports a dev-only `@pikku/*` package. The Console
  and the workflow graph are development-box diagnosis tools; health signals
  must work without them, in the app's own health surface.

## Restart-proof: a hard requirement (owner, 2026-11-11)

A restart of `learner-api` or `learner-worker` at ANY instant (SIGTERM,
SIGKILL, a `bun --watch` reload, a deploy, a reboot) must never lose work,
duplicate an effect, or leave anything waiting for a person. "Do not restart
the service" is never the fix; durability is. Full rule, the reviewer
checklist and the test pattern: `learner/docs/operations/restart-safety.md`.

- **Where work lives.** Anything that outlives one request, or has an effect
  outside its own database transaction (an LLM call, a paid call, a
  notification, a file, another service), runs as a step of a Pikku durable
  workflow (or a Pikku queue job that starts one). No `setTimeout`/
  `setInterval` loops, in-memory queues, fire-and-forget promises or detached
  scripts hold work that matters. Pure reads and single-transaction writes
  are exempt.
- **Self-healing.** A step interrupted mid-flight is resumed or re-run by the
  runtime with no operator action: reservations carry a lease and heartbeat,
  orphans are reclaimed on boot and periodically, and a result that finished
  after its owner died is adopted, not discarded. A state that only a human
  can leave ("blocked, review receipts") is a defect unless the spec names
  the human decision it waits for.
- **Exactly-once effect.** Steps are idempotent (idempotency key or atomic
  claim), so a re-run publishes one reading, sends one notification.
- **Paid calls.** "Never repeat an unreceipted call" applies only to a
  backend declared metered and remote. A local child process (the Codex CLI)
  is repeatable: write its result to a durable per-attempt location and adopt
  or re-run.
- **Proof.** Every new or changed workflow, step, queue job or schedule ships
  a crash-recovery test that kills the process mid-step (SIGKILL and
  SIGTERM), restarts it, and asserts completion, one effect and no blocked
  row. A change without it is not done.
- **Review.** Every reviewer, human or agent, fills in the restart-safety
  checklist in `learner/docs/operations/restart-safety.md` and reports CLEAN only if
  every row passes; "not applicable" needs the reason written down. Anyone
  briefing a reviewer includes that checklist in the brief.

## Least code, built from shared Pikku parts (owner, 2026-11-11)

The smallest total amount of code and tests that meets the requirement, with
the fewest functions, and workflows that build on and reuse each other the
Pikku way. Detail and the reviewer's reduction pass:
`learner/docs/operations/restart-safety.md` ("Reduction pass").

- Before writing a function, step, workflow, queue or schedule, find the one
  that already does it and call it (a workflow starts a sub-workflow or
  invokes an existing function by RPC name; a step body is an existing
  function, not a copy). A second implementation of the same thing is a
  defect.
- One mechanism per concern, shared by every workflow: one reservation/lease/
  reclaim path, one idempotency helper, one LLM call step, one crash-test
  harness. A new workflow adds its own steps only.
- Tests: one test per behaviour, at the lowest tier that can fail for it.
  Delete a test that another test already makes redundant; share fixtures and
  harnesses, do not copy them.
- No compatibility shims, dead branches, unused exports or speculative
  options. Remove what a change makes unused, callers included.
- **Review.** Every reviewer runs the reduction pass and lists, with line
  counts, what can be deleted, merged or replaced by an existing Pikku
  construct. A review is CLEAN only when that list is empty; the author
  applies it and reports lines and functions before and after.

## Reviewing with the Pikku graph

The Pikku CLI reads the project's wiring graph: workflows and their steps, which
function calls which, and what wires each function (HTTP, queue, schedule,
workflow step). Run from `learner/packages/functions` after `bun run generate`;
`--inspector go` is required (the default inspector cannot load our Zod schemas
under Bun), and each command takes a few seconds. Never `bunx pikku`.

```bash
cd learner/packages/functions
P="bun ../../../node_modules/@pikku/cli/dist/bin/pikku.js"
$P meta workflows list --inspector go               # every workflow id
$P meta workflows get <workflowId> --inspector go   # its steps: rpc, child workflow, branch, fanout (sequential|parallel), retries
$P graph <functionId> --inspector go                # callers (workflow steps, queues, schedules, routes) and callees (steps, child workflows)
$P graph <functionId> --json --inspector go         # the same, plus callees.invokes / startsWorkflows
$P meta wires list --inspector go                   # wire counts by type
$P meta wires queue --inspector go                  # every queue wire -> function (also: http, scheduler)
$P meta grep "<terms>" --inspector go               # find a function, workflow, wire or table by name
$P info functions --inspector go                    # every registered function
```

- **Workflows and steps:** `meta workflows list`, then `meta workflows get` per workflow.
- **Callers and callees of a function:** `graph <functionId>`.
- **A function's wirings:** the callers of `graph <functionId>` (queue, scheduler, http, workflowStep), or
  `meta wires queue|http|scheduler`.
- **Orchestration outside a workflow:** the graph cannot show it. Our functions are re-exported through generated
  files and start workflows through `startWorkflowOnce` or the workflow service, so `graph --json` reports
  `startsWorkflows: []` even for a function that starts one; scripts are not in the graph at all. Find it with:
  `rg -n "startWorkflow|startWorkflowOnce|resumeWorkflow|setInterval|for \(;;\)|while \(true\)|Bun\.sleep" learner/packages learner/scripts -g '!*.test.ts' -g '!**/generated/**' -g '!**/.pikku/**'`.
  A hit outside a `*.workflow.ts` step body, a queue job that only starts a workflow, or the worker boot is
  orchestration outside Pikku: report it.

**Every review reports the graph nodes its diff touches.** List the changed functions and workflows:
`git diff --name-only <base>... | xargs rg -o --no-filename "export const (\w+) = define(Sessionless|Void)?(Function|Workflow)" -r '$1'`,
run `graph` on each (and `meta workflows get` on each workflow), and put in the review: every touched node, its
callers and callees, and any new or removed wire, step or child workflow. A review without that list is not CLEAN.

## GrowthBook

Agents may read and write GrowthBook. The API address, the admin key file and the
backup rule are in `learner/docs/operations/growthbook.md`. Never treat a GrowthBook change
as blocked on an admin.
