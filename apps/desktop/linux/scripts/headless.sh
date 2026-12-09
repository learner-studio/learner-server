#!/usr/bin/env bash
# Runs a command the way a Linux desktop session would host Learner Desktop, with no
# display: a private D-Bus session, an unlocked throwaway gnome-keyring (the Secret
# Service the app keeps its device key in) and a virtual X display.
#
#   linux/scripts/headless.sh <command> [args...]
#
# Use a throwaway HOME (the keyring lives under it): HOME=$(mktemp -d) headless.sh ...
# The e2e runner wraps tauri-driver in it; the app it starts inherits the session.
set -euo pipefail
if [[ -z "${LEARNER_HEADLESS_INNER:-}" ]]; then
  exec env LEARNER_HEADLESS_INNER=1 dbus-run-session -- "$0" "$@"
fi
mkdir -p "$HOME/.local/share/keyrings"
# A fixed password unlocks (and on first use creates) the login keyring without a prompt;
# the keyring is throwaway, under the given HOME, so the password guards nothing.
eval "$(printf 'learner-headless' | gnome-keyring-daemon --unlock --components=secrets)"
eval "$(gnome-keyring-daemon --start --components=secrets)"
export GNOME_KEYRING_CONTROL
exec xvfb-run -a -s "-screen 0 1280x800x24" "$@"
