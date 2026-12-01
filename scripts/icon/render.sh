#!/usr/bin/env bash
# Renders scripts/icon/icon.html with headless Chrome to the PNG icons in public/ (see icon.html). Chrome can't make
# windows much smaller than 500 px, so everything is rendered at 512 and scaled down with macOS's sips.
set -euo pipefail
cd "$(dirname "$0")/../.."
CHROME=${CHROME:-"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"}
page="file://$PWD/scripts/icon/icon.html"
shot() { "$CHROME" --headless=new --disable-gpu --hide-scrollbars --default-background-color=00000000 --window-size=512,512 --screenshot="$1" "$2" >/dev/null 2>&1; }
shot public/icon-512.png "$page"
shot public/badge.png "$page?badge"
sips -z 192 192 public/icon-512.png --out public/icon-192.png >/dev/null
sips -z 180 180 public/icon-512.png --out public/apple-touch-icon.png >/dev/null
sips -z 96 96 public/badge.png >/dev/null
ls -la public/*.png
