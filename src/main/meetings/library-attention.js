'use strict';

/**
 * The answer behind "Needs attention". Python reads the recordings folder without a lock and changes
 * nothing in it, so main sees to it that no delete, scan or other change of the library runs meanwhile.
 * Main adds what only it knows: a scan that failed, and why a recovery of this session failed.
 */

const MAX_TRIES = 3;

function createLibraryAttention({ runAttention, whenLibraryIsIdle, getMutationEpoch, getScanFailure, getRecoveryFailures }) {
  let inFlight = null;

  async function readSettledFolder() {
    let reply = null;
    for (let attempt = 0; attempt < MAX_TRIES; attempt += 1) {
      await whenLibraryIsIdle();
      const epoch = getMutationEpoch();
      reply = await runAttention();
      if (epoch === getMutationEpoch()) break;
    }
    return reply;
  }

  async function ask() {
    const reply = await readSettledFolder();
    const failures = getRecoveryFailures();
    return {
      ...reply,
      captures: reply.captures.map((capture) => (
        capture.kind === 'recoverable' && Object.hasOwn(failures, capture.folderName)
          ? { ...capture, failure: failures[capture.folderName] } : capture
      )),
      scanFailure: getScanFailure(),
    };
  }

  /** Questions that come while one is being answered get the same answer: it holds what changed meanwhile. */
  return function getLibraryAttention() {
    inFlight ??= ask().finally(() => { inFlight = null; });
    return inFlight;
  };
}

module.exports = { createLibraryAttention };
