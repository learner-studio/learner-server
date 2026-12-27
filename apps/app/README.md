# Learner Desktop for Linux

The Learner app, in Tauri v2: a Rust core (`src-tauri/src`) and a small static web UI
(`ui/`, no build step). Today it is the server-facing half of the Swift macOS app
(`apps/desktop`) and builds on Linux; it is becoming the one Learner app for macOS and
Linux. Its wire shapes are the repository's own contract (`packages/contract`): the unit
tests read `packages/contract/contract.json` directly, so there is no copy to keep in step.
It pairs through Better Auth's device authorization.

| macOS | Linux |
|---|---|
| Keychain item `learner-server` / client id | Secret Service item, attributes `service=learner-server`, `username=<client id>` |
| `~/Library/Application Support/Learner` | `$LEARNER_CONFIG_DIR`, default `$XDG_CONFIG_HOME/learner` (`~/.config/learner`) |
| Menu bar icon | Tauri tray icon (green or red, the reason in its title) |

## What it does

- **Pairing** (Better Auth device authorization): the user enters the server URL (prefilled
  from `LEARNER_API_URL`, else `http://127.0.0.1:3010`) and a device id. The app checks
  `/api/health` (`product: learner-server`, `contract: 1`), requests a device code, shows
  the user code and the approval link, polls until approved, denied or expired, exchanges
  the device session for the device key, stores the key in the Secret Service and pins the
  URL and client id (`pairing.json`). The key only ever goes to the pinned URL.
- **Heartbeat** every 5 minutes with the pairing report; a reply with another
  `endpointsVersion` refetches `getPairingEndpoints` and beats again at once.
- **Mastery feed** every 5 minutes (`getMasteryNotifications` with a cursor and a 15-minute
  reach-back), `getBaselineStatus`, and a click on a gain records `opened` once.
- **Chats**: changed ai-vault `conversation.md` files under `$AI_VAULT_DATA` go to
  `archiveConversationDocuments` (hourly), a ledger keeps each file from being sent twice.
- **Transcripts**: when the server says `uploader.required` (remote topology), the app runs
  learner-server's own uploader (`clients/uploader`, bun) with the key in its environment.
- **Claude Code hook**: at launch and every 6 hours, learner-server's
  `clients/hook/src/install.ts` pointed at the paired server, with
  `learner-desktop key <clientId>` as the key command, then `--check`.
- **On macOS, the native helper** (`src-tauri/src/native.rs`): talk-time coaching, the wristband,
  Voice ID, screenpipe and the chat export run in `LearnerNative.app`, built from
  [`apps/desktop`](../desktop/README.md) and carried at `Contents/Helpers/`
  (`LEARNER_NATIVE_BIN` names another binary). It runs while a feature is switched on in the
  window (none at first; the choice is kept in `native.json`), again after a crash with backoff,
  and ends with the app. The app sends its trial rows with its own key, looks for new chats after
  each export, and adds its state to the heartbeat, the tray's reason and the window.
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

## Build and test

```bash
cd apps/app/src-tauri
nice -n 19 cargo build --release -j 6      # target/release/learner-desktop
nice -n 19 cargo test -j 6                 # the pure logic: pairing, feed cursor, ledger, ...
```

System packages (Debian/Ubuntu): `libwebkit2gtk-4.1-dev libgtk-3-dev
libayatana-appindicator3-dev librsvg2-dev libdbus-1-dev libssl-dev pkg-config`; to run
headless also `gnome-keyring dbus-x11 libglib2.0-bin xvfb webkit2gtk-driver` and `cargo install tauri-driver`.

## Driving it headless (the e2e runner's interface)

`apps/app/scripts/headless.sh <cmd>` runs `<cmd>` in a private D-Bus session with an unlocked
throwaway gnome-keyring under `$HOME` and a virtual display. Run `tauri-driver` inside it;
the app inherits **tauri-driver's** environment, so set these on tauri-driver:

| Variable | Meaning |
|---|---|
| `HOME` | a throwaway folder (the keyring, `~/.claude`, `~/.codex` live under it) |
| `LEARNER_CONFIG_DIR` | the app's files (`pairing.json`, `pairing-progress.json`, `feed.json`, ...) |
| `LEARNER_API_URL`, `LEARNER_CLIENT_ID` | prefill the server URL and device id fields |
| `LEARNER_TEST_MODE=1` | periods in seconds: health 2 s, heartbeat/feed/chats 3 s, uploader 2 s, backoff from 1 s; the hook once at launch |
| `LEARNER_SERVER_REPO`, `LEARNER_BUN` | learner-server checkout and bun for the hook installer and the uploader |
| `AI_VAULT_DATA` | the ai-vault export root for chats |

Element ids:

| Id | What |
|---|---|
| `#server-url`, `#client-id`, `#pair-start` | the pairing form |
| `#pair-status[data-state]` | `idle`, `checking`, `waiting`, `exchanging` (exchange, store and confirm), `paired`, `denied`, `expired`, `error` |
| `#pair-message` | the human-readable outcome |
| `#user-code`, `#verify-link[href]` | the device code and the approval link |
| `#health[data-state]`, `#health-reason` | `green` or `red`, and why; the tray shows the same |
| `#notifications li[data-run-id][data-opened]` | one per gain: "Concept: ▲ 50% → 65% · “quote”"; a click records `opened` |
| `#baseline` | the learning baseline line |
| `#heartbeat[data-count][data-endpoints-version][data-pairing-state]` | heartbeats sent, the endpoints version held, the server's pairing state |
| `#moved` | the server advertises another API URL |
| `#uploads[data-sent]` | chats sent; the uploader's state |
| `#hook` | the hook installer's outcome |

A second app on the same `LEARNER_CONFIG_DIR` exits with status 3.

Holding the app between "key issued" and "key stored": `headless.sh` exports
`LEARNER_KEYRING_PID` to the command it runs and prints `headless.sh: keyring daemon pid <pid>`
to stderr. Freeze that daemon (`kill -STOP`) once
`pairing-progress.json` reads `"step": "exchanging"` (the session token is stored then; the
exchange follows). Each Secret Service call times out after 2 s, so the app does not hang:
it keeps the issued key in memory and retries the store every 3 s (test mode), with
`#pair-message` starting "could not store the key in the Secret Service". Kill the app
there, `kill -CONT` the daemon, relaunch: it exchanges again (the server revokes the
issued key), stores, confirms and pairs with no click.
