**WARNING THIS IS A VIBE-CODED PROTOTYPE**

# Learner

Learner turns the work you already do with AI coding agents into a record of
what you understand. It captures your Claude Code and Codex sessions (plus
chats and meeting transcripts from the desktop app), grades the concepts you
demonstrate against a concept catalog, and feeds that back into your next
session through a native CLI hook. The hook prompts the agent to teach
through the task you are doing, starting from your weakest prerequisite.

This repository is one application: the server, the web UI, the CLI clients and
the macOS app.

> Status: a prototype run by one person on one dev box. Interfaces, the schema
> and the data model change without notice. Releases carry no
> migration guarantees and no support. Read the code before you trust it with
> anything.

## How it fits together

```
 Claude Code / Codex ──hook──▶ /rpc (device key) ────┐
 CLI transcripts ─────────────▶ archive sweep  ─────┤      ┌──────────────┐
   (this box: read from disk;                       ├─────▶│  Postgres     │
    other machines: learner-upload ▶ uploadTranscript)     │  + pg-boss    │
 learner-desktop ──device key──▶ /rpc (habits,      │      └──────┬───────┘
                                  calls, chats)  ───┘             │
                                                     grading, curricula,
 Read AI ──webhook──▶ /api/webhooks/readai/:token    semantic index, feedback
                                                                  │
                      web UI (/learner) ◀──── /rpc ◀──────────────┘
```

- **Capture.** On this machine the lossless archive sweeps `~/.claude/projects`,
  `~/.codex/sessions` and the other provider roots every minute. It stores
  every version of every file as deduplicated, content-addressed chunks. Other
  machines send theirs with `learner-upload`. Desktop chats, calls and habit
  events arrive over typed RPCs with a per-device key. Read AI meetings arrive
  through a webhook you set in **Settings → Integrations → Read AI webhook**.
- **Grade.** Each user turn is tagged with the concepts it shows. The tags
  carry exact quotes and are scored conservatively: asking a question or
  using a word is not evidence of understanding. A session copied between
  machines counts once, because grading keys are the providers' native ids.
- **Teach.** The CLI hook (`clients/hook`) injects a teaching policy and the
  learner's weakest relevant foundations into each turn. The agent then
  submits structured feedback, which updates mastery.
- **Look.** The web app (`apps/web`) shows the concept graph, progress,
  conversation history, curricula, hook health and settings.

## Layout

| Path | What |
|---|---|
| `packages/contract` | The wire contract: RPC schemas and the typed fetch client. The clients import only this. |
| `packages/core` | Domain code: archive, grading, curricula, semantic index, call pipeline. |
| `packages/llm` | LLM providers, CLI harness, Langfuse transport. |
| `packages/functions` | The backend: functions, workflows and their wirings on Pikku (HTTP, pg-boss queues, durable workflows, schedules). |
| `db/postgres` | The migrations (`pikku db migrate`). |
| `apps/web` | Vite + React + Tailwind UI. |
| `apps/web/src-tauri` | The Learner app: `apps/web` in a Tauri window, for macOS and Linux ([README](apps/web/src-tauri/README.md)). |
| `apps/desktop` | The macOS helper that app starts: coaching, Pavlok, screenpipe, chat export ([README](apps/desktop/README.md)). |
| `clients/hook` | The Claude Code / Codex native hook. |
| `clients/uploader` | `learner-upload`: captures a remote machine's CLI sessions ([README](clients/uploader/README.md)). |
| `deploy/`, `docker/` | The dev box's units and runbook ([README](deploy/README.md)); the release image. |
| `docs/` | [checks](docs/checks.md), the [desktop API](docs/learner-desktop-api.md), specs. |

`bun run gate` checks the runtime end to end.

## Installing it

```bash
git clone https://github.com/learner-studio/learner-server && cd learner-server
./install.sh              # asks what you want on this machine, shows the steps, then runs them
./install.sh --dry-run    # the same questions; shows what would change and changes nothing
./install.sh --check      # what is installed here and whether it works (exit 1 if a part does not)
```

It asks where the server goes and what this machine should have:

| Part | Choices |
|---|---|
| Server (`--server`) | `ssh`: a Linux machine elsewhere, over your own `ssh`. `local`: this machine. `existing`: one that already runs. `skip`. |
| Hook (`--hook`) | `claude`, `agy`, both, or `none`: live feedback in Claude Code or the Antigravity CLI. |
| Uploader (`--uploader`) | `yes` or `no`: sends this machine's sessions to a server on another machine. |

Every question has a flag, so it also runs unattended:

```bash
./install.sh --server local --admin-email you@example.org --hook claude --yes
./install.sh --server ssh --ssh-host box --admin-email you@example.org \
  --public-url https://learner.example.org/learner-api --hook claude --uploader yes --yes
./install.sh --server existing --server-url https://learner.example.org/learner-api --hook claude --yes
```

`./install.sh --help` lists them all. Run it again at any time: it changes only
what differs, and a newer checkout upgrades the server.

- **The server on Linux** needs systemd and Postgres 17 with pgvector (Debian 13:
  `apt install postgresql postgresql-17-pgvector`). A missing system
  package is reported with the command that installs it, not installed for you. It
  runs the standalone build from `/opt/learner`, with settings in `/etc/learner`.
- **The server on a Mac** (`--server local`, Apple silicon) runs as you, without sudo, while you are
  logged in: launchd agents, with everything they have in `~/Library/Application Support/Learner`.
  Postgres 17 comes from Homebrew if the Mac has none, and pgvector is compiled for it if it has
  none. GrowthBook runs
  there without Docker, from the files of its own image.
