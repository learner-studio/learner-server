# Mac release

GitHub compiles the Mac app and signs it ad hoc, because it holds no certificate. A Mac that downloads such an app refuses to open it until its owner allows it in System Settings. To end that, the owner's Mac signs the app with a Developer ID and has Apple notarize it. The scripts are in `scripts/mac`:

| Command | What it does |
|---|---|
| `bun run sign:mac [app]` | Signs an app from the inside out and checks it (`sign.ts`) |
| `bun run notarize:mac <disk image>` | Sends a signed disk image to Apple and attaches the answer (`notarize.ts`) |
| `bun run release:mac <run> [--rc]` | Takes the app from a GitHub run, signs it, notarizes it and makes its disk image (`release.ts`) |
| `bun run rc:refresh` | Builds, signs and installs the release candidate in one go (`rc-refresh.ts`) |

Nothing here uploads a release. The downloads on GitHub still come from `.github/workflows/release.yml`.

## Supported Macs

Apple silicon with macOS 15 or later. The app, the setup tool and the helper are arm64 only. Intel Macs are not supported.

## Before the first build

- Xcode command line tools, Bun, and `gh` signed in to the repository.
- A `Developer ID Application` certificate in the login keychain. The first signing may ask to use the key: click **Always Allow**.
- Three values in the environment of the shell that runs the commands. The repository holds none of them:

  | Variable | What it is |
  |---|---|
  | `APPLE_TEAM_ID` | Your Apple team, ten letters and digits. Every signature is checked against it |
  | `APPLE_SIGNING_IDENTITY` | Only with several Developer ID certificates for that team: part of the name of the one to use |
  | `LEARNER_NOTARY_PROFILE` | The name of your notary sign-in in the keychain, below |

