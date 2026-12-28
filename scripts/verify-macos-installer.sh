#!/usr/bin/env bash
# Verify the exact app delivered by the DMG without modifying it or installing it, and for a Developer ID build also
# the app in the ZIP for automatic updates.
set -euo pipefail

version="$(node -p "require('./package.json').version")"
dmg="dist/AvaNevis-Setup-${version}.dmg"
zip="dist/AvaNevis-Setup-${version}.zip"
built_app="dist/mac-arm64/AvaNevis.app"
test -s "$dmg"
hdiutil verify "$dmg"
node -e "require('./scripts/check-mac-signing-identity').verifyMacUpdateMetadata({ distDir: 'dist', version: process.argv[1] })" "$version"

REQUIRE_SIGNED_RAW="$(printf '%s' "${AVANEVIS_REQUIRE_SIGNED_RELEASE:-0}" | tr '[:upper:]' '[:lower:]')"
DMG_CODESIGN_INFO="$(codesign -dv --verbose=4 "$dmg" 2>&1 || true)"
if [[ "$REQUIRE_SIGNED_RAW" == "1" || "$REQUIRE_SIGNED_RAW" == "true" ]]; then
  if ! printf '%s\n' "$DMG_CODESIGN_INFO" | grep -q "Authority=Developer ID Application:"; then
    echo "ERROR: AVANEVIS_REQUIRE_SIGNED_RELEASE=1 requires Developer ID Application signature on $dmg" >&2
    printf '%s\n' "$DMG_CODESIGN_INFO" >&2
    exit 1
  fi
  codesign --verify --strict --verbose=2 "$dmg"
  xcrun stapler validate "$dmg"
  spctl --assess --type open --context context:primary-signature --verbose=4 "$dmg"
elif printf '%s\n' "$DMG_CODESIGN_INFO" | grep -q "Authority=Developer ID Application:"; then
  codesign --verify --strict --verbose=2 "$dmg"
  if xcrun stapler validate "$dmg" >/dev/null 2>&1; then
    spctl --assess --type open --context context:primary-signature --verbose=4 "$dmg"
  fi
fi

mount_dir="$(mktemp -d "${TMPDIR:-/tmp}/avanevis-dmg.XXXXXX")"
zip_dir=''
attached=0
cleanup() {
  if [[ -n "$zip_dir" ]]; then rm -rf "$zip_dir"; fi
  if [[ "$attached" == '1' ]]; then hdiutil detach "$mount_dir"; fi
  rmdir "$mount_dir"
}
trap cleanup EXIT
hdiutil attach -readonly -nobrowse -mountpoint "$mount_dir" "$dmg"
attached=1
app="$mount_dir/AvaNevis.app"

code_hash() { codesign -dvvv "$1" 2>&1 | sed -n 's/^CDHash=//p' || true; }

# The same hash and a valid signature mean the same app, file by file. A ticket does not change the hash.
require_built_app() {
  local expected actual
  expected="$(code_hash "$built_app")"
  actual="$(code_hash "$1")"
  if [[ -z "$expected" || "$actual" != "$expected" ]]; then
    echo "ERROR: The app in the $2 is not $built_app (code hash '$actual', expected '$expected')." >&2
    exit 1
  fi
  echo "The app in the $2 is the built app (code hash $actual)"
}

app_info="$(codesign -dvv "$app" 2>&1 || true; codesign -dvv "$built_app" 2>&1 || true)"
if ! grep -q "Authority=Developer ID Application:" <<<"$app_info"; then
  bash scripts/verify-macos-packaged-app.sh "$app"
  echo 'macOS DMG payload verified read-only'
  exit 0
fi

# Apple gets only the DMG. So the DMG has a ticket, and so have the built app and the app in the ZIP; the app in the
# DMG has none of its own and must be the built app.
needs_ticket=0
if [[ "$REQUIRE_SIGNED_RAW" == "1" || "$REQUIRE_SIGNED_RAW" == "true" ]] \
  || [[ -n "${APPLE_ID:-}${APPLE_API_KEY:-}${APPLE_KEYCHAIN_PROFILE:-}" ]] \
  || xcrun stapler validate "$built_app" >/dev/null 2>&1 \
  || xcrun stapler validate "$dmg" >/dev/null 2>&1; then
  needs_ticket=1
  xcrun stapler validate "$dmg"
  xcrun stapler validate "$built_app"
fi

require_built_app "$app" DMG
if [[ "$needs_ticket" == '1' ]]; then
  bash scripts/verify-macos-packaged-app.sh "$app" --ticket-on-dmg
else
  bash scripts/verify-macos-packaged-app.sh "$app"
fi
echo 'macOS DMG payload verified read-only'

zip_dir="$(mktemp -d "${TMPDIR:-/tmp}/avanevis-zip.XXXXXX")"
ditto -x -k "$zip" "$zip_dir"
zip_app="$zip_dir/AvaNevis.app"
codesign --verify --deep --strict --verbose=2 "$zip_app"
require_built_app "$zip_app" ZIP
if [[ "$needs_ticket" == '1' ]]; then
  xcrun stapler validate "$zip_app"
  spctl --assess --type execute --verbose=4 "$zip_app"
  echo 'The app in the update ZIP has its ticket'
fi
echo 'macOS update ZIP verified'
