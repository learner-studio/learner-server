# The Learner app

The web UI (`apps/web`) in a Tauri v2 window, for macOS and Linux, packaged by Pikku
(`frontends.learner` in `pikku.config.json`), plus a Rust core (`src/`) for what a page
cannot do: the key store, the tray, the background jobs and running `learner-setup`.
Pikku rewrites `src/pikku.rs`, `capabilities/pikku.json`, the `# pikku:plugins` blocks and
`identifier`/`productName`/`frontendDist`: add a plugin with
`bun run pikku app native add learner <plugin>`, never by hand. Its wire shapes are the
repository's own contract: the unit tests read `packages/contract/contract.json` directly.

| macOS | Linux |
|---|---|
| Keychain item `learner-server` / client id | Secret Service item, attributes `service=learner-server`, `username=<client id>` |
| `~/Library/Application Support/Learner` | `$LEARNER_CONFIG_DIR`, default `$XDG_CONFIG_HOME/learner` (`~/.config/learner`) |
| Menu bar icon | Tauri tray icon (green or red, the reason in its title) |

## What it does

- **Setup** (`src/wizard.rs`): the first launch opens a wizard, see "The setup wizard".
- **Pairing** (Better Auth device authorization): with the server URL and machine name from
  the wizard, the app checks
  `/api/health` (`product: learner-server`, `contract: 1`), requests a device code, shows
  the user code and the approval link, polls until approved, denied or expired, exchanges
  the device session for the device key, stores the key in the Secret Service and pins the
  URL and client id (`pairing.json`). The key only ever goes to the pinned URL.
- **Session for the page** (`web_session`): Rust trades the device key for an hour-long
  session of the device's owner (`createWebSession`); the page never sees the key.
- **Heartbeat** every 5 minutes with the pairing report; a reply with another
  `endpointsVersion` refetches `getPairingEndpoints` and beats again at once.
- **Mastery feed** every 5 minutes (`getMasteryNotifications` with a cursor and a 15-minute
  reach-back), `getBaselineStatus`, and a click on a gain records `opened` once.
- **Chats**: changed ai-vault `conversation.md` files under `$AI_VAULT_DATA` go to
  `archiveConversationDocuments` (hourly), a ledger keeps each file from being sent twice.
- **Data exports** (`src/imports.rs`): while "Import my ChatGPT and Claude data exports" is on, a new
  `.zip` in `~/Downloads` with `conversations.json` in it (the export a person requests from the
  provider) is handed once to `ai-vault import <chatgpt|claude> <zip> --yes --output $AI_VAULT_DATA`,
  and the chat archive looks at once. No browser, no sign-in. A ledger by content hash
  (`chat-imports.json`) keeps a file from being imported twice; "Choose an export file" imports one
  from anywhere. ai-vault does the reading: the app has no parser for either export.
- **Transcripts**: when the server says `uploader.required` (remote topology) and setup's answer is yes, the app runs
  `learner-setup uploader` with the key in its environment.
- **Live feedback hook** (Claude Code, Antigravity CLI, as chosen in setup): at launch and every 6 hours, `learner-setup
  hook-install` pointed at the paired server, with
  `learner-desktop key <clientId>` as the key command, then `--check`.
- **On macOS, the native helper** (`src/native.rs`): talk-time coaching, the wristband,
  Voice ID, screenpipe and the chat export run in `LearnerNative.app`, built from
  [`apps/desktop`](../../desktop/README.md) and carried at `Contents/Helpers/`
  (`LEARNER_NATIVE_BIN` names another binary). It runs while a feature is switched on
  with `native_command` (none at first; the choice is kept in `native.json`), again after a crash with backoff,
  and ends with the app. The app sends its trial rows with its own key, looks for new chats after
  each export, and adds its state to the heartbeat, the tray's reason and the window.
- **screenpipe** (`src/screenpipe.rs`): coaching and capture need it, and the user installs it. When the helper
  finds it missing, not running or refusing, the Settings card, the tray's reason and one notification say so. The
  link, tray entry or click opens the publisher's page (`apps/web/src/lib/screenpipe.json`), the installed app, or
  Settings. The notification comes once per reason, until screenpipe has worked again (`screenpipe-told.json`).
- **Links**: `target="_blank"` opens in the browser through `tauri-plugin-opener`, https only (`capabilities/links.json`).
- **Health**: green, or red with the first problem (not paired, no key, server unreachable,
  a refused key, a failing job). It recovers on its own when the next run succeeds.

