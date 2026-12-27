# Deploying Learner on the dev box (dev.biztoolz.app)

This is the dev box, which runs from its checkout. To install Learner anywhere
else, use `./install.sh` ([README](../README.md), "Installing it"): it runs the
standalone build from `/opt/learner`, and refuses to touch the units below.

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
install -d -m 755 /var/log/learner              # the units append their logs there, and systemd opens those first
install -m 644 deploy/systemd/learner-api.service deploy/systemd/learner-worker.service /etc/systemd/system/
systemctl daemon-reload

# nginx: back up, add the snippet, include it before the server block's `location /`
F=/etc/nginx/sites-available/dev-biztoolz
cp -p $F $F.bak-learner-$(date +%Y%m%d%H%M%S)
install -m 644 deploy/nginx/learner.conf deploy/nginx/learner-api.conf /etc/nginx/snippets/
install -m 644 deploy/nginx/learner-upstream.conf /etc/nginx/conf.d/learner-upstream.conf
# the gate is the web app's sign-in: nginx adds the operator's key on the gated paths (root-only file)
( umask 077; sed -n 's/^LEARNER_API_KEY=\(.*\)$/proxy_set_header x-api-key "\1";/p' /etc/learner/agent-key.env > /etc/nginx/learner-gate-key.conf )
sed -i 's|^    location / {$|    # Learner app (/learner/, /learner-api/) -> 127.0.0.1:3010\n    include /etc/nginx/snippets/learner.conf;\n\n    location / {|' $F
nginx -t && systemctl reload nginx

systemctl enable --now learner-api learner-worker
```

`sed` must report exactly one `location / {` at four-space indent in that
file (`rg -c '^    location / \{$' $F` prints 1), or the include lands twice.

## URLs

| URL | Who | Auth |
|---|---|---|
| `https://dev.biztoolz.app/learner/` | humans | the `/console` gate (`auth_request /auth/verify/pikku`); the Learner itself then needs its own credential, see below |
| `https://dev.biztoolz.app/learner-api/rpc/<name>` | machines | `x-api-key` (a Learner key), no gate |
| `https://dev.biztoolz.app/learner-api/api/health` | anyone | none |

`/learner/` shadows the biztools frontend's own `/learner/*` pages on this
host, deliberately: those read a database the Learning worker no longer writes.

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

## Release-candidate server

A second, blank Learner on the same machine, for the candidate app **Learner RC**
([docs/mac-release.md](../docs/mac-release.md), "Dev and release candidate") to pair
with. It runs the release binary built from the checkout the command is run in, not
`pikku dev`, so the candidate is tried against what ships, on empty data. Run as root:

```bash
bun run rc:server up --public-url https://<host>/learner-rc-api   # build, install, migrate, start; later runs need no flag
bun run rc:server status         # units, health, every table that holds a row
bun run rc:server reset          # drop and recreate its database, empty its files: blank again
bun run rc:server approve CODE   # let the device that shows CODE pair
bun run rc:server down           # stop it; the database and files stay
```

Everything it has is its own (`scripts/rc-server.ts`); nothing of the real server is read or written:

| What | Where |
|---|---|
| Units | `learner-rc-api` (127.0.0.1:3012, `--port` changes it), `learner-rc-worker` (`deploy/systemd/learner-rc-*.service`) |
| Release | `/opt/learner-rc` |
| Database | role and database `learner_rc`; the role may hold 24 connections |
| Settings | `/etc/learner/rc.env` (mode 600): the database URL, port, secret, switches |
| Admin key | `/etc/learner/rc-agent-key.env` (mode 600) |
| Files | `/var/lib/learner-rc` (its home, uploads), `/run/learner-rc` |
| nginx | `/etc/learner/rc-nginx.conf`: the machine routes of `deploy/nginx/learner-api.conf` under the public URL's path |

`reset`, like every command, refuses a `DATABASE_URL` in `rc.env` that is not `learner_rc` on this
machine, before anything stops. A blank database still holds the migration ledger, the seeded
curriculum, and the admin with one key.

Off by default: schedules, GrowthBook, Langfuse, the embedding model, and every model call
(`CLAUDE_CLI_BIN`, `CODEX_CLI_BIN` and `AGY_CLI_BIN` are `/bin/false`, and its home is empty, so it
reads no transcript of the machine and spends nothing). A value you change in `rc.env` is kept by
the next `up`.

**nginx, once.** Back up the site file, include `/etc/learner/rc-nginx.conf` in the TLS server block
beside the real server's include, then `nginx -t && systemctl reload nginx`.
`curl -s https://<host>/learner-rc-api/api/health` then answers.

**The address** a client is given is `https://<host>/learner-rc-api`: the same host as the real
server, another path. Give Learner RC that address when it asks for its server.

**Approving a pairing.** The candidate has no web app on that host and no browser sign-in: the web
app's routes are fixed at `<origin>/learner/`, which the real server holds there. The admin is
whoever is root on the server. Learner RC shows a code (ignore the link beside it, which names the
server's loopback address); on the server run `bun run rc:server approve CODE`.

**The hook on the Mac** reaches the candidate only through `~/.claude/learning-hook-rc.json`
(`clients/hook/README.md`), written when Learner RC pairs:

```json
{ "serverUrl": "https://<host>/learner-rc-api", "keyFile": "/path/to/key.env" }
```

`keyFile` holds `LEARNER_API_KEY=…`, the device's key; `keyCommand` (an argv that prints the key) may stand in for it.

## Antigravity CLI native Learning hooks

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
