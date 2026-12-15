#!/bin/sh
# Regenerate the PNG toolbar icons from the SVG masters in this folder.
# icon.svg is the master; icon-small.svg is the same glyph with the strokes
# opened up so it survives being drawn 16px across.
#
# usage: ./build.sh [path-to-chrome]
set -e
cd "$(dirname "$0")"

CHROME="${1:-}"
if [ -n "$CHROME" ] && ! "$CHROME" --version >/dev/null 2>&1; then
  echo "$CHROME does not run" >&2
  exit 1
fi
if [ -z "$CHROME" ]; then
  for candidate in "$(command -v google-chrome)" "$(command -v chromium)" \
                   "$(command -v chromium-browser)" \
                   "$HOME"/.cache/ms-playwright/chromium-*/chrome-linux64/chrome; do
    # Actually run it: a snap chromium on a machine where snaps are blocked for
    # this user is on PATH and executable but cannot start.
    [ -x "$candidate" ] && "$candidate" --version >/dev/null 2>&1 && CHROME="$candidate" && break
  done
fi
if [ -z "$CHROME" ]; then
  echo "no Chrome found — pass its path as the first argument" >&2
  exit 1
fi

render() { # svg outfile scale
  "$CHROME" --headless=new --no-sandbox --disable-gpu --hide-scrollbars \
    --default-background-color=00000000 --window-size=128,128 \
    --force-device-scale-factor="$3" --screenshot="$2" "file://$PWD/$1" >/dev/null 2>&1
}

render icon.svg /tmp/bbd-128.png 4
render icon.svg /tmp/bbd-48.png 4
render icon-small.svg /tmp/bbd-16.png 4

python3 - <<'PY'
from PIL import Image
for src, size in (("/tmp/bbd-128.png", 128), ("/tmp/bbd-48.png", 48), ("/tmp/bbd-16.png", 16)):
    Image.open(src).convert("RGBA").resize((size, size), Image.LANCZOS).save(f"icon{size}.png")
PY

echo "wrote icon16.png icon48.png icon128.png"
