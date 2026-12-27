# The macOS helper: notes for agents

- **What it is:** the Swift helper the one Learner app (`apps/web/src-tauri`) starts on macOS. The app owns pairing,
  the device key, uploads, the tray and settings; nothing here talks to learner-server. The two sides
  share only the protocol in [README.md](README.md#the-helper-protocol): change that text first.
- **Workflow:** the repository's own ([docs/checks.md](../../docs/checks.md)). It builds only on macOS:
  `.github/workflows/mac-native.yml` builds it and runs the light and medium lanes on a GitHub runner.
- **This repository is public:**
  - Never commit secrets, logins, personal data or real names.
  - Never print any of them in test output, because Actions logs and artifacts are public too.
- **Test environment:**
  - `LEARNER_TEST_ENV=runner` on CI (`TestEnvironment.current` in tests); otherwise the owner's Mac.
  - A test that needs the owner's live machine must skip on the runner and name the reason.
