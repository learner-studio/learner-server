#!/usr/bin/env bash
# Builds the Hindsight runtime learner-hindsight runs, from this directory tree alone (a checkout or a release):
#   vendor/hindsight (the source) + deploy/hindsight/requirements.lock (every dependency, pinned).
# Output: /opt/learner-hindsight-<hash of those and of this script>/{python,venv}, about 2 GB.
# A venv is not relocatable, so it is built in its final directory and only the symlink /opt/learner-hindsight moves:
# a failed build leaves the running service untouched, and rollback is repointing the link.
#
#   install.sh           build (unless it is built) and repoint the link; then: systemctl restart learner-hindsight
#   install.sh --build   build only (scripts/components/hindsight.ts moves the link itself, and back if it must)
#   install.sh --dir     print the directory this source builds into
#
# Needs root, uv, and the network (PyPI, download.pytorch.org, GitHub for the interpreter).
set -euo pipefail
ROOT=$(cd "$(dirname "$0")/../.." && pwd)
DEST=${HINDSIGHT_INSTALL_ROOT:-/opt/learner-hindsight}
PY=3.11.16
LOCK=$ROOT/deploy/hindsight/requirements.lock
REV=$({ cat "$LOCK" "$ROOT/deploy/hindsight/install.sh"
  cd "$ROOT/vendor/hindsight" && find . -name __pycache__ -prune -o -type f -print0 | LC_ALL=C sort -z | xargs -0 sha256sum; } | sha256sum | cut -c1-12)
BUILD=$DEST-$REV
[ "${1:-}" = --dir ] && { echo "$BUILD"; exit 0; }

if [ -e "$BUILD/COMPLETE" ]; then echo "$BUILD is built"; else
  rm -rf "$BUILD" # a build that was killed
  trap 'rm -rf "$BUILD"' EXIT
  # The service runs as `hindsight` under ProtectHome, so the interpreter must live outside /root. The cache is on the
  # same disk, so uv hard-links from it, and it goes when the build is done.
  export UV_PYTHON_INSTALL_DIR=$BUILD/python UV_CACHE_DIR=$BUILD/cache UV_NO_CONFIG=1
  uv python install --no-bin "$PY"
  uv venv --python "$(uv python find --managed-python "$PY")" "$BUILD/venv"
  # torch's +cpu build exists only on the PyTorch index; everything else comes from PyPI.
  uv pip install --python "$BUILD/venv/bin/python" --index-url https://download.pytorch.org/whl/cpu --no-deps \
    "$(sed -n '/^torch==/p' "$LOCK")"
  uv pip install --python "$BUILD/venv/bin/python" -r "$LOCK" --no-deps \
    --extra-index-url https://download.pytorch.org/whl/cpu --index-strategy unsafe-best-match
  uv pip install --python "$BUILD/venv/bin/python" --no-deps "$ROOT/vendor/hindsight"
  "$BUILD/venv/bin/python" -c 'import hindsight_api.main, torch, sentence_transformers; print("hindsight runtime ok, torch", torch.__version__)'
  rm -rf "$BUILD/cache"
  chmod -R a+rX "$BUILD"
  touch "$BUILD/COMPLETE"
  trap - EXIT
fi

[ "${1:-}" = --build ] && exit 0
[ -e "$DEST" ] && [ ! -L "$DEST" ] && { echo "$DEST is a real directory; move it aside first"; exit 1; }
ln -sfn "$BUILD" "$DEST"
echo "$DEST -> $(readlink "$DEST")"