Restart-proof: every in-flight step is saved (atomic, mode 600; the approved pairing
session in the Secret Service, service `learner-server-pairing`) before the call that
depends on it, and the token is kept until the key is stored and `confirmDeviceKey` ends
the session. The exchange is repeatable until then, so a kill anywhere in pairing finishes
on restart with one live key and no second approval. A 401 on the exchange (the session
was confirmed or expired) discards it and requests a new code. A kill at any moment resumes pairing where it stopped (an approved pairing
finishes without a click), never re-adds a notification, resends unacknowledged feedback
and chats (the server dedupes them), and the uploader child dies with the app.

## The setup wizard

The pages are `apps/web/src/pages/app/Setup.tsx`, shown in the app only. One choice per screen: server, its details, this machine, review, pair; then the main view.
"Run setup again" in the app's settings opens it with the last answers. A paired app never opens it by itself.

- The screen and the answers are in `setup.json`, saved before each change of screen: a kill
  reopens the app on the same screen. A kill during the install runs it again at the next
  launch with no click (the user had said go; `learner-setup` leaves finished steps alone).
- The app contains no installer logic. For a server it installs it calls `learner-setup`
  (`$LEARNER_SETUP_BIN`, else beside the app's executable) with the flags of `./install.sh --help`:
  - `--json --dry-run <flags>`: the review. One JSON object: `{"ok":true,"steps":[{"id","title","detail"}],"notes":[]}`
    or `{"ok":false,"problem"}`. Both also describe that choice of server: `"needs":[text]` (what must be
    there first), `"base":{"name","cost"}` (always installed; `null` when nothing is),
    `"parts":[{"id","name","cost","needs","without"}]` (optional), `"unavailable":[{"id","name","without"}]`
    and `"grading":{"requires":[id]}` (the parts background grading needs: without one, its switch is off).
    When setup opens, the app asks with only `--server ssh`, `existing` and `local`, and the first two
    screens show the answers; the app has no list or cost of its own. A part is a switch, on by default;
    one that is off is passed as `--without-<id>`, one that is on as `--with-<id>`, because a server
    remembers what it was set up without. The review's plan says which (`parts[].state` is `leftOut`):
    such a part is switched off once, with the reason, and planned again; the user can switch it on.
  - `--json --yes <flags>`: the install. One JSON object per line: `{"event":"step","id","state":"start|done|failed","message"}`,
    `{"event":"log","line"}`, and last `{"event":"result","ok","serverUrl","problem"}`.
  - `--approve-code CODE <flags>`: approves this app's own code on the server it installed. Exit 0, or
    the reason as the last line on stderr; then the user can try again or approve it in the web app.
- It always passes `--hook none --uploader no`: the app runs both itself after pairing, with its
  own device key. For a server that already runs it installs nothing on it.
- The server can go on this computer too: a Linux machine, or a Mac with Apple silicon (there
  with the optional parts the setup tool offers for a Mac, if any).
- On a Mac whose bundle carries the helper, "Coaching while you talk" switches its `coach`
  feature on or off, once, when paired. A build without the helper shows the choice disabled.
  screenpipe is named beside it with a link to its publisher's page; the user installs it.
- Two chat choices, on the same Mac, both off until the person switches one on. "Import my ChatGPT and Claude data exports" switches
  the import above on and passes `--mac-features imports`: Node and ai-vault. "Also fetch new chats every
  hour with my browser sign-in" is the helper's `chats` feature and adds `chats`: ai-vault's
  browser too. Its text says that it signs in as the person with copied cookies kept in `~/.ai-vault`, and that
  automated access is against both providers' consumer terms. Both install also when the server already
  runs, and show the setup tool's own text for each step (`--dry-run --server skip --mac-features imports,chats`;
  the step `chat-browser` belongs to the hourly fetch).

`bun run e2e:wizard` drives it with `scripts/fake-learner-setup.ts` in the setup tool's place
(`E2E_SHOTS=DIR` leaves a picture of every screen).

## Dev and release candidate

One Mac runs two copies at once:

| | Dev | Release candidate |
|---|---|---|
| Start it with | `bun run --cwd apps/web dev:app`, from the checkout | The app, `Learner RC` |
| Code | The checkout: a page edit hot-updates in the window, a Rust edit rebuilds and restarts it | One commit of `main`, built by the workflow `rc` |
| Server | The one the owner's Learner is paired with, the real data | None at first: it starts unpaired, for a throwaway server |
| Key and files | Those of Learner: the Keychain item `learner-server`, `~/Library/Application Support/Learner` | Its own Keychain item and folder, empty at first |
| Identifier | `studio.learner.desktop` | `studio.learner.desktop.rc` |

`dev:app` is `tauri dev` with the window on the Vite dev server (`127.0.0.1:5180`, which it starts). The page reaches
the server through Rust with the device key, as in the installed app, so there is no data to copy and no proxy to set.
Quit the installed Learner first: the two share the pairing, and a second launch only shows the first one's window.

