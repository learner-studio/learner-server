# TODO

Durable follow-ups for Learner. Check an item off in the same commit that finishes it.

## Operator decisions

- [ ] `integrations/openclaw-learning-archive` (moved from biztools `ops/openclaw/learning-archive`, 2026-10-22) has one
      red test, failing identically before the move: `history.test.ts` "pages read-only rows, preserves exact
      parent/native identity..." gives the captured and the refused user observation the same `observationId`. The
      plugin runs inside OpenClaw, which is not on this box; fix before deploying it. Outside the default test run.

- [x] Create `/etc/learner/typesafe.env` and `/etc/learner/langfuse.env` (operator, 2026-10-22).
- [ ] Single-concept assessment path refuses >400k concepts; make it reuse the incremental slice packing (same
      behaviour as biztools today). Manual path only (`startLearningConceptAssessment` ->
      `learningConceptAssessmentWorkflow`, one call by design). The reactive cold path already packs them:
      a prepare-only probe (deleted 2026-11-14; source at a48f7f9) on 2026-10-22 prepared clarification-threshold as 4 parts of
      225-329 kB, workflow-orchestration (433k on the manual path) as 4 and workflow-durable-steps--checkpoint
      (717k) as 5, every part under 400,000 bytes.
- [ ] Google OAuth client for human sign-in (`GOOGLE_OAUTH`, JSON `{"clientId","clientSecret"}`).
- [x] Cutover: the units in `deploy/systemd` run Learner from this checkout behind nginx (`deploy/README.md`).

## Engineering

- [ ] [2026-12-03] ALL-34 dependency upgrade: what is pinned below latest, and why (audit before 1 critical / 15 high / 19 moderate, after 0; logs in `/var/lib/incident-2026-12-03/upgrade/`). The web app moved vite 7.1.12 -> 8.4.1 (7.1.12 had the dev-server WebSocket arbitrary-file-read and `server.fs.deny` bypass advisories), @vitejs/plugin-react 6, react 19.3.1, react-router-dom 7.18.7, @xyflow/react 13 (`colorMode` -> `forceColorMode`), tailwind 4.3.5, zod 4.6.7, better-auth 1.7.29, ai 7.0.188. Held back, matching biztools:
  - typescript 5.9.3: TS 6 rejects `pikkuFunc` handlers that destructure optional fields under core 0.12.162 (seen in biztools: 69 sites); TS 7 also drops the compiler API.
  - playwright 1.64.1 (was 1.62.1; latest 1.65.2), to match biztools, where 1.65 breaks the Camoufox tier.
  - sigma 3.0.3 (latest 4.0.6): v4 replaces the renderer options with a `styles`/`primitives` DSL (`defaultNodeColor`, `labelColor`, `zIndex` gone, settings nested, `animatedZoom` -> `zoomIn`). `SigmaGraphPane.tsx` needs a rewrite checked in a browser; no advisory against 3.0.3.
  - Bun is 1.5.0 since ALL-410 (Pikku CLI 0.12.232 and later refuse anything older).
- [x] The one-time data copy is over and its scripts are deleted (ALL-407; source at 4819cb5). They truncated Learner tables:
      never run them from history against the live database.
- [x] Three ported tests assumed `TMPDIR` is not `/var/tmp`; all were filesystem assumptions (inode reuse, readdir
      order, `os.tmpdir()` standing in for the /tmp tmpfs), now fixed. `bun run test` no longer pins `TMPDIR`.
