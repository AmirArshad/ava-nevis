#!/usr/bin/env bash
# Sends the DMG to Apple, the only request for a release. The accepted DMG and the app in dist/ get their tickets, and
# the ZIP for automatic updates is made again with that app. Only then do the files stand in dist/ under their names.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
DIST_DIR="$ROOT_DIR/dist"
REQUIRE_SIGNED="${AVANEVIS_REQUIRE_SIGNED_RELEASE:-0}"
APP_PATH="$DIST_DIR/mac-arm64/AvaNevis.app"
# A signed build leaves its files here (scripts/notarize-macos-files.js).
WAITING_DIR="$DIST_DIR/not-notarized"
RELEASE_DIR="$DIST_DIR"
if [[ -d "$WAITING_DIR" ]]; then RELEASE_DIR="$WAITING_DIR"; fi

require_signed_enabled() {
  local normalized
  normalized="$(printf '%s' "$REQUIRE_SIGNED" | tr '[:upper:]' '[:lower:]')"
  [[ "$normalized" == "1" || "$normalized" == "true" ]]
}

DMG_CANDIDATES=()
shopt -s nullglob
for candidate in "$RELEASE_DIR"/AvaNevis-*.dmg; do
  DMG_CANDIDATES+=("$candidate")
done
shopt -u nullglob

if [[ "${#DMG_CANDIDATES[@]}" -eq 0 ]]; then
  echo "ERROR: No packaged macOS DMG found under $RELEASE_DIR." >&2
  exit 1
elif [[ "${#DMG_CANDIDATES[@]}" -gt 1 ]]; then
  echo "ERROR: Expected 1 packaged macOS DMG under $RELEASE_DIR, found ${#DMG_CANDIDATES[@]}." >&2
  printf '  %s\n' "${DMG_CANDIDATES[@]}" >&2
  exit 1
fi
DMG_PATH="${DMG_CANDIDATES[0]}"

AUTH_ARGS=()
if [[ -n "${APPLE_API_KEY:-}" && -n "${APPLE_API_KEY_ID:-}" && -n "${APPLE_API_ISSUER:-}" ]]; then
  AUTH_ARGS=(--key "$APPLE_API_KEY" --key-id "$APPLE_API_KEY_ID" --issuer "$APPLE_API_ISSUER")
elif [[ -n "${APPLE_KEYCHAIN_PROFILE:-}" ]]; then
  AUTH_ARGS=(--keychain-profile "$APPLE_KEYCHAIN_PROFILE")
  if [[ -n "${APPLE_KEYCHAIN:-}" ]]; then
    AUTH_ARGS+=(--keychain "$APPLE_KEYCHAIN")
  fi
elif [[ -n "${APPLE_ID:-}" || -n "${APPLE_APP_SPECIFIC_PASSWORD:-}" ]]; then
  echo "ERROR: Apple ID notarization requires APPLE_KEYCHAIN_PROFILE; raw Apple ID passwords are not accepted." >&2
  exit 1
elif [[ -n "${APPLE_API_KEY:-}" || -n "${APPLE_API_KEY_ID:-}" || -n "${APPLE_API_ISSUER:-}" ]]; then
  echo "ERROR: Partial App Store Connect API notarization credentials set." >&2
  exit 1
fi

if [[ "${#AUTH_ARGS[@]}" -eq 0 ]]; then
  if require_signed_enabled; then
    echo "ERROR: AVANEVIS_REQUIRE_SIGNED_RELEASE=1 requires Apple notarization credentials for $DMG_PATH." >&2
    exit 1
  fi
  if [[ "$RELEASE_DIR" == "$WAITING_DIR" ]]; then
    echo "ERROR: $DMG_PATH waits for Apple's check, but no notarization credentials are set." >&2
    exit 1
  fi
  echo "Skipping macOS DMG notarization and stapling (no notarization credentials configured)."
  exit 0
fi

if [[ ! -d "$APP_PATH" ]]; then
  echo "ERROR: The app of this DMG is missing: $APP_PATH" >&2
  exit 1
fi

