#!/usr/bin/env bash
# Smoke-check a packaged macOS app directory build (dist/mac-arm64/AvaNevis.app).
# Safe to run without an Apple Developer account (ad-hoc signed builds).
set -euo pipefail

APP_PATH="${1:-dist/mac-arm64/AvaNevis.app}"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"

if [[ ! -d "$APP_PATH" ]]; then
  echo "ERROR: Packaged app not found: $APP_PATH" >&2
  exit 1
fi

HELPER_PATH="$APP_PATH/Contents/Resources/bin/audiocapture-helper"
SPEAKRS_CLI_PATH="$APP_PATH/Contents/Resources/bin/speakrs-cli"
SPEAKRS_WAV_BIN="$APP_PATH/Contents/Resources/bin/speakrs-two-speaker-16k.wav"
SPEAKRS_WAV_BACKEND="$APP_PATH/Contents/Resources/backend/diarization/fixtures/speakrs-two-speaker-16k.wav"
PYTHON_PATH="$APP_PATH/Contents/Resources/python/bin/python3"
FFMPEG_PATH="$APP_PATH/Contents/Resources/ffmpeg/ffmpeg"
SITE_PACKAGES="$APP_PATH/Contents/Resources/python/lib/python3.13/site-packages"
BACKEND_PATH="$APP_PATH/Contents/Resources/backend"

echo "Verifying packaged macOS app: $APP_PATH"
echo ""

# Inspect code signature mode and enforce strict release requirements when active.
# Full deep bundle verification runs once at the end after smoke checks to avoid
# walking the sealed Python tree twice while still proving non-mutation.
REQUIRE_SIGNED_RAW="$(printf '%s' "${AVANEVIS_REQUIRE_SIGNED_RELEASE:-0}" | tr '[:upper:]' '[:lower:]')"
CODESIGN_INFO="$(codesign -dv --verbose=4 "$APP_PATH" 2>&1 || true)"
IS_DEV_ID_SIGNED=0
if printf '%s\n' "$CODESIGN_INFO" | grep -q "Authority=Developer ID Application:"; then
  IS_DEV_ID_SIGNED=1
fi

if [[ "$REQUIRE_SIGNED_RAW" == "1" || "$REQUIRE_SIGNED_RAW" == "true" ]]; then
  if [[ "$IS_DEV_ID_SIGNED" != "1" ]]; then
    echo "ERROR: AVANEVIS_REQUIRE_SIGNED_RELEASE=1 requires Developer ID Application signature on $APP_PATH" >&2
    printf '%s\n' "$CODESIGN_INFO" >&2
    exit 1
  fi
  if printf '%s\n' "$CODESIGN_INFO" | grep -q "Signature=adhoc"; then
    echo "ERROR: Ad-hoc signature rejected under AVANEVIS_REQUIRE_SIGNED_RELEASE=1" >&2
    exit 1
  fi
  if ! printf '%s\n' "$CODESIGN_INFO" | grep -q "Timestamp="; then
    echo "ERROR: Missing Apple secure timestamp on $APP_PATH" >&2
    exit 1
  fi
fi

test "$(/usr/libexec/PlistBuddy -c 'Print :LSMinimumSystemVersion' "$APP_PATH/Contents/Info.plist")" = "15.0"

test -f "$HELPER_PATH"
test -x "$HELPER_PATH"
test -f "$SPEAKRS_CLI_PATH"
test -x "$SPEAKRS_CLI_PATH"
test -s "$SPEAKRS_CLI_PATH"
file "$SPEAKRS_CLI_PATH" | grep -q "arm64"
cli_minimum="$(otool -l "$SPEAKRS_CLI_PATH" | awk '$1 == "minos" { print $2 }')"
test "$cli_minimum" = "15.0"
if [[ ! -f "$SPEAKRS_WAV_BIN" ]]; then
  echo "ERROR: Packaged Speakrs validation fixture WAV is missing at Contents/Resources/bin/speakrs-two-speaker-16k.wav" >&2
  exit 1
fi
test -s "$SPEAKRS_WAV_BIN"
if [[ -f "$SPEAKRS_WAV_BACKEND" ]]; then
  echo "ERROR: Packaged app must not ship a duplicate Speakrs fixture under backend/diarization/fixtures" >&2
  exit 1
fi
if [[ -f "$APP_PATH/Contents/Resources/tests/fixtures/speakrs-two-speaker-16k.wav" ]]; then
  echo "ERROR: Packaged app must not ship tests/fixtures as the Speakrs validation path" >&2
  exit 1
fi
test -f "$PYTHON_PATH"
test -f "$FFMPEG_PATH"
test -x "$FFMPEG_PATH"

file "$FFMPEG_PATH" | grep -q "arm64"
codesign --verify --strict --verbose=2 "$FFMPEG_PATH"
"$FFMPEG_PATH" -version | grep -q "ffmpeg version"

