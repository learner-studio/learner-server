#!/usr/bin/env bash
# Installs Learner.app from a .dmg into a scratch folder on a Mac and checks what a launch
# shows without a server: it stays up, keeps its files in Application Support, lets no
# second copy run, reads a device key from the Keychain, and has its setup tool beside it.
#
#   apps/app/scripts/smoke-mac.sh <Learner.dmg> <output folder>
#
# For a throwaway machine (CI): it uses the user's real Application Support and Keychain.
set -euo pipefail
dmg="$1" out="$2"
mkdir -p "$out"
work="$(mktemp -d)"
fail() { echo "FAIL $*" >&2; cat "$out/app.log" >&2 || true; exit 1; }
pass() { echo "PASS $*"; }

hdiutil attach "$dmg" -nobrowse -readonly -mountpoint "$work/dmg" >/dev/null
cp -R "$work/dmg/Learner.app" "$work/"
hdiutil detach "$work/dmg" >/dev/null
app="$work/Learner.app" bin="$work/Learner.app/Contents/MacOS/learner-desktop"
codesign --verify --deep --strict "$app" || fail "the bundle's (ad-hoc) signature"
[[ -x "$app/Contents/MacOS/learner-setup" ]] || fail "learner-setup is not beside the executable"
pass "the disk image holds a sealed app with learner-setup beside its executable"

"$bin" >"$out/app.log" 2>&1 &
pid=$!
trap 'kill $pid 2>/dev/null || true' EXIT
sleep 10
kill -0 $pid 2>/dev/null || fail "the app did not stay up"
screencapture -x "$out/screen.png" || true
files="$HOME/Library/Application Support/Learner"
[[ -e "$files/app.lock" ]] || fail "no files in $files"
pass "the app runs and keeps its files in Application Support/Learner"

code=0; "$bin" >/dev/null 2>&1 || code=$?
[[ $code == 3 ]] || fail "a second copy exited $code, not 3"
pass "a second copy exits 3"

id="smoke-$$"
security add-generic-password -s learner-server -a "$id" -w smoke-key -T "$bin"
[[ "$("$bin" key "$id")" == smoke-key ]] || fail "the key command does not read the Keychain"
security delete-generic-password -s learner-server -a "$id" >/dev/null
pass "learner-desktop key reads the Keychain"

kill -0 $pid 2>/dev/null || fail "the app went down during the checks"
