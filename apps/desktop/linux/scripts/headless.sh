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
# One daemon only: a second (`--start`) can race the first for the bus name and serve an
# empty keyring with no default collection.
eval "$(printf 'learner-headless' | gnome-keyring-daemon --daemonize --unlock --components=secrets)"
export GNOME_KEYRING_CONTROL
# Ready when the Secret Service on this bus names the unlocked login collection as default.
for _ in $(seq 100); do
  gdbus call --session --dest org.freedesktop.secrets --object-path /org/freedesktop/secrets \
    --method org.freedesktop.Secret.Service.ReadAlias default 2>/dev/null | grep -q collection/login && break
  sleep 0.1
done
gdbus call --session --dest org.freedesktop.secrets --object-path /org/freedesktop/secrets \
  --method org.freedesktop.Secret.Service.ReadAlias default 2>/dev/null | grep -q collection/login \
  || { echo "headless.sh: the Secret Service has no unlocked login keyring after 10 s" >&2; exit 4; }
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