codesign --verify --strict --verbose=2 "$HELPER_PATH"
codesign -d --entitlements :- "$HELPER_PATH" | grep -q "com.apple.security.inherit"
codesign --verify --strict --verbose=2 "$SPEAKRS_CLI_PATH"
codesign -d --entitlements :- "$SPEAKRS_CLI_PATH" | grep -q "com.apple.security.inherit"

if ! helper_output="$(
python3 - "$HELPER_PATH" 2>&1 <<'PY'
import subprocess
import sys

helper_path = sys.argv[1]
result = subprocess.run(
    [helper_path, "--help"],
    capture_output=True,
    text=True,
    timeout=10,
    check=False,
)
sys.stdout.write(result.stdout)
sys.stderr.write(result.stderr)
sys.exit(result.returncode)
PY
)"; then
  echo "ERROR: Packaged audio helper failed to start:" >&2
  printf '%s\n' "$helper_output" >&2
  exit 1
fi
echo "$helper_output" | grep -q "AudioCaptureHelper"

# Whisper left the app in H-3: no mlx-whisper, torch, faster-whisper or
# ctranslate2 (including broken symlinks, .libs, or dist-info/egg-info) may
# ship in the packaged Python runtime.
for retired in torch mlx_whisper faster_whisper ctranslate2 ctranslate2.libs; do
  if [[ -e "$SITE_PACKAGES/$retired" || -L "$SITE_PACKAGES/$retired" ]]; then
    echo "ERROR: Retired Whisper package $retired is bundled in the packaged Python runtime" >&2
    exit 1
  fi
done
shopt -s nullglob nocaseglob
for retired_meta in \
  "$SITE_PACKAGES"/torch-*.dist-info "$SITE_PACKAGES"/torch-*.egg-info \
  "$SITE_PACKAGES"/mlx_whisper-*.dist-info "$SITE_PACKAGES"/mlx-whisper-*.dist-info "$SITE_PACKAGES"/mlx_whisper-*.egg-info \
  "$SITE_PACKAGES"/faster_whisper-*.dist-info "$SITE_PACKAGES"/faster-whisper-*.dist-info "$SITE_PACKAGES"/faster_whisper-*.egg-info \
  "$SITE_PACKAGES"/ctranslate2-*.dist-info "$SITE_PACKAGES"/ctranslate2-*.egg-info; do
  echo "ERROR: Retired Whisper metadata $(basename "$retired_meta") is bundled in the packaged Python runtime" >&2
  exit 1
done
shopt -u nullglob nocaseglob

PYTHONDONTWRITEBYTECODE=1 PYTHONPATH="$BACKEND_PATH" "$PYTHON_PATH" -c "
import sys
assert sys.version_info[:3] >= (3, 13, 18), sys.version
import importlib.util as u
assert all(u.find_spec(n) is None for n in ('mlx_whisper', 'torch', 'faster_whisper', 'ctranslate2')), 'retired Whisper package importable'
import huggingface_hub
import transcription.captions
"

SMOKE_DIR="$(mktemp -d)"
trap 'rm -rf "$SMOKE_DIR"' EXIT

"$FFMPEG_PATH" -hide_banner -loglevel error \
  -f lavfi -i anullsrc=r=48000:cl=stereo -t 0.1 -y "$SMOKE_DIR/smoke.wav"
"$FFMPEG_PATH" -hide_banner -loglevel error \
  -i "$SMOKE_DIR/smoke.wav" -c:a libopus -b:a 128k -ar 48000 -y "$SMOKE_DIR/smoke.opus"
test -s "$SMOKE_DIR/smoke.opus"

# H-8: Verify bundled Parakeet base runtime layout, no symlinks, and lockfile
# digests (allowing codesigned Mach-O files while full-hashing non-Mach-O files).
node "$REPO_ROOT/scripts/verify-parakeet-base-runtime.js" \
  --platform darwin \
  --arch arm64 \
  --resources "$APP_PATH/Contents/Resources"

# Smoke execution must not mutate sealed resources (notably Python bytecode).
codesign --verify --deep --strict --verbose=2 "$APP_PATH"

if [[ "$IS_DEV_ID_SIGNED" == "1" ]]; then
  if [[ "$REQUIRE_SIGNED_RAW" == "1" || "$REQUIRE_SIGNED_RAW" == "true" ]] \
    || [[ -n "${APPLE_ID:-}${APPLE_API_KEY:-}${APPLE_KEYCHAIN_PROFILE:-}" ]] \
    || xcrun stapler validate "$APP_PATH" >/dev/null 2>&1; then
    xcrun stapler validate "$APP_PATH"
    spctl --assess --type execute --verbose=4 "$APP_PATH"
  fi
fi

echo ""
echo "Bundle sizes:"
du -sh "$APP_PATH" "$APP_PATH/Contents/Resources/python" "$FFMPEG_PATH" 2>/dev/null || true
echo ""
echo "✓ Packaged macOS app verification passed (arm64 ffmpeg, arm64 speakrs-cli, Opus encode, Python runtime imports, speakrs-cli codesigned, no retired Whisper/torch packages)"
