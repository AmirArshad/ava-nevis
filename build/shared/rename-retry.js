'use strict';

// On Windows, antivirus or an indexer can briefly hold a file in a new tree, and one failed
// rename would discard a whole download. Both functions try for about a second.

const { setTimeout: wait } = require('node:timers/promises');

const TRANSIENT_RENAME_CODES = new Set(['EACCES', 'EBUSY', 'EPERM']);
const RENAME_ATTEMPTS = 10;
const RENAME_RETRY_DELAY_MS = 100;

const mayRetry = (error, attempt) => TRANSIENT_RENAME_CODES.has(error && error.code) && attempt < RENAME_ATTEMPTS;

/** Rejects with an AbortError when `cancelSignal` fires during a wait. */
async function renameWithRetry(from, to, fsModule, cancelSignal = null) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      fsModule.renameSync(from, to);
      return;
    } catch (error) {
      if (!mayRetry(error, attempt)) throw error;
    }
    await wait(RENAME_RETRY_DELAY_MS, undefined, cancelSignal ? { signal: cancelSignal } : {});
  }
}

/** For steps where nothing else may run in between. */
function renameWithRetrySync(from, to, fsModule) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      fsModule.renameSync(from, to);
      return;
    } catch (error) {
      if (!mayRetry(error, attempt)) throw error;
    }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, RENAME_RETRY_DELAY_MS);
  }
}

module.exports = { renameWithRetry, renameWithRetrySync };
