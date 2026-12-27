#!/usr/bin/env bash
#
# stop-capture.sh — clean shutdown of screenpipe's capture.
#
# Why this exists: `pkill` is not enough.
#   * screenpipe (LaunchAgent, RunAtLoad)  -> restarts at next login
#   * screenpipe's Tauri ExitRequested handler calls api.prevent_exit(), so closing
#     its windows never quits the process.
#
# First quit the Learner app, or switch its screen capture feature off: while that runs, its
# helper sees the audio devices gone and starts them again.
#
# Usage:
#   ./scripts/stop-capture.sh                  # stop it for this boot
#   ./scripts/stop-capture.sh --persist        # ...and keep it off across reboot/login
#
set -uo pipefail

DOMAIN="gui/$(id -u)"

LABEL_SCREENPIPE="screenpipe"

PERSIST=0

for arg in "$@"; do
  case "$arg" in
    --persist)          PERSIST=1 ;;
    -h|--help)          sed -n '2,17p' "$0"; exit 0 ;;
    *) echo "unknown option: $arg (try --help)" >&2; exit 2 ;;
  esac
done

say() { printf '\n\033[1m==> %s\033[0m\n' "$*"; }
info() { printf '    %s\n' "$*"; }
warn() { printf '    \033[33m! %s\033[0m\n' "$*"; }

# "on" if screenpipe's API reports any active capture, "off" if it reports none,
# "unknown" if the API does not answer.
capture_state() {
  local health audio frames
  health="$(curl -s --max-time 3 http://127.0.0.1:3030/health 2>/dev/null)"
  if ! printf '%s' "$health" | plutil -convert json -o /dev/null - 2>/dev/null; then echo unknown; return; fi
  audio="$(printf '%s' "$health" | plutil -extract capture_status.active_audio_devices raw -o - - 2>/dev/null)"
  frames="$(printf '%s' "$health" | plutil -extract frame_status raw -o - - 2>/dev/null)"
  if [ "${audio:-0}" -gt 0 ] 2>/dev/null || [ "$frames" = ok ]; then echo on; else echo off; fi
}

# bootout removes the job from the launchd domain. Exit 3 = "No such process" (already gone) = fine.
stop_agent() {
  local label="$1"
  if launchctl print "${DOMAIN}/${label}" >/dev/null 2>&1; then
    launchctl bootout "${DOMAIN}/${label}" 2>/dev/null
    local rc=$?
    if [ $rc -eq 0 ] || [ $rc -eq 3 ]; then
      info "booted out ${label}"
    else
      warn "bootout ${label} returned ${rc}"
    fi
  else
    info "${label} not loaded"
  fi
  if [ "$PERSIST" -eq 1 ]; then
    # `disable` is persisted in /var/db/com.apple.xpc.launchd/disabled.<uid>.plist and
    # survives reboot, so launchd will NOT re-bootstrap the plist at next login.
    # start-capture.sh reverses this with `launchctl enable`.
    launchctl disable "${DOMAIN}/${label}" 2>/dev/null && info "disabled ${label} (persists across reboot)"
  fi
}

########################################################################
# screenpipe — stop capture over the API; quit and escalate only if that fails
#    screenpipe installs NO SIGTERM handler, so a bare SIGTERM skips
#    process_exit::run_blocking_pre_exit_teardown and can leave the 6 GB
#    db.sqlite mid-write. Pause capture over the local API first. If that stops
#    it, leave the process be: with a capture session active, Quit pops "Quit
#    screenpipe? All recording will stop" and waits for a click, and since
#    2.7.116 it does not exit anyway (it stays up serving saved history). Only
#    when capture is still on, or the API cannot say, send a real quit
#    (routed through applicationShouldTerminate -> quit teardown).
########################################################################
say "Stopping screenpipe"

if curl -s --max-time 2 http://127.0.0.1:3030/health >/dev/null 2>&1; then
  info "pausing capture via local API"
  curl -s --max-time 3 -X POST http://127.0.0.1:3030/audio/stop >/dev/null 2>&1 || true
  for mid in $(curl -s --max-time 3 http://127.0.0.1:3030/vision/list 2>/dev/null \
               | grep -oE '"id"[[:space:]]*:[[:space:]]*[0-9]+' | grep -oE '[0-9]+$'); do
    curl -s --max-time 3 -X POST http://127.0.0.1:3030/vision/device/stop \
      -H 'Content-Type: application/json' -d "{\"monitor_id\": ${mid}}" >/dev/null 2>&1 || true
  done
  sleep 2
else
  info "local API on :3030 not responding (screenpipe may already be down)"
fi

quit_sent=0
if pgrep -f "screenpipe.app/Contents/MacOS/screenpipe-app" >/dev/null 2>&1; then
  if [ "$(capture_state)" = "off" ]; then
    info "capture stopped over the API; screenpipe stays up serving saved history (no Quit, so no dialog)"
    info "(./scripts/start-capture.sh resumes recording)"
  else
    info "sending quit (runs pre-exit teardown; confirm the dialog if one appears)"
    osascript -e 'tell application "screenpipe" to quit' >/dev/null 2>&1 || true
    quit_sent=1
    for _ in $(seq 1 30); do
      pgrep -f "screenpipe.app/Contents/MacOS/screenpipe-app" >/dev/null 2>&1 || break
      sleep 1
    done
  fi
fi

# Since 2.7.116 a Quit while the server runs does not exit: capture stops and the
# process stays to serve saved history ("search-only"). That is stopped as far as
# this script is concerned, so it is left alone. Signals are only for a quit that
# did not take: capture still on, or an API that cannot say.
if ! pgrep -f "screenpipe.app/Contents/MacOS/screenpipe-app" >/dev/null 2>&1; then
  info "screenpipe-app is stopped"
elif [ "$quit_sent" -eq 1 ]; then
  state="$(capture_state)"
  if [ "$state" = "off" ]; then
    info "screenpipe stayed open in search-only mode: capture is off, it only serves saved history"
    info "(it exits at logout; opening it, or ./scripts/start-capture.sh, resumes recording)"
  else
    warn "still running after 30s with capture ${state} — escalating to SIGTERM"
    pkill -TERM -f "screenpipe.app/Contents/MacOS/screenpipe-app" 2>/dev/null
    sleep 5
    pkill -KILL -f "screenpipe.app/Contents/MacOS/screenpipe-app" 2>/dev/null && warn "SIGKILLed screenpipe-app"
  fi
fi

# The Tauri autostart plugin (tauri-plugin-autostart, MacosLauncher::LaunchAgent)
# rewrites ~/Library/LaunchAgents/screenpipe.plist on every launch while
# ~/.screenpipe/store.bin has "autoStartEnabled": true. Booting the job out only
# helps for this boot; --persist adds the launchd disable that survives login.
stop_agent "$LABEL_SCREENPIPE"

# Sidecar CLI, if one was started outside the app bundle.
pkill -f "${HOME}/.screenpipe/cli/.*/screenpipe" 2>/dev/null && info "killed screenpipe sidecar CLI"

if [ "$PERSIST" -eq 0 ]; then
  warn "screenpipe will start again at next login (screenpipe.plist RunAtLoad=true)."
  warn "Re-run with --persist, or untick 'start on login' in screenpipe settings."
fi

########################################################################
# Report
########################################################################
say "Final state"
launchctl list | grep -E "screenpipe" || info "no screenpipe launchd job loaded"
echo
info "screenpipe-mcp node processes are MCP servers owned by Claude Desktop / Claude Code."
info "They hold no capture state; quit those clients if you want them gone."
echo
info "Start it again with: ./scripts/start-capture.sh"
