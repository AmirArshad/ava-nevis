#!/usr/bin/env bash
# Smoke-check a packaged macOS app directory build (dist/mac-arm64/AvaNevis.app).
# Safe to run without an Apple Developer account (ad-hoc signed builds).
# --ticket-on-dmg: the app lies in the DMG and has no ticket of its own. Only verify-macos-installer.sh says so, after
# it has checked the ticket of the DMG and that this is the app that got its ticket.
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
TINYASR_CLI_PATH="$APP_PATH/Contents/Resources/bin/tinyasr-cli"
SPEAKRS_WAV_BIN="$APP_PATH/Contents/Resources/bin/speakrs-two-speaker-16k.wav"
SPEAKRS_WAV_BACKEND="$APP_PATH/Contents/Resources/backend/diarization/fixtures/speakrs-two-speaker-16k.wav"
PYTHON_PATH="$APP_PATH/Contents/Resources/python/bin/python3"
FFMPEG_PATH="$APP_PATH/Contents/Resources/ffmpeg/ffmpeg"
SITE_PACKAGES="$APP_PATH/Contents/Resources/python/lib/python3.14/site-packages"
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
# Without its text macOS ends the app when it asks for that access.
for usage_text in NSMicrophoneUsageDescription NSAudioCaptureUsageDescription; do
  if [[ -z "$(/usr/libexec/PlistBuddy -c "Print :$usage_text" "$APP_PATH/Contents/Info.plist" 2>/dev/null)" ]]; then
    echo "ERROR: Packaged app has no $usage_text in its Info.plist" >&2
    exit 1
  fi
done

test -f "$HELPER_PATH"
test -x "$HELPER_PATH"
test -f "$SPEAKRS_CLI_PATH"
test -x "$SPEAKRS_CLI_PATH"
test -s "$SPEAKRS_CLI_PATH"
file "$SPEAKRS_CLI_PATH" | grep -q "arm64"
cli_minimum="$(otool -l "$SPEAKRS_CLI_PATH" | awk '$1 == "minos" { print $2 }')"
test "$cli_minimum" = "15.0"
file "$TINYASR_CLI_PATH" | grep -q "arm64"
tinyasr_minimum="$(otool -l "$TINYASR_CLI_PATH" | awk '$1 == "minos" { print $2 }')"
test "$tinyasr_minimum" = "15.0"
node scripts/verify-tinyasr-packaging.js --resources "$APP_PATH/Contents/Resources"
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
codesign --verify --strict --verbose=2 "$TINYASR_CLI_PATH"
codesign -d --entitlements :- "$TINYASR_CLI_PATH" | grep -q "com.apple.security.inherit"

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
assert sys.version_info[:3] >= (3, 14, 11), sys.version
import importlib.util as u
assert all(u.find_spec(n) is None for n in ('mlx_whisper', 'torch', 'faster_whisper', 'ctranslate2')), 'retired Whisper package importable'
import huggingface_hub
import transcription.captions
"

# The app's own code: app.asar, backend/ and legal/ are those of this checkout, and every backend
# module loads with the packaged Python.
node "$REPO_ROOT/scripts/verify-packaged-app-code.js" --resources "$APP_PATH/Contents/Resources"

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

# H-15: Verify packaged macOS Python ships CPython 3.14 unchecked-hash bytecode
# matching every bundled source under lib/python3.14 without mutating the app,
# and that Contents/Resources/backend ships zero bytecode files.
BACKEND_PYC="$(find "$BACKEND_PATH" \( -name '__pycache__' -o -name '*.pyc' \) -print -quit)"
if [[ -n "$BACKEND_PYC" ]]; then
  echo "ERROR: Packaged macOS backend contains unexpected bytecode: $BACKEND_PYC" >&2
  exit 1
fi

node - "$REPO_ROOT" "$APP_PATH/Contents/Resources/python" "$PYTHON_PATH" <<'NODE'
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const [repoRoot, pythonDir, pythonExe] = process.argv.slice(2);
const {
  LINUX_PYTHON_PYC_MAGIC_HEX,
  inspectLinuxPythonBytecode,
  findLinuxPythonBytecodeHashMismatches,
} = require(path.join(repoRoot, 'build', 'linux-python-bytecode'));

const { findMacOSPythonTrimViolations } = require(path.join(repoRoot, 'build', 'macos-python-trim'));

const trimViolations = findMacOSPythonTrimViolations(pythonDir);
if (trimViolations.length > 0) {
  console.error(`ERROR: Packaged macOS Python still carries pruned paths:\n  ${trimViolations.join('\n  ')}`);
  process.exit(1);
}

const { violations, entries } = inspectLinuxPythonBytecode(pythonDir);
if (violations.length > 0) {
  console.error(`ERROR: Packaged macOS Python bytecode violations (${violations.length}):\n  ${violations.slice(0, 10).join('\n  ')}`);
  process.exit(1);
}
if (entries.length === 0) {
  console.error('ERROR: Packaged macOS Python shipped zero unchecked-hash .pyc files');
  process.exit(1);
}

const probe = spawnSync(pythonExe, ['-I', '-B', '-c', [
  'import importlib.util, json, os, sys',
  'req = json.load(sys.stdin)',
  'hashes = {}',
  'for rel in req["sources"]:',
  '    with open(os.path.join(req["root"], rel), "rb") as fh:',
  '        hashes[rel] = importlib.util.source_hash(fh.read()).hex()',
  'print(json.dumps({"magic": importlib.util.MAGIC_NUMBER.hex(), "hashes": hashes}))',
].join('\n')], {
  input: JSON.stringify({ root: pythonDir, sources: entries.map((e) => e.source) }),
  env: { PATH: '/usr/bin:/bin', AVANEVIS_PACKAGED: '1', PYTHONNOUSERSITE: '1', PYTHONDONTWRITEBYTECODE: '1' },
  encoding: 'utf8',
  maxBuffer: 64 * 1024 * 1024,
  timeout: 60000,
});
if (probe.status !== 0) {
  console.error(`ERROR: Packaged macOS Python bytecode source-hash probe failed: ${probe.stderr || probe.error}`);
  process.exit(1);
}
const payload = JSON.parse(probe.stdout);
if (payload.magic !== LINUX_PYTHON_PYC_MAGIC_HEX) {
  console.error(`ERROR: Packaged macOS Python magic ${payload.magic} does not match expected ${LINUX_PYTHON_PYC_MAGIC_HEX}`);
  process.exit(1);
}
const mismatches = findLinuxPythonBytecodeHashMismatches(entries, payload.hashes);
if (mismatches.length > 0) {
  console.error(`ERROR: Packaged macOS Python bytecode hash mismatches (${mismatches.length}):\n  ${mismatches.slice(0, 10).join('\n  ')}`);
  process.exit(1);
}
console.log(`✓ Packaged macOS Python unchecked-hash bytecode verified (${entries.length} .pyc files)`);
NODE

# Smoke execution must not mutate sealed resources (notably Python bytecode).
codesign --verify --deep --strict --verbose=2 "$APP_PATH"

if [[ "$IS_DEV_ID_SIGNED" == "1" ]]; then
  if [[ "${2:-}" == "--ticket-on-dmg" ]]; then
    spctl --assess --type execute --verbose=4 "$APP_PATH"
  elif [[ "$REQUIRE_SIGNED_RAW" == "1" || "$REQUIRE_SIGNED_RAW" == "true" ]] \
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
echo "✓ Packaged macOS app verification passed (arm64 ffmpeg, arm64 speakrs-cli, Opus encode, Python runtime imports, speakrs-cli and tinyasr-cli codesigned, no retired Whisper/torch packages)"
