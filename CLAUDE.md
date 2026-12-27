# Learner

The Learning app on its own: a Bun workspace with no dependency on the host it
was extracted from. `MIGRATION-LOG.md` says what came over and what did not.

One Pikku project, rooted here (`pikku.config.json`): the server, its web app and
its clients. The desktop app is `apps/web/src-tauri` (Tauri); its macOS helper is `apps/desktop` (Swift), outside the Bun
workspace and Pikku's codegen, with its own rules (`apps/desktop/CLAUDE.md`).

## Layout

| Path | What |
|---|---|
| `packages/contract` | Wire contract for the clients: RPC schemas, typed fetch client, shared pure hook modules. Imports only `zod`. |
| `packages/core` | Learning domain code: services, lib, seeds, generated DB types. |
| `packages/llm` | LLM providers, CLI harness, Langfuse transport. |
| `packages/functions` | The backend on Pikku (the only runtime), in the Pikku starter layout: `pikkuFunc` / `pikkuSessionlessFunc` / `pikkuWorkflowFunc` in `src/functions`, wired by hand in `src/wirings/*.wiring.ts` (HTTP routes, queues, schedules, scopes and middleware); `/rpc/:name` is Pikku's own scaffold. `src/config.ts`, `src/services.ts` and `src/lifecycle.ts` are all a process has of its own: Pikku (`pikku dev`, `pikku serve`, the standalone build) is the entry point. |
| `apps/web` | Vite + React + Tailwind Learner UI. |
| `apps/web/src-tauri` | The Learner app for macOS and Linux: `apps/web` packaged by Pikku in a Tauri window, with a Rust core and a first-run setup wizard (its README). `bun run e2e:desktop` drives it. |
| `apps/desktop` | The Swift helper the app starts on macOS: coaching, Pavlok, screenpipe, chat export; built and tested by `.github/workflows/mac-native.yml`. |
| `clients/hook` | Claude/Codex native hook (`src/index.ts`). |
| `clients/uploader` | `learner-upload`: tails a remote machine's Claude/Codex transcripts into `uploadTranscript` (device key). Durable + self-healing; see its README. |
| `db` | `postgres/` (every migration), `habits/` (the `habits` database, applied by the server installers) and `tables.ts` (what Pikku cannot derive from it). |
| `scripts`, `tests`, `ci` | Runners and operator scripts (`scripts/components`: the parts of a server install beside the server); the test preload and the import rule; the required-tests list. |
| `deploy`, `docker` | The dev box (systemd, nginx, its runbook); the release image. |
| `vendor/hindsight` | The vector store the semantic index calls, built by `deploy/hindsight/install.sh`; a server install does it (`scripts/components/hindsight.ts`). |
| `integrations` | Plugins that run inside other hosts (OpenClaw). |

The hook, the uploader and the web app import **only** `@learner/contract`; the web app may also import
`@tauri-apps/*`, in `apps/web/src/lib/native.ts` only (enforced by
`tests/separation.test.ts`). A new RPC a client needs goes into
`packages/contract/src/rpc.ts`; `contract-coverage.test.ts` checks it exists on
the server.

## Commands

