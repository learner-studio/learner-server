**WARNING THIS IS A VIBE-CODED PROTOTYPE**

# The Learner app's macOS helper

The native half of the one Learner app ([`apps/web/src-tauri`](../web/src-tauri/README.md)) on macOS, in Swift. The app
starts it, supervises it and stops it; it has no window, tray or settings of its own. Run the
commands below from `apps/desktop`. It:

- **Coaches talk time on calls.** An on-device speech detector (Silero VAD on Core ML,
  `menu-bar-app/Speech.swift`, ~1 % of a core) hears the owner start talking on the
  microphone within about a third of a second; [screenpipe](https://github.com/mediar-ai/screenpipe)'s
  transcripts still supply other speakers and word counts. It tracks how long the owner has
  talked without yielding, and at 30 s and 60 s gives a cue for the session's randomised treatment arm
  (a screen toast in every arm, plus sound, a Pavlok vibration or shock). Every turn is a
  trial row.
- **Keeps screenpipe capturing.** It watches capture, restarts lost audio devices and keeps the
  sign-in flag set.
- **Fetches ChatGPT and Claude web chats, when the person opts in.** Off by default: the app imports the providers' official
  data exports itself, without the helper (`apps/web/src-tauri/src/imports.rs`). The [ai-vault](https://www.npmjs.com/package/ai-vault)
  CLI exports them hourly; the helper fills in the ChatGPT voice-chat transcripts that ai-vault
  leaves out.

The app does everything that talks to learner-server: pairing, the device key, the heartbeat, the
trial rows' and chats' upload, the hook, the mastery feed, the tray and the settings.

**Coming from the old Learner Desktop menu-bar app?** Run `scripts/uninstall-app.sh` before you switch
coaching or chat export on in the Learner app, or both programs do them. Its history and settings stay.

## The helper protocol

The one Learner app ([`apps/web/src-tauri`](../web/src-tauri/README.md)) runs this program as a helper on macOS and
talks to it over the helper's stdin and stdout: one JSON object per line, UTF-8, both ways.
`LearnerDesktop helper` starts it. Its log goes to `~/.ai-aggregator/logs/menubar.log`, never to
stdout. Code: `menu-bar-app/Helper.swift`.

**Life.** The helper sends `ready`, then does nothing until `start`: no microphone, no Bluetooth, no
export, so macOS asks only for what the app switched on. `quit`, SIGTERM or the end of stdin (the app
is gone, however it died) shut it down cleanly: the turn in progress becomes a trial row, the
database closes, a running export stops, exit 0. A second helper on the same data folder waits up to
20 s for the first to leave, then exits 3. To change the features, quit it and start another.

**It holds no server URL and no device key.** Everything for learner-server goes through the app.

Commands, app to helper (`cmd` names it):

| `cmd` | Fields | Does |
|---|---|---|
| `start` | `features`: any of `coach`, `capture`, `chats` | `coach`: speech detection, cues, wristband, Voice ID. `capture`: watches screenpipe, restarts its lost audio devices, keeps its sign-in flag set. `chats`: the hourly ai-vault export. Once per run |
| `set` | `key`, `value` | Changes a setting (below); kept across runs |
| `reset_streak`, `dismiss_toast` | | Ends the current turn; hides the cue |
| `scan_wristband` | | Turns `keepConnected` on and scans |
| `test_fire` | `modality` (`zap`, `vibe`, `beep`), `intensity` 1-100 | One stimulus, because a person asked. Answered by `test_fired` |
| `enroll_voice` | | Opens the enrollment window |
| `export_now` | | Runs the chat export now |
| `sign_in` | `provider` (`chatgpt`, `claude`) | Signs ai-vault in again from the browser |
| `trials_result` | `sent`, `parked`: event ids | The server's verdict on the last `trials` batch |
| `quit` | | Clean shutdown |

Settings for `set`: `wristband`, `keepConnected`, `reward`, `onlyDuringCalls`, `voiceIndicator`,
`warningBeep` (booleans); `warningZap`, `warningVibe`, `hardStopZap`, `hardStopVibe` (0-100, 0 is
off); `preset` (`both_shock`, `vibe_shock`, `shock_vibe`, `both_vibe`, `both_dual`, `all_zero`);
`assignmentMode` (`cluster_randomized`, `baseline`, `caw_audio`, `pavlok_shock`, `haptic_vibe`);
`pavlokToken` (a string, never sent back); `signInBrowser` (`brave`, `chrome`).

Events, helper to app (`event` names it):

| `event` | Fields |
|---|---|
| `ready` | `protocol` (1), `version` |
| `state` | `state`: the whole state, sent when it changed, at most once a second (below) |
| `trials` | `events`: up to 100 trial rows shaped as `recordHabitEvents` events, oldest first |
| `chats` | `summary`: an export run ended; new conversations may be in the ai-vault folder |
| `test_fired` | `delivered`, `detail` |
| `error` | `message`, and `cmd` when a command was refused |

`trials`: one batch is outstanding at a time. The app sends it with its own key and answers
`trials_result` once the server has decided: `sent` rows are done, `parked` rows (the server refused
the row itself) are kept and never resent, and an id in neither is offered again. While the server is
unreachable the app keeps the batch and does not answer. A row stays in the helper's database until
it is answered for, so a crash on either side only sends a row twice, and the server dedupes by
`eventId`.

`state` (a field that does not apply is left out):

| Field | Value |
|---|---|
| `features` | What `start` switched on |
| `screenpipe` | With `coach` or `capture`, checked every 8 s: `ok`, `not_installed`, `not_running` (its port 3030 does not answer), `not_reading` (it refuses the helper: its API wants a token, and the helper has none). The app tells the user, with the way to fix it. Left out until the first check |
| `capture` | `state` (`unknown`, `recording`, `degraded`, `stopped`), `detail`, `version`, `phase` |
| `coach` | `level` (`quiet`, `warning`, `alert`), `talkSec` (with a warning or alert), `call`, `arm`, `listening`, `problem` |
| `wristband` | `status` (text), `connected` |
| `voiceId` | `status` (text), `enrolled` |
| `chats` | `summary`, `running`, `lastRun`, `expiredLogins` |
| `trials` | `unsent`, `parked`, `total` |
| `settings` | Every `set` key but `pavlokToken`, which shows as `pavlokTokenSet` |
| `problems` | `source`, `text`, `waiting` (held off by a rate limit: nothing is broken) |

A line that is not a known command is answered with `error` and changes nothing. The app ignores
events and fields it does not know.

## Architecture

One Swift program (`menu-bar-app/*.swift`, built with SwiftPM) running a few workflows, all on
the shared primitives in `Core.swift` — `Log` (levels and a prefix per workflow), `Job`
(recurring work: one run at a time, backoff, schedule and outcome kept across restarts,
problems reported in the state), `ChildProcess` (every program it runs has a deadline and
a SIGKILL fallback), `Scheduler` (one 1 s clock) and `Shutdown` (bounded, logged quit):

```
screenpipe :3030 ──poll──▶ Speaking coach (Coach*.swift) ──▶ Pavlok / sound / toast
                                   │ trial rows
                                   ▼
                     behavior_experiments.sqlite ──`trials`──▶ the app ──▶ recordHabitEvents
ai-vault CLI ──Export job (hourly)──▶ ~/ai-vault-data ◀──Voice      │ `chats`
                                            └──────────────▶ the app ──▶ archiveConversationDocuments
Status job (8 s) ──▶ `state` ──▶ the app's tray and settings
```

Live trial rows are `metadata.measurement = "voiced"`: a turn is a run of voiced segments and
its duration the summed voiced audio (median ~7.5 s). They also carry `gap_duration_sec`, the
wall-clock span of the turn. Historical baseline rows on learner-server were measured
differently.

## Build and run

Building requires macOS 15+ and Xcode (Swift 6). Coaching and capture need screenpipe, which
you install yourself. Chats need the `ai-vault` CLI: `learner-setup --mac-features chats`
(`scripts/mac-tools.ts`) installs it.

```bash
scripts/fetch-voice-id.sh       # sherpa-onnx + Voice ID's model (pinned, SHA-checked; not in git)
scripts/build-helper.sh <dir>   # a release build, packaged as <dir>/LearnerNative.app
```

The Learner app carries that bundle at `Contents/Helpers/LearnerNative.app`; a development build of the
app finds one through `LEARNER_NATIVE_BIN`. To try the helper alone, run
`<dir>/LearnerNative.app/Contents/MacOS/learner-native helper` and type commands as JSON lines.

**Voice ID** (`menu-bar-app/VoiceID.swift`) shows a small pill, "am I
talking?", from the coach's own microphone frames: while Silero hears speech, a 1.5 s window is
embedded every 0.5 s with sherpa-onnx (3D-Speaker CAM++, VoxCeleb, on its own queue) and scored
against a voiceprint enrolled from about 60 s of the owner's speech (saved under
`~/Library/Application Support/Learner Desktop/voice-id/`). The owner's voice versus not; nothing
about other speakers. `scripts/fetch-voice-id.sh` fetches sherpa-onnx v2.0.1 (static, linked into
the binary) and the model from k2-fsa's GitHub releases; licenses in `third_party/sherpa-onnx/NOTICE`.

### Chat export

The Export job runs `ai-vault backup` hourly (and on demand), stopping a run that prints nothing
for 10 minutes; ChatGPT voice transcripts that ai-vault leaves out are filled in (`Voice.swift`).
Then `chats` tells the app to look for changed conversations. `Conversation.swift` reads the exported
files for the voice transcripts and `tool vault-report`; its results are pinned by
`Tests/Fixtures/parity`.

### Bundle identifier

The bundle identifier is still `com.benpollack.ai-aggregator-menubar`: the Bluetooth
permission and the saved Pavlok settings are keyed to it, so renaming it would reset both.

### Owner tools

One-shot maintenance tools are subcommands of the app binary (`menu-bar-app/Tools*.swift`).
They print to the terminal and exit; run them from this repository:

```bash
swift run LearnerDesktop tool start-capture-phase --dry-run   # new experiment phase after a screenpipe update
swift run LearnerDesktop tool growthbook-design               # print the Speaking Coach GrowthBook design
swift run LearnerDesktop tool growthbook-design --apply       # ...or write it over `ssh ovh` (refuses to overwrite)
swift run LearnerDesktop tool vault-report [root]             # ai-vault conversation counts, never text
```

The installed helper answers the same (`/Applications/Learner.app/Contents/Helpers/LearnerNative.app/Contents/MacOS/learner-native tool ...`).

## Tests

`.github/workflows/mac-native.yml` builds the helper and runs the light lane on a clean
GitHub macOS runner, for every pull request that touches this folder; it also packages the helper
and checks that it starts and quits. The runner has no microphone, wristband, screenpipe or logins,
and the medium and heavy lanes are run by hand on a Mac. Every lane prints its test environment: `runner`
(`LEARNER_TEST_ENV=runner`) or `mac`; tests read it as `TestEnvironment.current`.

Everything is Swift (Swift Testing, `swift test`), in three lanes:

```bash
scripts/test.sh light     # fixtures and stand-ins only; under 60 s
scripts/test.sh medium    # real child processes, the built binary, local HTTP stand-ins; 60-180 s
scripts/test.sh heavy     # the live machine (screenpipe, ai-vault); read-only
scripts/test.sh all
```

- **Light** (`Tests/LightTests`) runs in parallel against fixtures, injected clocks and
  in-process fakes. No network, no child processes, no Core ML model, no Bluetooth (the
  helper never starts its radio under test).
- **Medium** (`Tests/MediumTests`) runs one test at a time: fake `ai-vault`
  scripts (including ones that hang and ignore SIGTERM), the real capture scripts in a
  stubbed sandbox, `tool preflight` and the coach poller against `HTTPStandIn` servers,
  and Silero on speech synthesized with `say` (`SpeechModelTests`). Spawned app binaries
  get the sandboxed data folders explicitly (`appEnv()`).
- Light and medium point the data folders at a throwaway directory
  (`LEARNER_DATA_DIR`, `AI_VAULT_DATA`), so they never touch `~/.ai-aggregator` or
  `~/ai-vault-data`. No test waits on a real schedule; each finishes within 2 minutes.
- **Heavy** (`Tests/HeavyTests`, `LEARNER_HEAVY=1`) needs the real world: screenpipe on
  `:3030` (read-only queries), the real export, one ChatGPT read, and with
  `LEARNER_REMOTE_E2E=1` the deployed GrowthBook design over `ssh ovh` (read-only; SQL from
  GrowthBook runs as one read-only statement). It also
  runs the audio benchmark: synthesized speech through screenpipe's speech-to-text
  endpoint into the coach, timing the 30 s warning (it checks that screenpipe stored none of
  it; any row left behind is tagged `learner-heavy-test` and fails the test;
  `LEARNER_HEAVY_AUDIO=0` skips it; the default is one speaking rate, `=full` both). The bundle's
  microphone self-test is skipped during a meeting or on a Bluetooth input. Each suite
  skips, with the reason, when its dependency is missing. The live wristband test needs `LEARNER_HEAVY_PAVLOK=1`.

## screenpipe

Transcription comes from the installed screenpipe desktop app (mediar-ai/screenpipe, tested
with the version in `config/screenpipe-settings.json`). It is not vendored: run the preflight below after each update.

- The helper reads `audio_transcriptions` via `POST http://localhost:3030/raw_sql`.
- **Transcription latency drives warning latency.** screenpipe cannot write a transcription
  until its audio chunk completes, so `audioChunkDuration` sets a floor on how late the
  on-screen warning can fire. When lag is high, several segments land with one write
  `timestamp` and the helper's wall-clock turn timing is distorted — turns merge or split
  wrongly. Every turn records `metadata.ingest_lag_sec_max`; anything above
  `maxTrustedIngestLagSec` (10 s) is tagged `metadata.data_quality = "suspect_ingest_lag"`.
  Filter those out of analysis.
- Settings this experiment depends on are captured in `config/screenpipe-settings.json`.

### Sign-in check

Since 2.7.34 screenpipe will not start recording or its API until someone signs in to a
screenpipe account, unless `SCREENPIPE_SKIP_ONBOARDING=1` is in its environment.
With `capture` on, the helper sets that in launchd's user environment at launch, and relaunches a
screenpipe that started without it (at login it can start first). This replaced the
separate `com.screenpipe.env` LaunchAgent, which macOS switched off in Login Items:
after the 2026-10-11 reboot screenpipe sat signed out and recorded nothing for ten days.

In 2.7.116, Quit does not exit screenpipe while its server is running: it stops capture
and keeps serving saved history ("search-only"). Opening the app again resumes recording.
`scripts/stop-capture.sh` and `scripts/start-capture.sh` stop and resume it for good or for a while; quit
the Learner app or switch its capture feature off first, or the helper starts the audio again.

### Version pinning and the preflight check

screenpipe is the experiment's measuring instrument. Changing it mid-phase makes any shift
in turn counts or durations impossible to attribute to the intervention, so:

- **Auto-update cannot be turned off.** screenpipe pushes a remote control policy
  (`settings.remoteControlPolicy.autoUpdate.forceEnabled = true`) that re-enables it on
  every launch and greys out the toggle. Setting `autoUpdate: false` in `store.bin` is
  reverted within seconds. So the guard is detection, not prevention: the preflight pins
  both the app and engine versions and fails when either moves.
- **Every turn records `metadata.screenpipe_version`**, read from `/health` by the helper. An
  instrument change therefore shows up as a column you can segment on rather than as an
  invisible confound.
- **Treat a version change as a phase boundary** in GrowthBook: end the phase, upgrade,
  re-run the preflight, start the next phase. Analyses should not span versions.

Run the preflight before a session that matters:

```bash
swift run LearnerDesktop tool preflight
```

It compares the live `~/.screenpipe/store.bin` against `config/screenpipe-settings.json` and
checks that `/raw_sql` still returns the columns the helper polls. It exists because
`TranscriptionMode::Batch` is screenpipe's `#[default]`: a settings reset, migration or
reinstall silently reintroduces up to two minutes of deferred transcription — which is what
corrupted the 2026-09-08 data — and nothing errors when it happens. Exit codes: `0` fine,
`1` drift, `2` screenpipe unreachable.

When a settings change is deliberate, re-capture the expectations so it lands in git:

```bash
swift run LearnerDesktop tool preflight   # shows exactly what drifted
# ...then update config/screenpipe-settings.json and commit it
```

**Note:** screenpipe rewrites `store.bin` from memory while it is running, so editing that
file with the app up does not stick. Stop screenpipe first, or change the setting in its UI.

## Experiment design

Four arms, assigned per session (`treatment_arm`): `baseline`, `caw_audio`, `pavlok_shock`,
`haptic_vibe`. **The visual toast shows in every arm, including `baseline`.** The arms differ
only in the stimulus added on top of it, so the experiment measures what audio, shock or
vibration adds over the visual cue — and the coach keeps working in every meeting. Each
toast is recorded in `metadata.interventions[]` with `modality: "toast"`.

- Warning at 30 s, hard stop at 60 s.
- `breached_30s` / `breached_60s` are strict (`> 30`, `> 60`).
- A turn of 5–30 s (a clean yield) earns a reward vibration only in the wristband arms;
  `was_rewarded` records whether one was actually delivered.
- `warning_fired_at` / `shock_fired_at` hold the streak length when the stimulus actually
  fired, not the threshold constant.
- `latency_to_yield_sec` is the time from the warning firing to the speaker yielding. This is
  the primary behavioural outcome.
- `metadata.interventions[]` records every stimulus attempt with the modality and whether the
  device or sound **confirmed** delivery, so a failed dispatch is distinguishable from a
  delivered one. `metadata.intervention_confirmed` summarises it.

Synthetic data never reaches production metrics: simulated turns are written with
`call_category = 'demo'` and `metadata.simulated = true`, which the server filters out.

## Data notes

- `Past Call Transcripts/` and `data/` are gitignored: they would hold real meeting
  transcripts. Nothing in them is used by the app.
- The helper's data lives in `~/.ai-aggregator` (logs, job state, the trial database); ai-vault's export in `~/ai-vault-data`.

### Manual Pavlok Bluetooth test

In the Learner app, scan for the wristband and use its test buttons (`scan_wristband`, `test_fire`).
From a terminal, with the app quit (one program holds the Bluetooth connection), run
`/Applications/Learner.app/Contents/Helpers/LearnerNative.app/Contents/MacOS/learner-native --pavlok-test-fire <vibe|beep|zap> [intensity]`.
The test intensity does not change the automatic 30s/60s coaching levels.

Each run sends one pulse over direct Bluetooth, waits for the selected
characteristic and its write acknowledgement, and prints the result.
Cloud backup is excluded from manual connection tests. An acknowledgement means
the device accepted the command; it does not measure the physical sensation.
For Pavlok 2/3, beep uses the same intensity field as vibration, as implemented
in [PyPav2](https://github.com/ztrayl3/PyPav2/blob/master/PyPav2.py).

If Bluetooth is not ready, charge/wake the band and scan again. For Pavlok 3, USB-C power turns it on automatically. Temporarily
disconnecting its phone Bluetooth connection can help isolate connection issues.

Validation: `scripts/test.sh light` (the Pavlok suites) executes
the production packet encoders. The opt-in live test
in `Tests/HeavyTests` (Pavlok live suite) sends one 25% vibration and requires
a Bluetooth acknowledgement; it never tests zap automatically.

Pavlok requests and results are also persisted in the existing `habit_events`
behavior database as `habit_type=pavlok_intervention`, sent like every
trial row. Metadata links lifecycle records with `operation_id` and includes
modality, requested percentage, phase, result/error, device identity, battery,
transport, elapsed time, and explicit `device_acknowledged`. Manual tests use
`manual_test=true` and `treatment_arm=manual_test`; they are excluded from the
speaking-trial count. Raw diagnostic output remains in
`~/.ai-aggregator/logs/menubar.log`. A cloud HTTP success is never marked as a
Bluetooth device acknowledgement.

The helper owns the persistent Bluetooth connection. `keepConnected` is independent of automatic
wearable feedback (`wristband`); it can stay on while automatic coaching stimuli are off. The
helper remembers the last connected band, reconnects after link loss, and retains the link between
manual tests.
