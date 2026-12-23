#!/usr/bin/env bash
set -euo pipefail

dmg="${1:?usage: smoke-macos-app.sh <dmg>}"
mount="$(mktemp -d)"
cleanup() {
  hdiutil detach "$mount" >/dev/null 2>&1 || true
  rm -rf "$mount"
}
trap cleanup EXIT

hdiutil attach -nobrowse -readonly -mountpoint "$mount" "$dmg" >/dev/null
app="$(find "$mount" -maxdepth 1 -name '*.app' -print -quit)"
if [ -z "$app" ]; then
  echo "No .app found in $dmg" >&2
  exit 1
fi

target="$RUNNER_TEMP/ChisaBot.app"
rm -rf "$target"
cp -R "$app" "$target"
open -na "$target" --args --hidden
sleep 8

exe="$target/Contents/MacOS/ChisaBot"
if ! pgrep -f "$exe" >/dev/null; then
  echo "ChisaBot did not stay running after launch" >&2
  log show --last 1m --predicate 'process == "ChisaBot"' 2>/dev/null | tail -n 50 || true
  exit 1
fi
pkill -f "$exe" || true
echo "macOS app launch smoke ok"
