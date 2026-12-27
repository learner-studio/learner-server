#!/usr/bin/env bash
# Builds the installable app: Learner.app and a .dmg on macOS, a .deb on Linux, under
# apps/app/src-tauri/target/[<triple>/]release/bundle.
#
#   [LEARNER_SETUP_BIN=/path/to/learner-setup] apps/app/scripts/bundle.sh [tauri build args]
#
# With LEARNER_SETUP_BIN the setup tool is bundled beside the app's executable (as
# `learner-setup`, where the app looks for it); without it the bundle has none.
# For another architecture pass `--target <triple>` first, with a setup tool built for it.
set -euo pipefail
cd "$(dirname "$0")/../src-tauri"
config='{}'
if [[ -n "${LEARNER_SETUP_BIN:-}" ]]; then
  triple="$(rustc -vV | sed -n 's/^host: //p')"
  [[ "${1:-}" == --target ]] && triple="$2"
  mkdir -p binaries
  install -m 755 "$LEARNER_SETUP_BIN" "binaries/learner-setup-$triple"
  config='{"bundle":{"externalBin":["binaries/learner-setup"]}}'
fi
exec bunx @tauri-apps/cli@2.13.1 build --config "$config" "$@"
