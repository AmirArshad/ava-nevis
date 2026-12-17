# Release compliance checklist

Use this before publishing a **version tag** (`v*.*.*`) that triggers `.github/workflows/build-release.yml`.

This is maintainer guidance only, not legal advice.

For a public release, use [`update-release-website`](../../.agents/skills/update-release-website/SKILL.md) during preparation. Complete the website update after GitHub publishes the verified release assets.

## Automated (CI)

On tag push, the release workflow:

1. Builds Windows `.exe`, macOS `.dmg` + `.zip`, and Linux `.AppImage`, `.pkg.tar.zst`, and experimental `.deb` installers plus differential update metadata (`latest.yml`, `latest-mac.yml`, `latest-linux.yml`, `*.blockmap`).
2. Runs `node scripts/stage-release-legal-assets.js`, which:
   - Verifies and attaches **`ffmpeg-8.1.2.tar.xz`** (SHA-256 pinned in `build/download-manifest.js`).
   - Attaches **`THIRD_PARTY_NOTICES.md`** and **`avanevis-legal-<version>.zip`** (notices, legal snippets and the Speakrs model-pack licenses).
3. Appends the FFmpeg section from `docs/development/RELEASE_FFMPEG_NOTICE.md` to GitHub release notes.
4. Creates a **draft** GitHub Release. Check it, then publish it by hand.

## Manual verification

- [ ] `package.json` and `package-lock.json` versions match the git tag, and `docs/releases/v<version>.md` exists. The workflow stops before building otherwise.
- [ ] `npm run test:all` passed on the release commit.
- [ ] `node scripts/check-pinned-downloads.js` passed (see [model hosting](MODEL_HOSTING.md#weekly-check)).
- [ ] GitHub release page lists **installers + ffmpeg source + legal zip** on the same release.
- [ ] Release notes include the FFmpeg (GPLv3) section (appended by CI).
- [ ] Optional: run `node scripts/generate-python-sbom.js` and commit updated `legal/PYTHON-BUNDLED-PACKAGES.md` if build pins changed.

## Local commands

```bash
# Regenerate pinned Python package list for notices
node scripts/generate-python-sbom.js

# Dry-run legal assets (downloads ffmpeg source; requires network)
node scripts/stage-release-legal-assets.js
```

## Installer contents

`npm run prepare-build` copies `THIRD_PARTY_NOTICES.md`, `LICENSE.txt`, `legal/*`, generated `FFMPEG-COMPLIANCE.json`, and `FFMPEG-BINARY-INFO.txt` (when ffmpeg is present) into `build/resources/legal/` for bundling under `resources/legal/` in the app.

The **full FFmpeg source tarball is not bundled inside installers** (size). It is attached to **GitHub Releases** instead.
