# Packet ALL-41: Learner on the Pikku starter-template layout

Ticket: ALL-41
Branch: refactor/all-41-starter-layout
Base: 8490e765f3df81f9ecb2ecb600599449fce1a595
Head: 598a09d703e73d3e0161b230b089beecfce2334e
Author provider: claude
Author run: 3c5ada68-ede2-4fcd-b9c1-a3d24499c8eb (this round's builder), 5cf96423-d865-47a8-8003-3e4b593a1621 (stage driver), a3e0683fdb69a74a9 (stage driver subagent)

## Objective

Learner's backend runs the template way: one package `learner/packages/functions` in the starter-template's shape,
served by `pikku dev` on the dev box and by the Pikku standalone build in the release. The runtime provides the
database, the workflow, run and lease services; Learner keeps only its domain services. Every function and
workflow is a Pikku construct, workflow state lives in Pikku's own tables, and the bespoke runtime
(`runtime-pikku`, gen-wiring, gen-registry, `scripts/runtime.ts`, the custom bins, the own migration runner) is gone.
Every decision that left the Pikku path is logged in `CLEANUP.md`; every Pikku bug is a bun patch with an upstream
draft in `learner/docs/upstream/`.

Base is the ALL-39 tip this ticket was cut from (`8490e76`); ALL-35 and ALL-39 are below it on the branch and are
not part of this review.

## Plan

1. Layout move into `learner/packages/functions` (`f320e14`).
2. Three Pikku workflow bugs as bun patches with fail-without/pass-with tests (`06f5067`).
3. Migrations applied by `pikku db migrate`; own runner deleted (`64d0651`).
4. Every `define*` converted to Pikku constructs; learner's registry retired (`e98ee1e`).
5. Pikku's workflow, run and queue services used directly; parent run via a core patch (`8bcc867`).
6. Workflow state moved into Pikku's tables with an idempotent data migration (`1a88655`).
7. `pikku dev` / `pikku serve` / standalone release; boot in a Pikku server lifecycle (`354b352`).
8. Two internal review rounds fixed (`65e9bb4` to `a1844e1`), CLEANUP items closed (`2f73c47` to `05025ba`).
9. Driver-safe jsonb writes (`6b46c9d`); the runtime's injected workflow services used, pg-boss moved into a Pikku
   platform-services module (`df0cf05`).

## Asks

- [measured] The runtime's injected workflow and run services are used; Learner builds none of its own and refuses to boot without the Postgres ones. Evidence: learner/packages/functions/src/services.ts:115
- [measured] pg-boss (queue, scheduler, cancellation, queue-worker start and drain) is a Pikku platform-services module passed with `--platform-services`, not built in `services.ts`. Evidence: learner/packages/functions/src/platform-services.ts:23
- [measured] Only the worker registers queue workers and starts schedules, and only after the lifecycle's beforeStart fence; the standalone entry's early `schedulerService.start()` is a no-op until then. Evidence: learner/packages/functions/src/platform-services.ts:37
- [measured] Schedules stay off unless `LEARNER_SCHEDULES_ENABLED=true`. Evidence: learner/packages/functions/src/platform-services.ts:50
- [measured] The worker fence and the failed-step retry repair run in beforeStart, before the platform module's afterStart starts queues; the fence is released in afterStop. Evidence: learner/packages/functions/src/lifecycle.ts:26
- [measured] Every launch path passes the platform module: dev, start, worker, the release build, both systemd units and the gate. Evidence: package.json:16, learner/deploy/systemd/learner-api.service:38, learner/deploy/systemd/learner-worker.service:43, learner/scripts/gate.ts:68
- [measured] The release image boots with the module: the worker logs 61 queue workers registered and schedules disabled; the local release smoke passed 7 of 7. Evidence: `docker build -f docker/learner.Dockerfile --target release .` then `LEARNER_TAG=all41 docker compose -f docker/compose.yml up -d --pull never --wait`
- [measured] Restart-proof: the crash tests that SIGKILL and SIGTERM a real worker mid-step still pass. Evidence: `bun run test -- learner/packages/functions/test/restart-recovery.test.ts learner/packages/functions/test/simulated-learner.test.ts` 20 pass, 0 fail
- [measured] Failure-handler and probe-delivery crash tests pass under `pikku serve` with the module. Evidence: `bun run test -- learner/packages/functions/test/failure-handlers.test.ts learner/packages/functions/test/probe-delivery-restart.test.ts` 10 pass, 0 fail
- [inferred] Removing `allowShadowedServices` from pikku.config.json is safe because nothing in `services.ts` shadows a runtime-injected service any more. Evidence: learner/packages/functions/src/services.ts:118

## Triage

- R4-F1 fixed: `598a09d` the sim worker runbook passes `--platform-services`, learner/docs/specs/simulated-learner-experiment.md:1118; round 2 reviewer GO `de86e48` with this as a follow-up
- R3-F1 fixed: `43d06b8` `dev:worker` and the pairing server now pass `--platform-services` (package.json:17, learner/scripts/pairing-server.ts:415); round 1 reviewer GO `9667415` with this as a follow-up
- R3-F2 ok: the round 1 note that `Head:` named `df0cf05` was correct; only the packet changed after it. Evidence: `git diff --stat df0cf05 9667415`
- R1-H1 fixed: `2dc6a66` valid systemd units and deploy from the repository root
- R1-H2 fixed: `2dc6a66` deploy's migrate step and the cutover runbook
- R1-H4 fixed: `acfab53` the release binary is its own durable model-call wrapper
- R1-M3 fixed: `64983f3` failure-handler crash tests; recovery resumes a compensating run
- R1-nits fixed: `eb10c5f`
- R2 fixed: `fdec2fa` re-applied triggers, child adoption index, safer cutover drain
- R2-N2 fixed: `0037f81` only request input answers 422
- R2 crash outcomes fixed: `a1844e1` recovery tells a compensating parent of its settled child
- Owner-F1 deferred: the in-process test helper `learner/packages/functions/scripts/serve-injection.ts` rebuilds the runtime inside tests; the owner wants API-only pikkuScenario tests instead (follow-up ticket: rewrite about 19 runtime tests as scenarios, delete `serve-injection.ts` and `test/runtime-harness.ts`, an outer kill/restart script for crash tests, read RPCs for assertions that today read tables)
- Host-F2 deferred: `semantic-index-membership.test.ts` needs `LEARNER_HINDSIGHT_CACHE=/var/lib/biztools-hindsight/cache` on this host, because `/var/lib/learner-hindsight` no longer exists; the default path in `hindsight-database.ts` is unchanged by this branch

## Evidence

- Typecheck: `bun run typecheck` ok at `df0cf05` (pre-push hook).
- Full suite (pre-push, first try): `git push` 215 files, 1639 pass, 68 skip, 1 fail; the one failure is
  `semantic-index-membership.test.ts`, the tokenizer at `/var/lib/learner-hindsight/cache/...` is missing on the host
  (Host-F2). Rerun as `LEARNER_HINDSIGHT_CACHE=/var/lib/biztools-hindsight/cache git push`: typecheck ok, 215 files,
  1641 pass, 67 skip, 0 fail. GitHub then refused the push: the token has no `workflow` scope and the branch
  changes `.github/workflows/ci.yml`. The branch is not on GitHub.
- Pre-commit on `df0cf05`: 5 co-located files, 31 pass, 0 fail.
- Runtime-booting tests after the `./` platform-services path fix: all 19 runtime files green.
- Release smoke: 7/7 PASS (health, RPC, workflow run, SIGTERM exit 0, queue workers registered, schedules off).
- Checklist 3 (no silent fallback): `platform-services.ts` drain swallows `stop()` errors on shutdown only;
  queue registration failures are collected and thrown.
- Checklist 5 (Pikku-native): `platform-services.ts` is a `pikkuPlatformServices` + `pikkuServerLifecycle` module;
  `lifecycle.ts` is a `pikkuServerLifecycle`; `services.ts` is `createSingletonServices`.
- Round 2: after `43d06b8`, `rg -n "pikku\.js\W+(dev|serve)|'serve'" --glob '!node_modules' --glob '!*.md' . | rg -v platform-services` prints nothing; `bun run typecheck` ok.
- Round 3: the only runnable launch line in Markdown without the flag was the sim runbook; the CLAUDE.md and CLEANUP.md hits describe `bun run` scripts that carry it. Evidence: `rg -n "pikku\.js\W+(dev|serve)\b|pikku (dev|serve) " --glob '*.md' .`
- Items 6 and `mutants` are Biztools-only for now.
