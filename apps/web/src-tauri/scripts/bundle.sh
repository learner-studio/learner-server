#!/usr/bin/env bash
# Builds the installable app: Learner.app and a .dmg on macOS, a .deb on Linux, under
# apps/web/src-tauri/target/[<triple>/]release/bundle.
#
#   [LEARNER_SETUP_BIN=/path/to/learner-setup] [LEARNER_NATIVE_APP=/path/to/LearnerNative.app] \
#     apps/web/src-tauri/scripts/bundle.sh [tauri build args]
#
# With LEARNER_SETUP_BIN the setup tool is bundled beside the app's executable (as
# `learner-setup`, where the app looks for it); without it the bundle has none.
# LEARNER_NATIVE_APP (macOS; built by apps/desktop/scripts/build-helper.sh) goes to
# Contents/Helpers the same way.
# macOS signing: the bundle is signed ad hoc (`signingIdentity: "-"`), so a downloaded copy is
# stopped by Gatekeeper until the user allows it in System Settings, and after an update the
# Keychain may ask before the new build reads the device key. Ending both needs an Apple
# Developer ID: APPLE_SIGNING_IDENTITY (or APPLE_CERTIFICATE and APPLE_CERTIFICATE_PASSWORD on
# CI) to sign, and APPLE_ID, APPLE_PASSWORD and APPLE_TEAM_ID to notarize; the Tauri CLI reads
# them from the environment.
#
# LEARNER_CHANNEL=rc builds the release candidate, "Learner RC", a separate app with its own
# identifier, key-store entry and files (tauri.rc.conf.json, src/channel.rs).
#
# For another architecture pass `--target <triple>` first, with a setup tool built for it.
set -euo pipefail
cd "$(dirname "$0")/.."
bun run --cwd .. build
parts=()
if [[ -n "${LEARNER_SETUP_BIN:-}" ]]; then
  triple="$(rustc -vV | sed -n 's/^host: //p')"
  [[ "${1:-}" == --target ]] && triple="$2"
  mkdir -p binaries
  install -m 755 "$LEARNER_SETUP_BIN" "binaries/learner-setup-$triple"
  parts+=('"externalBin":["binaries/learner-setup"]')
fi
if [[ -n "${LEARNER_NATIVE_APP:-}" ]]; then
  parts+=("\"macOS\":{\"files\":{\"Helpers/LearnerNative.app\":\"$LEARNER_NATIVE_APP\"}}")
fi
channel=()
if [[ -n "${LEARNER_CHANNEL:-}" ]]; then
  [[ "$LEARNER_CHANNEL" == rc ]] || { echo "LEARNER_CHANNEL can only be rc, not $LEARNER_CHANNEL." >&2; exit 2; }
  channel=(--config tauri.rc.conf.json)
fi
exec bunx @tauri-apps/cli@2.13.1 build --config "{\"bundle\":{$(IFS=,; echo "${parts[*]-}")}}" ${channel[@]+"${channel[@]}"} "$@"