# Ensure the DMG itself carries a timestamped Developer ID signature before notarization.
# electron-builder deletes its temporary CSC_LINK keychain at build exit and its built-in
# dmg.sign omits --timestamp, so sign cleanly here using CSC_LINK / keychain discovery.
sign_dmg_with_developer_id() {
  local target_dmg="$1"
  node - "$ROOT_DIR" "$target_dmg" <<'NODE'
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const [rootDir, dmgPath] = process.argv.slice(2);
const appBuilderPath = require.resolve('app-builder-lib', { paths: [rootDir] });
const macCodeSign = require(path.join(path.dirname(appBuilderPath), 'codeSign', 'macCodeSign.js'));

function createTempDirManager(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `${prefix}-`));
  let seq = 0;
  return {
    async getTempFile({ suffix = '' } = {}) {
      seq += 1;
      return path.join(dir, `cert-${seq}${suffix}`);
    },
    async cleanup() {
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

(async () => {
  const tmpDir = createTempDirManager('avanevis-dmg-sign');
  let keychainFile = null;
  try {
    const cscLink = (process.env.CSC_LINK || '').trim();
    if (cscLink) {
      const info = await macCodeSign.createKeychain({
        tmpDir,
        cscLink,
        cscKeyPassword: process.env.CSC_KEY_PASSWORD || '',
        cscILink: process.env.CSC_INTERMEDIATE_LINK || undefined,
        cscIKeyPassword: process.env.CSC_INTERMEDIATE_KEY_PASSWORD || undefined,
        currentDir: rootDir,
      });
      keychainFile = info.keychainFile;
    }

    const qualifier = (process.env.CSC_NAME || '').trim() || undefined;
    const identity = await macCodeSign.findIdentity('Developer ID Application', qualifier, keychainFile);
    if (!identity) {
      // With a certificate there must be an identity. Without one, notarizing alone is left to Apple's answer.
      if (cscLink || process.env.AVANEVIS_REQUIRE_SIGNED_RELEASE === '1' || process.env.AVANEVIS_REQUIRE_SIGNED_RELEASE === 'true') {
        throw new Error('Could not find a valid Developer ID Application identity to sign DMG.');
      }
      console.warn('No Developer ID Application identity found; notarizing DMG unsigned.');
      return;
    }

    const args = ['--sign', identity.hash || identity.name, '--timestamp', '--force'];
    if (keychainFile) {
      args.push('--keychain', keychainFile);
    }
    args.push(dmgPath);
    execFileSync('/usr/bin/codesign', args, { stdio: 'inherit' });
    execFileSync('/usr/bin/codesign', ['--verify', '--strict', '--verbose=2', dmgPath], { stdio: 'inherit' });
  } finally {
    if (keychainFile) {
      await macCodeSign.removeKeychain(keychainFile, false).catch(() => {});
    }
    await tmpDir.cleanup().catch(() => {});
  }
})().catch((err) => {
  console.error(err && err.stack ? err.stack : String(err));
  process.exit(1);
});
NODE
}

submit_and_wait_notarization() {
  local target_dmg="$1"
  local poll_interval="${AVANEVIS_NOTARY_POLL_INTERVAL_SECONDS:-15}"
  local max_wait_seconds="${AVANEVIS_NOTARY_TIMEOUT_SECONDS:-1800}"
  local max_submit_attempts=3
  local max_consecutive_poll_errors=10
  local submission_id=""
  local submit_output=""
  local attempt=1

  while [[ "$attempt" -le "$max_submit_attempts" ]]; do
    echo "Submitting macOS DMG to Apple notarytool (attempt ${attempt}/${max_submit_attempts}): $target_dmg"
    if submit_output="$(xcrun notarytool submit "$target_dmg" "${AUTH_ARGS[@]}" --output-format json 2>&1)"; then
      submission_id="$(node -e '
        const raw = process.argv[1] || "";
        const start = raw.indexOf("{");
        if (start === -1) process.exit(1);
        const data = JSON.parse(raw.slice(start));
        if (!data || typeof data.id !== "string" || !data.id.trim()) process.exit(1);
        process.stdout.write(data.id.trim());
      ' "$submit_output" 2>/dev/null || true)"
      if [[ -n "$submission_id" ]]; then
        echo "Apple notarytool submission ID: $submission_id"
        break
      fi
    fi

    echo "WARNING: notarytool submit attempt ${attempt} failed:" >&2
    printf '%s\n' "$submit_output" >&2
    if [[ "$attempt" -lt "$max_submit_attempts" ]]; then
      sleep $((attempt * 10))
    fi
    attempt=$((attempt + 1))
  done

  if [[ -z "$submission_id" ]]; then
    echo "ERROR: Failed to obtain Apple notarytool submission ID after ${max_submit_attempts} attempts." >&2
    exit 1
  fi

  local started_at
  started_at="$(date +%s)"
  local consecutive_errors=0

  while true; do
    local now elapsed
    now="$(date +%s)"
    elapsed=$((now - started_at))
    if [[ "$elapsed" -ge "$max_wait_seconds" ]]; then
      echo "ERROR: Timed out after ${elapsed}s waiting for Apple notarization submission $submission_id." >&2
      exit 1
    fi

    local info_output=""
    local status=""
    if info_output="$(xcrun notarytool info "$submission_id" "${AUTH_ARGS[@]}" --output-format json 2>&1)"; then
      status="$(node -e '
        const raw = process.argv[1] || "";
        const start = raw.indexOf("{");
        if (start === -1) process.exit(1);
        const data = JSON.parse(raw.slice(start));
        if (!data || typeof data.status !== "string" || !data.status.trim()) process.exit(1);
        process.stdout.write(data.status.trim());
      ' "$info_output" 2>/dev/null || true)"
    fi

    if [[ -z "$status" ]]; then
      consecutive_errors=$((consecutive_errors + 1))
      echo "WARNING: Transient notarytool info error (${consecutive_errors}/${max_consecutive_poll_errors}) for submission $submission_id:" >&2
      printf '%s\n' "$info_output" >&2
      if [[ "$consecutive_errors" -ge "$max_consecutive_poll_errors" ]]; then
        echo "ERROR: Aborting notarization poll after ${consecutive_errors} consecutive errors." >&2
        exit 1
      fi
      sleep "$poll_interval"
      continue
    fi

    consecutive_errors=0
    echo "Notarization status (${elapsed}s elapsed): $status"

    case "$status" in
      Accepted)
        return 0
        ;;
      Invalid|Rejected)
        echo "ERROR: Apple notarization failed with status '$status' for submission $submission_id." >&2
        xcrun notarytool log "$submission_id" "${AUTH_ARGS[@]}" || true
        exit 1
        ;;
      *)
        sleep "$poll_interval"
        ;;
    esac
  done
}

