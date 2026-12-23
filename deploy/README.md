# Deploying Learner on the dev box (dev.biztoolz.app)

Runs under systemd from this checkout. Pikku is the runtime
(`LEARNER_RUNTIME=pikku`, the only one).

| Unit | What | Log |
|---|---|---|
| `learner-api.service` | RPC, REST, Better Auth, the built web app; 127.0.0.1:3010 | `/var/log/learner/api.log` |
| `learner-worker.service` | queues, workflows, schedules (off unless `LEARNER_SCHEDULES_ENABLED=true`) | `/var/log/learner/worker.log` |

Both read `/etc/learner/{db,learner,langfuse,typesafe}.env` (mode 600; never
print them). `/etc/learner/agent-key.env` is the CLIENT key, read by the hook
and the smokes, not by the services. Both units share `/run/learner`: the
runtime role files and the admission pause file
`/run/learner/learning-admission-paused` (present = no new learning work is
admitted).

## Install

```bash
cd /root/learner
bun run build:web:proxied                       # apps/web/dist-proxied, assets under /learner/
install -m 644 deploy/systemd/learner-api.service deploy/systemd/learner-worker.service /etc/systemd/system/
systemctl daemon-reload

# nginx: back up, add the snippet, include it before the server block's `location /`
F=/etc/nginx/sites-available/dev-biztoolz
cp -p $F $F.bak-learner-$(date +%Y%m%d%H%M%S)
install -m 644 deploy/nginx/learner.conf /etc/nginx/snippets/learner.conf
sed -i 's|^    location / {$|    # Learner app (/learner/, /learner-api/) -> 127.0.0.1:3010\n    include /etc/nginx/snippets/learner.conf;\n\n    location / {|' $F
nginx -t && systemctl reload nginx

# no copied run may be left non-terminal: the pikku runtime does not resume
# runs it did not start (graph_hash is null on every copied run)
cd /var/tmp && runuser -u postgres -- psql -d learner -c "update workflow_runs set status='cancelled', updated_at=now() where status not in ('completed','failed','cancelled') and graph_hash is null"

systemctl enable --now learner-api learner-worker
```

`sed` must report exactly one `location / {` at four-space indent in that
file (`rg -c '^    location / \{$' $F` prints 1), or the include lands twice.

## Cutover from the pre-ALL-41 checkout (one time)

The live box runs the old single-app layout: `/root/learner` on branch `chore/pikku-0.12.225`, units running
`scripts/runtime.ts`, the old migration runner (`packages/server/src/db/migrations`, ledger
`learner_migrations`), workflow state in `learner_workflow_*`, and `LEARNER_AUTH_SECRET`. The new `main` has the
same shape on disk (`packages/`, `apps/web`, `clients/` at the root), with the backend in `packages/functions`
and the migrations in `db/postgres`. A plain `bun run deploy` there runs the OLD `deploy.ts`, which pulls the wrong
branch and then starts units whose `ExecStart` no longer exists: both stay down. So this one move is by hand, in this
order, at a quiet moment (the API is down from step 1 to step 5; hooks retry about 45 s, then skip). Every step
prints no secret.

