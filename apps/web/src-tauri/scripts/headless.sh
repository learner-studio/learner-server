#!/usr/bin/env bash
# Runs a command the way a Linux desktop session would host Learner Desktop, with no
# display: a private D-Bus session, an unlocked throwaway gnome-keyring (the Secret
# Service the app keeps its device key in) and a virtual X display.
#
#   apps/web/src-tauri/scripts/headless.sh <command> [args...]
#
# Use a throwaway HOME (the keyring lives under it): HOME=$(mktemp -d) headless.sh ...
# The e2e runner wraps tauri-driver in it; the app it starts inherits the session.
set -euo pipefail
if [[ -z "${LEARNER_HEADLESS_INNER:-}" ]]; then
  # A session bus with no service directories: nothing is D-Bus-activated, so no second
  # keyring daemon can be started on demand and take the Secret Service name from ours.
  conf="$(mktemp)"
  cat > "$conf" <<'XML'
<!DOCTYPE busconfig PUBLIC "-//freedesktop//DTD D-Bus Bus Configuration 1.0//EN"
 "http://www.freedesktop.org/standards/dbus/1.0/busconfig.dtd">
<busconfig>
  <type>session</type>
  <listen>unix:tmpdir=/tmp</listen>
  <auth>EXTERNAL</auth>
  <policy context="default">
    <allow send_destination="*" eavesdrop="true"/>
    <allow eavesdrop="true"/>
    <allow own="*"/>
  </policy>
</busconfig>
XML
  exec env LEARNER_HEADLESS_INNER="$conf" dbus-run-session --config-file="$conf" -- "$0" "$@"
fi
rm -f "$LEARNER_HEADLESS_INNER"   # the bus has read its config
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
# Ready when our daemon owns the Secret Service name (asked without activating anything)
# and names the unlocked login collection as default.
ready() {
  gdbus call --session --dest org.freedesktop.DBus --object-path /org/freedesktop/DBus \
    --method org.freedesktop.DBus.NameHasOwner org.freedesktop.secrets 2>/dev/null | grep -q true &&
  gdbus call --session --dest org.freedesktop.secrets --object-path /org/freedesktop/secrets \
    --method org.freedesktop.Secret.Service.ReadAlias default 2>/dev/null | grep -q collection/login
}
for _ in $(seq 300); do ready && break; sleep 0.1; done
ready || { echo "headless.sh: the Secret Service has no unlocked login keyring after 30 s" >&2; exit 4; }
# This session's daemon (it daemonizes out of the process group), told by its runtime folder.
keyring_pid() {
  for pid in $(pgrep -x gnome-keyring-d); do
    tr '\0' '\n' < "/proc/$pid/environ" 2>/dev/null | grep -qx "XDG_RUNTIME_DIR=$XDG_RUNTIME_DIR" && echo "$pid"
  done
}
# A test runner may freeze it (kill -STOP) to hold the app at a Secret Service write.
export LEARNER_KEYRING_PID="$(keyring_pid)"
echo "headless.sh: keyring daemon pid $LEARNER_KEYRING_PID" >&2
stop_keyring() {
  for pid in $(keyring_pid); do kill -CONT "$pid"; kill "$pid"; done
  rm -rf "$XDG_RUNTIME_DIR"
}
trap stop_keyring EXIT
trap 'exit 143' TERM
trap 'exit 130' INT
xvfb-run -a -s "-screen 0 1280x800x24" "$@"
