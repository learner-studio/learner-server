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