```bash
cd /root/learner
git status --short        # prints nothing: commit or move aside anything it lists first
OLD=$(git rev-parse HEAD) # the way back; note it down

# 1. Drain with the OLD checkout's own bounded drain (packages/runtime-pikku/src/drain.ts, what its `bun run deploy`
#    runs): with the API stopped, it pauses the schedules and waits up to 300 s until no run is in flight (every
#    terminal status counts, compensated and compensation_failed included) and no queue job is due or active.
systemctl stop learner-api
bun --env-file=/etc/learner/db.env -e "
  const { drain } = await import('/root/learner/packages/runtime-pikku/src/drain.ts')
  const r = await drain({ connectionString: process.env.LEARNER_DATABASE_URL ?? process.env.DATABASE_URL,
    bossSchema: process.env.LEARNER_PIKKU_PGBOSS_SCHEMA ?? 'learner_pikku_boss', timeoutMs: 300_000, log: console.error })
  for (const x of r.left.runs) console.error('still in flight: run', x.runId, x.workflow, x.status)
  for (const j of r.left.jobs) console.error('still due: queue', j.queue, j.count)
  console.error(r.drained ? 'drained; schedules paused: ' + r.paused.length : 'NOT drained')
  process.exit(r.drained ? 0 : 1)"
#    Exit 0 ("drained"): stop the worker (its SIGTERM hands any step still running over; 0048 moves runs verbatim
#    and recovery resumes them) and the web app, and go on:
systemctl stop learner-worker learner-web
#    Exit 1 ("NOT drained", the busy runs and queues listed): STOP the cutover and put everything back as it was
#    (the worker's restart schedules every task again), then retry at a quieter moment:
#      systemctl restart learner-worker && systemctl start learner-api

# 2. The new tree, on `main`. Nothing runs from it yet. The box's local `main` and `chore/pikku-0.12.225` hold commits
#    that origin/main does not, so `main` is made afresh and the old one kept under another name.
git fetch origin
git branch -m main main-pre-all398
git switch -c main --track origin/main
rm -rf packages/runtime-pikku .pikku   # what is left of the old packages: git-ignored codegen output only

# 3. Environment. The auth secret keeps its value under Better Auth's name, so sessions and API keys stay valid.
cp -p /etc/learner/learner.env /etc/learner/learner.env.bak-all41
sed -i 's/^LEARNER_AUTH_SECRET=/BETTER_AUTH_SECRET=/' /etc/learner/learner.env
#    Google sign-in only (not configured on this box today): LEARNER_GOOGLE_CLIENT_ID/SECRET become one line
#    GOOGLE_OAUTH={"clientId":"...","clientSecret":"..."}.

# 4. The new units: `pikku dev` in place of `scripts/runtime.ts`. WorkingDirectory stays /root/learner (apps/web for the UI).
#    They set NODE_ENV=production (the virtual-user gate stays shut) and LEARNER_ENV=dev: without it the runtime
#    reads NODE_ENV as prod and turns the Learning MVP off, and the hook RPCs answer 500.
install -m 644 deploy/systemd/learner-api.service deploy/systemd/learner-worker.service \
  deploy/systemd/learner-web.service /etc/systemd/system/ && systemctl daemon-reload

# 5. The rest is the NEW deploy, without its drain (step 1 did it): install, `bun run migrate` (adopts the old
#    runner's ledger into sql_migrations, then applies 0047 and 0048, which move learner_workflow_* onto Pikku's
#    tables, 0049, which re-applies the final 0040/0044 triggers over any earlier version, 0050, an index, and 0051,
#    virtual users), start the API, wait for health, start the worker, wait for its heartbeat. Non-zero: see
#    /var/log/learner/{deploy,api,worker}.log.
systemd-run --wait --collect --unit learner-deploy --working-directory=/root/learner --setenv=HOME=/root \
  --setenv=LEARNER_DEPLOY_DRAIN_SECONDS=0 bun run deploy
systemctl start learner-web

# 6. learner_sim (the sim experiment's database) adopts and migrates the same way.
bun --env-file=/etc/learner/db.env scripts/migrate.ts --sim
```

The hooks need no change: `clients/hook/src/index.ts` is at the same path as before.

If step 5 fails before its migrate, the units are on the new tree with the old database: fix and run step 5
again (the adoption and 0047 to 0051 are idempotent). To go back instead: `git switch chore/pikku-0.12.225` (at
`$OLD`), restore `/etc/learner/learner.env.bak-all41` and the old units (`git show $OLD:deploy/systemd/learner-api.service`,
and the worker and web units the same way), `bun install --frozen-lockfile`, start the units; this works only
while step 5 has not migrated (0048 drops the old tables). After the cutover, `bun run deploy` is the only way again.

## URLs

| URL | Who | Auth |
|---|---|---|
| `https://dev.biztoolz.app/learner/` | humans | the `/console` gate (`auth_request /auth/verify/pikku`); the Learner itself then needs its own credential, see below |
| `https://dev.biztoolz.app/learner-api/rpc/<name>` | machines | `x-api-key` (a Learner key), no gate |
| `https://dev.biztoolz.app/learner-api/api/health` | anyone | none |

`/learner/` shadows the biztools frontend's own `/learner/*` pages on this
host, deliberately: after the cutover those read a database the Learning
worker no longer writes.

The gate's credential never reaches the Learner (nginx replaces `x-api-key`
on the gated paths with the client's `x-learner-key`). So a browser that
passes the gate is still SIGNED OUT of the Learner until one of:

