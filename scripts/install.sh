#!/bin/sh
# Builds the release app and installs it as /Applications/TableScope.app.
# The bundle left in the build directory is removed afterwards: macOS would otherwise list the
# app twice (Spotlight, Launchpad, "Open With") because both copies share one bundle identifier.
set -eu
cd "$(dirname "$0")/.."

BUILT="src-tauri/target/release/bundle/macos/TableScope.app"
DEST="/Applications/TableScope.app"
LSREGISTER="/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister"

if pgrep -f "$DEST/Contents/MacOS/tablescope" >/dev/null; then
  echo "TableScope is running. Quit it and run this again." >&2
  exit 1
fi

pnpm tauri build

rm -rf "$DEST"
ditto "$BUILT" "$DEST"
"$LSREGISTER" -u "$PWD/$BUILT" >/dev/null 2>&1 || true
rm -rf "$BUILT"
"$LSREGISTER" -f "$DEST"
echo "Installed $DEST"
