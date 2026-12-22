'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const made = [];

// Each test file runs in its own process, so this comes after its last test, also when one failed.
process.on('exit', () => {
  for (const dir of made) {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    } catch (error) {
      console.error(`Could not remove ${dir}: ${error.message}`);
    }
  }
});

/** A new folder in the system temp folder, removed when the test file has finished. */
function makeTempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  made.push(dir);
  return dir;
}

module.exports = { makeTempDir };