1. Google sign-in for the Learner (`GOOGLE_OAUTH` JSON `{"clientId","clientSecret"}`,
   `LEARNER_BASE_URL=https://dev.biztoolz.app/learner`, and the redirect URI
   `https://dev.biztoolz.app/learner/api/auth/callback/google` on the OAuth
   client), or
2. nginx injecting a dedicated Learner key on the gated paths, from a
   root-only include — the gate then IS the Learner's authentication, and
   everyone the gate admits (today the operator alone) acts as that key's
   owner.

## Smoke

```bash
curl -s https://dev.biztoolz.app/learner-api/api/health
curl -s -X POST https://dev.biztoolz.app/learner-api/rpc/getLearningFeedbackCatalog \
  -H 'content-type: application/json' \
  -H @<(sed -n 's/^LEARNER_API_KEY=/x-api-key: /p' /etc/learner/agent-key.env) -d '{"data":{}}'
```

## Moving the live work over (phase 2)

There is no delta copy: `copy-learning-data.ts --reset` TRUNCATES every
Learning table in `learner` and copies the source again in one snapshot
(~40 minutes for 52M rows). Rows written only in `learner` since the last
copy are lost.

```bash
systemctl stop pikku-learning-worker && systemctl disable pikku-learning-worker
systemctl stop learner-worker learner-api
bun build /root/learner/scripts/copy-learning-data.ts --target=bun --outfile=/var/tmp/learner-copy/copy.js
chown postgres /var/tmp/learner-copy/copy.js
cd /var/tmp/learner-copy && runuser -u postgres -- env COPY_SOURCE_DB=biztools_pikku bun copy.js --reset > copy.log 2>&1
cd /root/learner && bun --env-file=/etc/learner/db.env scripts/verify-copy.ts   # exits 1 on any mismatch
cd /var/tmp && runuser -u postgres -- psql -d learner -c "update workflow_runs set status='cancelled', updated_at=now() where status not in ('completed','failed','cancelled') and graph_hash is null"
systemctl start learner-api learner-worker
```

The biztools worker ran the Learning schedules; the Learner runs none until
`LEARNER_SCHEDULES_ENABLED=true` is in `/etc/learner/learner.env`, and admits
no new work while `/run/learner/learning-admission-paused` exists.

Then the hooks (the new hook's defaults are already `http://127.0.0.1:3010`
and `/etc/learner/agent-key.env`, so `~/.claude/learning-hook.json` needs no
`serverUrl`/`keyFile` on this box):

```bash
# per-session "learner off" markers move to the new trace directory
install -d -m 700 /root/.claude/learner-hook-traces
cp -p /root/.claude/learning-hook-traces/*.off /root/.claude/learner-hook-traces/
# every hook command: /root/biztools-dev/scripts/learning-claude-hook.ts -> /root/learner/clients/hook/src/index.ts
for f in /root/.claude/settings.local.json /root/.codex/hooks.json; do
  cp -p $f $f.bak-learner-$(date +%Y%m%d%H%M%S)
  sed -i 's|/root/biztools-dev/scripts/learning-claude-hook\.ts|/root/learner/clients/hook/src/index.ts|g' $f
done
```

### Antigravity CLI native Learning hooks

On newdev, run this once as the user who starts interactive AGY, after
deploying the merged Learner revision:

```bash
cd /root/learner
/usr/bin/bun clients/hook/src/install.ts --provider agy
/usr/bin/bun clients/hook/src/install.ts --provider agy --check
```

The installer manages one entry in `~/.gemini/config/hooks.json`. Open a fresh
terminal AGY session and use `/hooks` to see the loaded hooks. The model's
optional feedback submission uses the CLI's current command permission
policy. The archive path records eligible turns even if live feedback is
disabled or that command is declined.

For live verification, have a person type an ordinary prompt in a local
interactive session. Match the native conversation and turn IDs to the
completed hook receipt, the archived user and final assistant steps, and the
published mastery evidence for a concept that actually used the turn. Use
an isolated home and Learner database for scripted or PTY-driven probes.
`$learner-off` and `$learner-on` apply to the current session. Headless,
remote and child-agent invocations remain available to the raw archive and
outside AGY's interactive grading path.
