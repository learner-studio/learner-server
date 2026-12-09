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
# A runtime folder of this session's own: its keyring daemon's control socket lives there,
# so a daemon of another session (or a killed one's stale socket) on the same HOME is never
# picked up instead of this session's.
XDG_RUNTIME_DIR="$(mktemp -d)"
export XDG_RUNTIME_DIR
# A fixed password unlocks (and on first use creates) the login keyring without a prompt;
# the keyring is throwaway, under the given HOME, so the password guards nothing.
eval "$(printf 'learner-headless' | gnome-keyring-daemon --unlock --components=secrets)"
eval "$(gnome-keyring-daemon --start --components=secrets)"
export GNOME_KEYRING_CONTROL
# This session's daemon (it daemonizes out of the process group): stopped when the session ends.
stop_keyring() {
  for pid in $(pgrep -x gnome-keyring-d); do
    tr '\0' '\n' < "/proc/$pid/environ" 2>/dev/null | grep -qx "XDG_RUNTIME_DIR=$XDG_RUNTIME_DIR" && kill "$pid"
  done
  rm -rf "$XDG_RUNTIME_DIR"
}
trap stop_keyring EXIT
trap 'exit 143' TERM
trap 'exit 130' INT
xvfb-run -a -s "-screen 0 1280x800x24" "$@"
