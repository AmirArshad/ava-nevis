'use strict';

/**
 * Delete, restore, permanent delete and the clock check of Recently Deleted: one after the other, each while it
 * holds the maintenance gate as `library`. A quit waits for the one that runs. One that still waits does not
 * begin once the app is closing.
 */

const LIBRARY_GATE_WAIT_MS = 15_000;

/** An error reaches the page as text only, so the code leads it. `reason` is the text without the code. */
function createRefusal(code, reason) {
  return Object.assign(new Error(`${code}: ${reason}`), { code, reason, isLibraryRefusal: true });
}

function createLibraryActions({ recordingsMaintenanceGate = null, isQuitCommitted = () => false } = {}) {
  let last = Promise.resolve();
  let running = null;

  function refuseWhileQuitting() {
    if (isQuitCommitted()) throw createRefusal('QUIT_IN_PROGRESS', 'AvaNevis is closing.');
  }

  async function enterGate() {
    if (!recordingsMaintenanceGate) return;
    const admission = await recordingsMaintenanceGate.acquire('library', { waitForScanMs: LIBRARY_GATE_WAIT_MS });
    if (!admission.ok) throw createRefusal('RECORDINGS_MAINTENANCE_IN_PROGRESS', admission.message);
  }

  async function runInTurn(action) {
    refuseWhileQuitting();
    await enterGate();
    try {
      refuseWhileQuitting();
      running = Promise.resolve(action());
      return await running;
    } finally {
      running = null;
      recordingsMaintenanceGate?.release('library');
    }
  }

  /** Runs `action` when it is its turn. Rejects with a refusal when it may not begin. */
  function run(action) {
    const result = last.then(() => runInTurn(action));
    last = result.catch(() => {});
    return result;
  }

  return {
    run,
    isQuitting: () => isQuitCommitted(),
    hasActive: () => running !== null,
    whenSettled: async () => { await running?.catch(() => {}); },
  };
}

module.exports = { createLibraryActions };