- The notary sign-in, made once. The command asks for your Apple ID and an [app-specific password](https://support.apple.com/102654), which nobody else sees:

  ```sh
  xcrun notarytool store-credentials "$LEARNER_NOTARY_PROFILE" --team-id "$APPLE_TEAM_ID"
  ```

`APPLE_ID` and `APPLE_PASSWORD`, which `apps/web/src-tauri/scripts/bundle.sh` names, are for Tauri's own notarizing during a build. These scripts do not read them.

## Build and sign

GitHub builds; the Mac signs. Give `release:mac` the number of the run, from the run's address:

```sh
bun run release:mac 123456789 --rc
```

The result is `.deploy/mac/Learner-RC-<version>-<commit>.dmg`. The steps, which stop at the first that fails:

1. The run must be a successful one of the right workflow, and the zipped app in its artifact must match the checksum and the commit in its `manifest.json`. The app is copied out of that disk image, which GitHub signed ad hoc.
2. `privacy.ts` fails if the app holds the builder's name, account, email address, home folder or project folder.
3. `sign.ts` signs with the hardened runtime and a timestamp, from the inside out, because each signature seals what is below it:
   1. the helper, `Contents/Helpers/LearnerNative.app`, with `microphone.entitlements`;
   2. the setup tool, `Contents/MacOS/learner-setup`, with `setup.entitlements`;
   3. the app, with `microphone.entitlements`.

   It then runs the signed setup tool, so one that the hardened runtime stops fails here.
4. Apple notarizes the app, then the disk image made from it.

The setup tool is compiled by Bun and has one entitlement, `com.apple.security.cs.allow-jit`: without it Bun's JavaScript engine does not run under the hardened runtime. The helper listens on the microphone, which the hardened runtime only allows with `com.apple.security.device.audio-input`. The app has the same right because macOS holds it responsible for the helper it starts.

To sign an app built on this Mac instead (`apps/web/src-tauri/scripts/bundle.sh`), run `bun run sign:mac`, or `LEARNER_CHANNEL=rc bun run sign:mac` for the candidate. Add `--ad-hoc` to try the steps with no certificate; `release:mac` takes `--dry-run` for the same, and skips Apple.

## Check it

```sh
bun run test -- scripts/mac/mac.test.ts          # the order, the refusals and the privacy check; runs anywhere
bun scripts/mac/privacy.ts "/Applications/Learner RC.app"
codesign --verify --deep --strict "/Applications/Learner RC.app"
spctl -a -vv "/Applications/Learner RC.app"      # must say: source=Notarized Developer ID
```

## Notarize

`release:mac` does this itself. For a disk image that was signed another way:

```sh
bun run notarize:mac path/to/Learner.dmg
```

This uploads the disk image to Apple, waits for the answer and attaches it. Without the profile it stops and says so. If Apple refuses, `xcrun notarytool log <submission id> --keychain-profile "$LEARNER_NOTARY_PROFILE"` gives the reasons.

## Dev and release candidate

One Mac runs two copies of Learner at once, with one hook for both:

| | Dev | Release candidate |
|---|---|---|
| Start it with | The app run from the checkout, with hot reload | The app, `Learner RC` |
| Server | The owner's real server | A throwaway server with blank data |
| Files | `~/Library/Application Support/Learner` | `~/Library/Application Support/Learner RC`, empty at first |
| Key-store entry | `learner-server` | `learner-server-rc` |
| Identifier | `studio.learner.desktop` | `studio.learner.desktop.rc` |

The release candidate starts unpaired. It refuses to start on any folder but its own, whatever `LEARNER_CONFIG_DIR` or a link say, so it can never read or write the pairing of the app in daily use. The one switch is `LEARNER_CHANNEL=rc` (`scripts/release/channel.ts`), which adds `apps/web/src-tauri/tauri.rc.conf.json` to the build.

### Cut a release candidate

One command builds the newest `main`, signs it and puts it in Applications:

```sh
bun run rc:refresh
```

Run it from a checkout that is on the newest `origin/main`; it refuses any other commit. It starts `.github/workflows/rc.yml`, and GitHub compiles the app, so expect to wait. Then the command signs and notarizes it, quits Learner RC, replaces it and opens it again in the background. It never touches Learner itself, its files or its key-store entry. If the installed copy already comes from that commit, it says so and stops. The commit is in the app, in `Contents/Resources/build-commit`.

- `--empty` also removes the release candidate's files, its key-store entries and the hook's file for it, so it starts as for a new person. If the installed copy is already current, it only does that.
- `--no-install` stops at the notarized disk image in `.deploy/mac`. The file name ends in the commit.

If signing fails, there is no need to build again. The error gives the command that repeats it, `bun run release:mac <run> --rc`. Open the disk image it makes and drag **Learner RC** to Applications.

Without `--rc`, `release:mac` refuses such a run, so a release candidate cannot become a release by mistake.

### Empty the release candidate's data

`bun run rc:refresh --empty` does this. By hand, quit Learner RC first. This touches only its own folder, entries and hook file:

```sh
rm -r "$HOME/Library/Application Support/Learner RC"
security delete-generic-password -s learner-server-rc
security delete-generic-password -s learner-server-pairing-rc
rm -f "$HOME/.claude/learning-hook-rc.json"
```

It never removes `Learner`, `learner-server`, `learner-server-pairing` or `learning-hook.json`, which are the app's in daily use. The names come from `scripts/release/channel.ts`.

It starts unpaired the next time. The device it was paired as stays on the throwaway server until that server is thrown away. The coach's settings belong to the helper, which both apps share, and are not removed.

### Which app a chat's hook uses

This part belongs to the hook (`clients/hook/src/target.ts`); its `README.md` is the reference.

Every chat's hook uses dev, the server in `~/.claude/learning-hook.json`, until something says otherwise, so the owner's chats need no set-up. Each chat can have its own Learner:

- `bun run hook:target rc --session <id>` sends one chat to the release candidate, before or while a test chat works. The ID is the Claude Code session or the Codex thread. `dev` in place of `rc` takes it back.
- `bun run hook:target rc` changes every chat with no choice of its own, and `bun run hook:target dev` takes that back. Avoid it while the owner's chats are open.
- `bun run hook:target status` lists the choices.

The hook looks in this order at each call: `LEARNER_HOOK_TARGET`, the chat's own choice, the choice for every chat, then dev. For `rc` it reads only `~/.claude/learning-hook-rc.json`. A choice that cannot be read, or `rc` without that file, stops the call, so a test chat never lands on the real data by mistake.

## When something goes wrong

| What you see | What to do |
|---|---|
| “Set APPLE_TEAM_ID first” | Export the values in [Before the first build](#before-the-first-build) |
| `codesign` fails or waits | macOS may be asking to use the signing key: run it again and click **Always Allow** |
| Apple did not accept it | Run the `notarytool log` command the script prints |
| `learner-setup --help failed` after signing | The hardened runtime stopped the setup tool. See `scripts/mac/setup.entitlements` |
| “macOS does not see … as notarized” | The disk image was made with `--dry-run`, or Apple's answer is not attached. Run `release:mac` again |