```bash
bun run typecheck                      # tsc --noEmit over the whole workspace
bun run test                           # bun test with /etc/learner/db.env (integration tests hit learner_test)
bun --env-file=/etc/learner/db.env scripts/migrate.ts [--test|--sim]   # `pikku db migrate` on db/postgres (ledger sql_migrations)
bun run build:web
bun run contract:json                  # regenerate packages/contract/contract.json

# run: Pikku is the entry point; LEARNER_RUNTIME_ROLE (api | learning-worker) picks the process's work (src/lifecycle.ts)
bun run dev                            # API on ${LEARNER_PORT:-3010}: `pikku dev` (codegen, watch, hot reload)
bun run dev:worker                     # worker: `pikku dev --serveOnly --no-watch` (reads the API's .pikku, hot-reloads changed files)
bun run start                          # API: `pikku serve --port ${LEARNER_PORT:-3010}` (codegen inspection at boot, no watch)
bun run worker                         # worker: `pikku serve --port 0`
bun run build:release                  # the standalone build: .deploy/standalone (bundle, compiled binary, migrations); docker/learner.Dockerfile
bun run pikku <command> ...            # any Pikku CLI command, through scripts/pikku.ts (output dir and go inspector pinned); never bunx
LEARNER_PORT=3019 bun run gate         # api + upload + uploader + queue + hook + kill -9/resume; the dev API holds :3010, and the gate pauses learner-worker while it runs
DATABASE_URL=postgres://…/<throwaway>_test bun run scenarios   # Pikku scenarios against a server it boots (pikku dev, :3019), then the SIGKILL/SIGTERM crash proof; docs/checks.md "Scenarios"
bun run e2e:desktop                    # the app (apps/web/src-tauri) paired, headless, against a real API + worker on a throwaway docker Postgres, both configurations; checks 1-10 PASS/FAIL
bun run e2e:wizard                     # only check 10: the app's first-run setup wizard, with a stand-in for learner-setup

# install (README "Installing it"): install.sh gets Bun, scripts/setup.ts asks and drives scripts/release.ts,
# scripts/server-install.ts (compiled into the release as `install server`), and the hook's and uploader's install.ts
# compiled (`bun run build:setup --outfile=learner-setup`) it needs no checkout; the app's wizard drives it with --json
./install.sh [--dry-run|--check] [--help]

# pairing with learner-desktop (docs/specs/server-desktop-pairing.md)
bun scripts/install.ts --out DIR [--api-url URL] [--apply]   # render (and install) a new server's endpoint config
# a desktop pairs by device authorization: it shows a code, an admin approves it at <web>/device (code TTL: LEARNER_PAIRING_CODE_TTL_SECONDS, default 600)
bun --env-file=/etc/learner/db.env --env-file=/etc/learner/learner.env packages/functions/scripts/mint-api-key.ts --ci-mint [--revoke]   # PRINTS a key that can only approve (createTestDevice)/seed/revoke CI test devices

# framework codegen for typecheck and tests (the functions package's `prepare`, so `bun install` runs it; red on any CLI diagnostic)
cd packages/functions && bun run generate
```

