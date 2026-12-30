'use strict';

const path = require('node:path');
const fs = require('node:fs');
const {
  writeSpeakrsPackagedIntegrityManifest,
} = require('./prepare-resources');
const {
  inspectPackagedSpeakrsLayout,
} = require('../src/ai-addon/speakrs-cli-integrity');
const { inspectPackagedTinyAsrCli, writeTinyAsrIntegrityManifest } = require('../src/ai-addon/tinyasr-cli-integrity');
const { assertPackagedParakeetRenderer } = require('./check-packaged-transcription');
const { findWindowsPythonTrimViolations } = require('./windows-python-trim');

/**
 * Verify the packaged transcription UI on every platform. Refresh the Windows integrity manifests after
 * WinPackager's extraResources transformer Authenticode-signs
 * speakrs-cli.exe and tinyasr-cli.exe in resources/bin and before NSIS builds the installer, and fail
 * the Windows pack (NSIS and MSIX) when resources/python misses a required
 * runtime path or still carries a path the Windows build-time trims prune.
 * macOS refreshes its manifests after codesign inside build/mac-sign.js.
 *
 * @param {import('app-builder-lib').AfterPackContext} context
 */
async function afterPack(context) {
  const electronPlatformName = context && context.electronPlatformName;
  const appOutDir = context && context.appOutDir;
  if (!appOutDir || typeof appOutDir !== 'string') {
    throw new Error('afterPack: missing appOutDir in electron-builder context');
  }
  const packager = context && context.packager;
  const resourcesPath = packager && typeof packager.getResourcesDir === 'function'
    ? packager.getResourcesDir(appOutDir)
    : path.join(appOutDir, 'resources');
  assertPackagedParakeetRenderer(resourcesPath, {
    checkRetiredArtifacts: !(context && context.deferRetiredWhisperArtifactCheck),
  });
  if (electronPlatformName !== 'win32') {
    return null;
  }

  const binDir = path.join(resourcesPath, 'bin');
  const manifestPath = writeSpeakrsPackagedIntegrityManifest(binDir, 'win32');
  const inspection = inspectPackagedSpeakrsLayout({
    platform: 'win32',
    resourcesPath,
  });
  if (!inspection.ok) {
    throw new Error(
      `afterPack: packaged win32 Speakrs integrity check failed (${inspection.kind}): ${inspection.reason}`,
    );
  }
  writeTinyAsrIntegrityManifest(binDir, 'win32');
  const tinyAsr = inspectPackagedTinyAsrCli({ platform: 'win32', resourcesPath });
  if (!tinyAsr.ok) {
    throw new Error(`afterPack: packaged win32 TinyASR integrity check failed: ${tinyAsr.reason}`);
  }
  const trimViolations = findWindowsPythonTrimViolations(path.join(resourcesPath, 'python'));
  if (trimViolations.length > 0) {
    throw new Error(
      `afterPack: packaged win32 Python fails the build-time trims (${trimViolations.length}): `
        + `${trimViolations.slice(0, 10).join('; ')}`,
    );
  }
  // Each child executable has its own DLL search directory. Never rely
  // on a developer's System32 installation or add Python to PATH.
  const pythonDir = path.join(resourcesPath, 'python');
  fs.copyFileSync(path.join(pythonDir, 'vcruntime140.dll'), path.join(binDir, 'vcruntime140.dll'));
  return manifestPath;
}

module.exports = Object.assign(afterPack, {
  afterPack,
  default: afterPack,
});