staple_with_retry() {
  local target="$1"
  local attempt=1
  local max_attempts=3
  while [[ "$attempt" -le "$max_attempts" ]]; do
    if xcrun stapler staple "$target"; then
      return 0
    fi
    echo "WARNING: stapler staple attempt ${attempt}/${max_attempts} failed; retrying..." >&2
    if [[ "$attempt" -lt "$max_attempts" ]]; then
      sleep $((attempt * 5))
    fi
    attempt=$((attempt + 1))
  done
  echo "ERROR: Failed to staple notarization ticket to $target after ${max_attempts} attempts." >&2
  exit 1
}

echo "Codesigning macOS DMG with Developer ID Application + secure timestamp..."
sign_dmg_with_developer_id "$DMG_PATH"

submit_and_wait_notarization "$DMG_PATH"

echo "Stapling notarization ticket to DMG: $DMG_PATH"
staple_with_retry "$DMG_PATH"
xcrun stapler validate "$DMG_PATH"

# Apple's answer for the DMG must hold for the app in it too. If it does not, this fails and so does the build.
echo "Stapling the ticket of the DMG's app to the app itself: $APP_PATH"
staple_with_retry "$APP_PATH"
xcrun stapler validate "$APP_PATH"
echo "Apple's ticket for the DMG covers the app."

node "$ROOT_DIR/scripts/notarize-macos-files.js" "$DIST_DIR" "$APP_PATH" "$DMG_PATH"

echo "macOS release notarized once: $DIST_DIR/$(basename "$DMG_PATH"), and the update ZIP with the stapled app"
