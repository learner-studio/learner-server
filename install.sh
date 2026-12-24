#!/bin/sh
# The guided Learner setup: ./install.sh (questions), or ./install.sh --help for a flag per answer.
# This part only makes sure the pinned Bun is here; the setup itself is scripts/setup.ts.
set -eu
cd "$(dirname "$0")"
want=$(sed -n 's/.*"packageManager": "bun@\([0-9.]*\)".*/\1/p' package.json)
# True for the pinned version or a newer one.
new_enough() { have=$("$1" --version 2>/dev/null) && [ "$(printf '%s\n%s\n' "$want" "$have" | sort -t. -k1,1n -k2,2n -k3,3n | head -n 1)" = "$want" ]; }

if ! new_enough bun; then
  if new_enough "$HOME/.bun/bin/bun"; then PATH="$HOME/.bun/bin:$PATH"
  else
    yes=''
    for arg in "$@"; do case "$arg" in
      --check) echo "  MISSING  Bun $want (everything else needs it)"; exit 1 ;;
      --dry-run) echo "  would do install Bun $want in ~/.bun with bun.sh's own installer; the other steps can be listed once it is here"; exit 0 ;;
      --yes) yes=1 ;;
    esac; done
    for tool in curl unzip bash; do command -v "$tool" >/dev/null || { echo "install.sh: Bun's installer needs $tool: install it first" >&2; exit 1; }; done
    if [ -z "$yes" ]; then
      [ -t 0 ] || { echo "install.sh: Bun $want is missing: pass --yes to install it in ~/.bun" >&2; exit 1; }
      printf 'Learner needs Bun %s. Install it in ~/.bun with the installer from https://bun.sh? [y/N] ' "$want"
      read -r answer
      case "$answer" in y|Y|yes) ;; *) exit 1 ;; esac
    fi
    script=$(mktemp)
    trap 'rm -f "$script"' EXIT
    curl -fsSL https://bun.sh/install -o "$script"
    bash "$script" "bun-v$want"
    rm -f "$script"
    PATH="$HOME/.bun/bin:$PATH"
    new_enough bun || { echo "install.sh: Bun $want did not install" >&2; exit 1; }
  fi
  export PATH
fi
exec bun scripts/setup.ts "$@"
