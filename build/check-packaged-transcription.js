'use strict';

const path = require('node:path');
const { extractFile } = require('@electron/asar');

function assertPackagedParakeetRenderer(resourcesDir) {
  const archive = path.join(resourcesDir, 'app.asar');
  let renderer;
  try {
    renderer = extractFile(archive, path.join('src', 'renderer', 'index.html')).toString('utf8');
  } catch (error) {
    throw new Error('Could not read the packaged transcription UI. Build the app from this checkout.', { cause: error });
  }
  if (!/\bid=["']parakeet-engine-card["']/i.test(renderer)
      || /\bid=["'](?:ftue-modal|whisper-engine-card|whisper-retry-modal)["']|Whisper transcription model/i.test(renderer)) {
    throw new Error('The packaged app does not have the Parakeet-only setup UI. Rebuild it from this checkout.');
  }
}

module.exports = { assertPackagedParakeetRenderer };