- **The embedding model comes with it**: the server embeds text itself and keeps the
  vectors in its own database. The installer fetches the model's files (130 MB, from
  huggingface.co, each checked against its checksum) then, not at first use; the server
  downloads nothing afterwards. It takes 130 MB of disk, and 0.2 GB of memory in each of
  the API and the worker. `--without-embeddings` leaves it out, and with it search
  by meaning and background grading.
- **Over SSH**, your own configuration and known hosts apply; an unknown host key stops it.
- **nginx is yours**: for a public URL the server gets ready files in
  `/etc/learner/nginx`, and the installer says where to include them. The web app
  has no sign-in of its own, so publish it only behind yours (`--gate-key`).
- **Background grading is off** unless you pass `--schedules on`: it spends your model quota,
  and needs the embedding model. Setup refuses it on a server without.
- **Not there yet**: a server on a Mac over SSH, and wiring the hook into Codex.

The Learner app is a download from the releases page: for a Mac with Apple silicon (Intel Macs are
not supported) and for Linux. The Mac's disk image is signed and notarized on the owner's Mac and
added after the rest, so a new release has no Mac app until then
([docs/mac-release.md](docs/mac-release.md)). Its setup wizard runs this same installer
as one program, `learner-setup` (`bun run build:setup [--target=bun-darwin-arm64] --outfile=learner-setup`),
which needs no checkout and no Bun: it downloads the server's release, and is itself the hook and
the uploader that it installs. With `--json` it speaks to a program instead of a person, and
`--approve-code CODE` lets a client pair with the server it installed.

## Running it from a checkout

You need Bun 1.5+, Postgres 17 and the env files in `/etc/learner/` (database
URLs, auth, providers; they are never committed).

```bash
bun install && bun run hooks:install
bun --env-file=/etc/learner/db.env scripts/migrate.ts   # `pikku db migrate`; add --test for TEST_DATABASE_URL
bun run start        # API on :3010
bun run worker       # queues, durable workflows, schedules (LEARNER_SCHEDULES_ENABLED=true)
bun run dev:web      # UI on Vite
```

### Wiring the hook into Claude Code

```bash
bun clients/hook/src/install.ts            # every Claude Code session of this user, in any folder
bun clients/hook/src/install.ts --check    # what is wired, and whether the server answers (exit 1 if not)
bun clients/hook/src/install.ts --uninstall
```

- It writes the hook into the **user-level** `~/.claude/settings.json`. A hook in a
  project's `settings.local.json` runs only for sessions started in that folder.
- It leaves every other hook and setting alone, and running it again changes nothing.
- It also allows the hook's two commands (`… --submit*`, `… --catalog*`) in
  `permissions.allow`, so a reply never waits on an approval prompt to send its feedback.
- On another machine (a paired Mac), `--server-url <url>` and
  `--key-command-json '["argv", ...]'` point the hook at this server and at the
  command that prints that machine's device key (learner-desktop runs this itself);
  `--key-file <path>` reads the key from a file instead (`./install.sh` does this).
- It covers Claude Code in the terminal and the Code tab of the Claude desktop app,
  which read the same settings. Chats in the Claude desktop app and on claude.ai have
  no hook: they reach the server afterwards, through learner-desktop's chat archive.

### Pairing with learner-desktop

The server and the desktop app are installed as a pair, on one machine or two.
The server advertises every URL the desktop needs (API, web UI, GrowthBook,
whether to run the uploader) through `getPairingEndpoints`. Set them up with:

```bash
# same machine: the API stays on loopback
bun scripts/install.ts --out ./install-out [--apply]
# remote: the public URL of the API; nginx gets deploy/nginx/learner-api.conf
bun scripts/install.ts --out ./install-out --api-url https://learner.example.org/learner-api [--apply]
```

Then pair the desktop: it shows a short code, and an admin approves it in the
web app at `<web>/device` (device authorization; no key is ever copied by hand).

`install server` (which `./install.sh` runs) also installs GrowthBook, in Docker on
loopback (:3200 and :3201), with its owner account already claimed; the owner's
sign-in is in `/etc/learner/growthbook/owner.env`. A Mac runs the same GrowthBook without Docker
(launchd agents, `growthbook/owner.env` in `~/Library/Application Support/Learner`). Where Docker is missing, the plan
installs it first (Debian 13, Ubuntu 22.04 and later: the distribution's packages).
`--without-growthbook` skips both, on later runs too, until `--with-growthbook` (it removes
nothing that is installed). A new GrowthBook has the Speaking Coach experiment
(`deploy/growthbook/speaking-coach.json`), which reads the `habits` database that the
installer makes beside `learner` (`db/habits`) for the desktop app's habit events.

A remote install publishes no web UI or GrowthBook until you put them behind
your own login (`LEARNER_WEB_URL`, `LEARNER_GROWTHBOOK_URL`); the spec,
[docs/specs/server-desktop-pairing.md](docs/specs/server-desktop-pairing.md),
says why.

To capture another machine's sessions, run `./install.sh --server existing
--server-url URL --uploader yes` on that machine. See the
[uploader's README](clients/uploader/README.md).

## Checks

| Tier | Runs |
|---|---|
| pre-commit | the tests next to the staged files |
| pre-push | `typecheck` + the required tests (`ci/required-tests.txt`, empty by default) |
| CI | the same, on a clean checkout with a throwaway Postgres |
| `bun run gate` (by hand) | the runtime against a real stack: API, upload, uploader CLI, queue, hook round trip, and a durable workflow that survives `kill -9` |

On a box that already runs the dev stack, use `LEARNER_PORT=<free port> bun run gate`.
The gate pauses the systemd `learner-worker` while it runs and restarts it afterwards.

Contributions: [CONTRIBUTING.md](CONTRIBUTING.md).
