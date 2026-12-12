'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { extractFile, uncache } = require('@electron/asar');

const RETIRED_WHISPER_SITE_PACKAGES = Object.freeze([
  'faster_whisper',
  'ctranslate2',
  'ctranslate2.libs',
  'mlx_whisper',
  'torch',
]);

const RETIRED_WHISPER_BACKEND_FILES = Object.freeze([
  'backend/transcription/faster_whisper_transcriber.py',
  'backend/transcription/mlx_whisper_transcriber.py',
  'backend/transcription/whisper_transcriber.py',
  'backend/transcription/nvidia_dll_loader.py',
  'backend/test_transcribe.py',
]);

function assertNoRetiredWhisperArtifacts(resourcesDir) {
  const sitePackageDirs = [
    path.join(resourcesDir, 'python', 'Lib', 'site-packages'),
    path.join(resourcesDir, 'python', 'lib', 'python3.13', 'site-packages'),
  ];
  for (const siteDir of sitePackageDirs) {
    if (!fs.existsSync(siteDir)) {
      continue;
    }
    const entries = new Set(fs.readdirSync(siteDir));
    for (const retired of RETIRED_WHISPER_SITE_PACKAGES) {
      if (entries.has(retired)) {
        throw new Error(`Packaged Python site-packages still contains retired Whisper package: ${retired}`);
      }
    }
  }

  for (const rel of RETIRED_WHISPER_BACKEND_FILES) {
    const candidate = path.join(resourcesDir, ...rel.split('/'));
    if (fs.existsSync(candidate)) {
      throw new Error(`Packaged resources still contain retired Whisper backend file: ${rel}`);
    }
  }
}

function assertPackagedParakeetRenderer(resourcesDir, { checkRetiredArtifacts = true } = {}) {
  const archive = path.join(resourcesDir, 'app.asar');
  let renderer;
  try {
    uncache(archive);
    renderer = extractFile(archive, path.join('src', 'renderer', 'index.html')).toString('utf8');
  } catch (error) {
    throw new Error('Could not read the packaged transcription UI. Build the app from this checkout.', { cause: error });
  } finally {
    uncache(archive);
  }
  if (!/\bid=["']parakeet-engine-card["']/i.test(renderer)
      || /\bid=["'](?:ftue-modal|whisper-engine-card|whisper-retry-modal)["']|Whisper transcription model/i.test(renderer)) {
    throw new Error('The packaged app does not have the Parakeet-only setup UI. Rebuild it from this checkout.');
  }
  if (checkRetiredArtifacts) {
    assertNoRetiredWhisperArtifacts(resourcesDir);
  }
}

module.exports = {
  RETIRED_WHISPER_BACKEND_FILES,
  RETIRED_WHISPER_SITE_PACKAGES,
  assertNoRetiredWhisperArtifacts,
  assertPackagedParakeetRenderer,
};