Every Pikku command runs through `scripts/pikku.ts` (`bun run pikku`, the package scripts, the units, the
runners): from the repository root, with `-o packages/functions/.pikku`, the one generated tree
the scaffold imports, and `PIKKU_INSPECTOR=go` (the default inspector cannot load learner's Zod schemas under Bun).
Codegen fails if anything else lands in `.pikku`. `--host` picks the interface `pikku dev`/`serve` bind
(127.0.0.1 without it); the standalone build reads `HOST`.
Set `NODE_ENV=production` wherever a server faces anyone but you: outside it, a 500 carries the error's message.

## Checks: hooks, CI, merge rule

Three tiers, each kept as small as it can be; `docs/checks.md` has the why.
Turn the hooks on once per clone: `bun run hooks:install`.

| Tier | Runs | Budget |
|---|---|---|
| pre-commit (`.githooks/pre-commit`) | only the tests co-located with staged files | seconds |
| pre-push (`.githooks/pre-push`) | codegen, `pikku update`, then `typecheck` + the required tests, in parallel | < 1 min |
| CI (`.github/workflows/ci.yml`) | the same two, clean checkout, throwaway Postgres | required to merge |

No test runs by default: pre-push and CI run only the files the reviewer or
the owner lists in `ci/required-tests.txt` (empty by default). Full
suite by hand: `bun run test -- --all` ("Which tests run" in `docs/checks.md`).

`main` takes changes only through a PR with a green CI, after an independent
agent's review; no human approval is needed. Repo admins can bypass the PR rule,
so direct pushes from the dev box still work. `bun run gate` (it needs `/etc/learner/*.env` and a running stack) and
`bun run scenarios` (it boots its own on a throwaway Postgres) are in none of
them: run them by hand before a release.

Agents push straight to `main` as the owner without asking: the pre-push hook
is the gate. Never `--no-verify`; a red hook means fix and push again. See
"Agents pushing as the owner" in `docs/checks.md`.

## Dev box: everything hot-reloads

On dev.biztoolz.app nothing is rebuilt or restarted by hand. `learner-web`
runs the Vite dev server (:5180, base `/learner/`) behind nginx, so UI edits
hot-update in the open browser. `learner-api` runs `pikku dev --port
${LEARNER_PORT}`: codegen at start and on every source change, then the changed
functions and wirings reload in the running process. Config, services and the
lifecycle load once: an edit to `src/config.ts`, `src/services.ts`,
`src/lifecycle.ts` (or a service class they build) takes effect only after
`systemctl restart learner-api learner-worker`. `learner-worker` runs `pikku dev
--serveOnly --no-watch --port 0`: it never runs codegen (the API's writes
`.pikku`), and hot-reloads changed function files; a new function or wiring
reaches it at its next restart (`systemctl restart learner-worker`, or the next
deploy). Neither applies migrations: `bun run deploy` does. A server that dies
exits the unit non-zero so systemd restarts it. The watcher reloads code, not
the environment: a new key in `/etc/learner/*.env` needs a restart. The units'
source copies are `deploy/systemd/*.service`.

**Moving `/root/learner` to a new `main`: `bun run deploy`, never a bare
`git pull`.** It first drains: stops the API, pauses the schedules and
waits (`LEARNER_DEPLOY_DRAIN_SECONDS`, default 300; 0 skips it) until no
workflow run is in flight and no queue job is due; on a timeout it lists the
runs, brings both units back on the old code and exits 1. The API is down
for the whole drain (hooks retry about 45 s), so deploy at a quiet moment. A
listed run that never moves (an orphan) blocks every deploy: settle it, or
deploy with `=0`. Then it stops both units, pulls fast-forward, clears the
git-ignored `packages/functions/.pikku`, runs `bun install
--frozen-lockfile`, codegen (explicitly: an install with nothing to change
skips `prepare`) and `bun run migrate`, starts the API, waits for
its health, starts the worker and waits for a fresh worker heartbeat;
non-zero means look at `/var/log/learner/{deploy,api,worker}.log`. From an
interactive session run the command in the header of
`scripts/deploy.ts` (a `systemd-run` transient unit with `HOME=/root`
and an `ExecStopPost` that brings the units back if the deploy is killed), so
an ssh hang-up cannot kill a pull mid-checkout. `build:web:proxied` /
`dist-proxied` are not used on dev.

## Release

`bun run build:release` is Pikku's standalone build (`pikku deploy apply --provider standalone`): one compiled
binary with the migrations beside it. `docker/learner.Dockerfile` (target `release`) ships only that and the built
web app, which the API serves (`LEARNER_WEB_DIST`): no source, no Pikku CLI or codegen. The same binary runs every role: `LEARNER_RUNTIME_ROLE=api|learning-worker`, `PORT`,
`HOST`, and `<binary> db migrate` before a new version serves (`docker/compose.yml`, `learner-migrate`).

`.github/workflows/release.yml` publishes the downloads as the GitHub Release `v<version>`: the server per platform (built there:
the ahead-of-time compile cannot cross-compile), `learner-setup`, the app, `SHA256SUMS`. One version for all of them, the root
`package.json`'s: raise it, then push the tag. A manual run without `publish` only builds and checks (artifact `release`).
`scripts/fetch-release.ts` downloads and verifies the server for a `learner-setup` that has no checkout.

## Migrations

`db/postgres` holds every migration; `bun run migrate` (`scripts/migrate.ts [--test|--sim]`,
`pikku db migrate`) applies them and records them in `sql_migrations`.

## Rules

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
  only `@learner/contract`, plus `@tauri-apps/*` in `apps/web/src/lib/native.ts` (`tests/separation.test.ts`).
- The release ships the application plus the Pikku runtime basics, vendored
  in. It does NOT ship the test suite or development tools (the Pikku
  CLI/codegen, the Console, scenario and test tooling); Pikku's tests and
  checks are a development and CI gate. So: (1) generated wiring is produced
  at build time and shipped inside the standalone binary, because the code
  generator is not in the release (`pikku dev`/`serve` run codegen at boot:
  development only); (2) runtime code never imports a dev-only `@pikku/*` package. The Console
  and the workflow graph are development-box diagnosis tools; health signals
  must work without them, in the app's own health surface.

## Restart-proof: a hard requirement (owner, 2026-11-11)

A restart of `learner-api` or `learner-worker` at ANY instant (SIGTERM,
SIGKILL, a hot reload, a deploy, a reboot) must never lose work,
duplicate an effect, or leave anything waiting for a person. "Do not restart
the service" is never the fix; durability is. Full rule, the reviewer
checklist and the test pattern: `docs/operations/restart-safety.md`.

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
  checklist in `docs/operations/restart-safety.md` and reports CLEAN only if
  every row passes; "not applicable" needs the reason written down. Anyone
  briefing a reviewer includes that checklist in the brief.

## Least code, built from shared Pikku parts (owner, 2026-11-11)

The smallest total amount of code and tests that meets the requirement, with
the fewest functions, and workflows that build on and reuse each other the
Pikku way. Detail and the reviewer's reduction pass:
`docs/operations/restart-safety.md` ("Reduction pass").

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

## Review method: pikku-review (Maestro)

Every review of a Learner change, by any provider, follows the **pikku-review**
skill (`node_modules/@pikku/skills/skills/pikku-review/SKILL.md`): inventory,
a verdict per function, `run` or `read` per finding, a disproof subagent per
bug, and a `REVIEW.md` that opens with merge or do not merge. The restart-safety
checklist, the reduction pass and the graph-node list below are part of that
review, not a substitute for it. The reviewer is a fresh instance, on any
provider or model: a new run per round, never the author's session or thread,
never resumed or forked from it, given the code and the packet but not the
author's conclusions. Packet format, brief template, triage and stall rules: Maestro, the
orchestration layer, in `/root/biztools-dev/docs/agents/maestro.md`. The packet
lives at `docs/agents/packets/<ALL-N>.md` and must pass, from this repo:
`bun /root/biztools-dev/packages/functions/src/wirings/cli/gates-cli.ts packet check docs/agents/packets/<ALL-N>.md`
(the CLI lives in Biztools; the check reads this repo's branch). The invariant
ledger and `mutants` are Biztools-only for now. The packet names its builders in
`Author run:`; before a merge the coordinator runs the same command with
`--review <REVIEW.md>`, which refuses unless the GO names the branch tip and
the one `Reviewer run` is no author run, wrapped or truncated, nor forked or
resumed from one (codex lane journals, Claude subagent records). A GO names
one SHA; any new SHA
needs a new sign-off, even when every tree is unchanged.

## Reviewing with the Pikku graph

The Pikku CLI reads the project's wiring graph: workflows and their steps, which
function calls which, and what wires each function (HTTP, queue, schedule,
workflow step). Run it through `bun run pikku` (`scripts/pikku.ts`, which
pins the output tree and the go inspector); each command takes a few seconds.
Never `bunx pikku`.

```bash
P="bun run pikku"
$P meta workflows list              # every workflow id
$P meta workflows get <workflowId>  # its steps: rpc, child workflow, branch, fanout (sequential|parallel), retries
$P graph <functionId>               # callers (workflow steps, queues, schedules, routes) and callees (steps, child workflows)
$P graph <functionId> --json        # the same, plus callees.invokes / startsWorkflows
$P meta wires list                  # wire counts by type
$P meta wires queue                 # every queue wire -> function (also: http, scheduler)
$P meta grep "<terms>"              # find a function, workflow, wire or table by name
$P info functions                   # every registered function
```

- **Workflows and steps:** `meta workflows list`, then `meta workflows get` per workflow.
- **Callers and callees of a function:** `graph <functionId>`.
- **A function's wirings:** the callers of `graph <functionId>` (queue, scheduler, http, workflowStep), or
  `meta wires queue|http|scheduler`.
- **Orchestration outside a workflow:** the graph cannot show it. `graph --json` reports `startsWorkflows: []`
  even for a function that starts one; scripts are not in the graph at all. Find it with:
  `rg -n "startWorkflow|resumeWorkflow|setInterval|for \(;;\)|while \(true\)|Bun\.sleep" packages scripts -g '!*.test.ts' -g '!**/generated/**' -g '!**/.pikku/**'`.
  A hit outside a `*.workflow.ts` step body, a queue job that only starts a workflow, or the worker boot is
  orchestration outside Pikku: report it.

**Every review reports the graph nodes its diff touches.** List the changed functions and workflows:
`git diff --name-only <base>... | xargs rg -o --no-filename "export const (\w+)\s*=\s*pikku(Sessionless|Void|Workflow)?Func" -r '$1'`,
run `graph` on each (and `meta workflows get` on each workflow), and put in the review: every touched node, its
callers and callees, and any new or removed wire, step or child workflow. A review without that list is not CLEAN.

## GrowthBook

Agents may read and write GrowthBook. The API address, the admin key file and the
backup rule are in `docs/operations/growthbook.md`. Never treat a GrowthBook change
as blocked on an admin.