The one switch for the candidate is `LEARNER_CHANNEL=rc`, read by `scripts/bundle.sh`. The workflow `rc`
(`.github/workflows/rc.yml`, started by hand: `gh workflow run rc.yml --ref main`) sets it, builds the unsigned app,
runs `scripts/smoke-mac.ts` on its disk image (start and pair, on the runner's blank data) and, when that passes,
uploads the artifact `learner-mac-rc`: the zipped app, `learner-rc-<version>-<commit>.zip`, and `manifest.json` with
the commit, the version, the file's name and its SHA-256. It publishes nothing; the owner's Mac signs the app and
makes the disk image.

## Build and test

```bash
bun run --cwd apps/web build               # the page; Tauri packages apps/web/dist
cd apps/web/src-tauri
nice -n 19 cargo build --release -j 6      # target/release/learner-desktop
nice -n 19 cargo test -j 6                 # the pure logic: pairing, feed cursor, ledger, ...
```

System packages (Debian/Ubuntu): `libwebkit2gtk-4.1-dev libgtk-3-dev
libayatana-appindicator3-dev librsvg2-dev libdbus-1-dev libssl-dev pkg-config`; to run
headless also `gnome-keyring dbus-x11 libglib2.0-bin xvfb webkit2gtk-driver` and `cargo install tauri-driver`.

## Driving it headless (the e2e runner's interface)

`apps/web/src-tauri/scripts/headless.sh <cmd>` runs `<cmd>` in a private D-Bus session with an unlocked
throwaway gnome-keyring under `$HOME` and a virtual display. Run `tauri-driver` inside it;
the app inherits **tauri-driver's** environment, so set these on tauri-driver:

| Variable | Meaning |
|---|---|
| `HOME` | a throwaway folder (the keyring, `~/.claude`, `~/.codex` live under it) |
| `LEARNER_CONFIG_DIR` | the app's files (`pairing.json`, `pairing-progress.json`, `feed.json`, ...) |
| `LEARNER_API_URL`, `LEARNER_CLIENT_ID` | prefill the server URL and machine name |
| `LEARNER_SETUP_BIN` | the setup tool: the wizard's install, the hook installer and the uploader |
| `LEARNER_TEST_MODE=1` | periods in seconds: health 2 s, heartbeat/feed/chats 3 s, uploader 2 s, backoff from 1 s; the hook once at launch |
| `AI_VAULT_DATA` | the ai-vault export root for chats |

The runner reads the app's state with `window.__TAURI_INTERNALS__.invoke('view')` and starts
a pairing with `start_pairing`, so it needs no element of the pages. The wizard's elements
carry `data-testid`:

| Test id | What |
|---|---|
| `setup[data-screen]` | the wizard's screen: `server`, `details`, `machine`, `review`, `pair`; absent when setup is over |
| `setup-next`, `setup-back`, `setup-cancel` | the buttons; Next is also Install now, Connect and Try again; Cancel only when already paired |
| `setup-error` | what is missing or wrong on this screen |
| `setup-server-ssh`, `-existing`, `-local` (and `-note`) | where the server is; the note says what that needs and installs, and where |
| `setup-ssh-host`, `setup-admin-email`, `setup-public-url`, `setup-existing-url`, `setup-device-name` | the answers |
| `setup-work[data-state]` | the review: `loading`, `ready`, `blocked` (no plan), `running`, `failed`, `done` |
| `setup-step[data-step-id][data-state]`, `setup-problem`, `setup-log` | the steps (empty, `start`, `done`, `failed`), why it stopped, the setup's output |
| `setup-user-code`, `setup-verify-url`, `setup-pairing[data-state]`, `setup-pair` | the pairing; `setup-approve` tries the app's own approval again |
| `setup-again` | "Run setup again", in the app's settings |

A second launch in the same desktop session shows the open window and exits 0; one on the same
`LEARNER_CONFIG_DIR` from another session exits 3.

Holding the app between "key issued" and "key stored": `headless.sh` exports
`LEARNER_KEYRING_PID` to the command it runs and prints `headless.sh: keyring daemon pid <pid>`
to stderr. Freeze that daemon (`kill -STOP`) once
`pairing-progress.json` reads `"step": "exchanging"` (the session token is stored then; the
exchange follows). Each Secret Service call times out after 2 s, so the app does not hang:
it keeps the issued key in memory and retries the store every 3 s (test mode), with
`pairMessage` starting "could not store the key in the Secret Service". Kill the app
there, `kill -CONT` the daemon, relaunch: it exchanges again (the server revokes the
issued key), stores, confirms and pairs with no click.
