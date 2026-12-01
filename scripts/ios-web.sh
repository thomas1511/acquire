#!/usr/bin/env bash
# The web game for the iPhone app (ios/): builds it and copies the build to ios/web, the folder the app carries its
# pages in (ios/Liquidate/GameViewController.swift serves them as liquidate://app/…). Not the server (api.php,
# rules.php, its language files), the service worker or the admin page: the app has no use for them.
#
#   npm run ios:web      then build the app in Xcode (ios/Liquidate.xcodeproj), see ios/README.md
set -euo pipefail
cd "$(dirname "$0")/.."
npm run build
rsync -a --delete \
  --exclude '*.php' --exclude 'lang/' --exclude 'sw.js' --exclude 'version.json' --exclude 'admin.*' \
  dist/ ios/web/
echo "ios/web: $(find ios/web -type f | wc -l | tr -d ' ') files, $(du -sh ios/web | cut -f1)"
