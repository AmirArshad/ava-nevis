'use strict';

/**
 * Shared gate that serializes recordings-directory mutations.
 *
 * Owners: idle | scan | recovery | start | library
 * - `library` is a delete, a restore, a permanent delete or the clock check of Recently Deleted
 * - start-recording waits briefly when the gate is held as scan or library, then reserves `start`
 * - start-recording rejects immediately while recovery holds the gate
 * - recovery waits briefly for an in-flight scan/start/library, then re-checks capture state
 * - a scan waits only for library, never for another scan or a start
 * - transfer() moves ownership without releasing to idle (recovery → scan for import)
 */

const LIBRARY_BUSY = Object.freeze({
  ok: false,
  code: 'RECORDINGS_MAINTENANCE_IN_PROGRESS',
  owner: 'library',
  message: 'Recordings are being moved or deleted. Wait a moment, then try again.',
});

function createRecordingsMaintenanceGate(options = {}) {
  const {
    scanWaitMs = 5000,
    setTimeoutFn = setTimeout,
    clearTimeoutFn = clearTimeout,
    nowFn = () => Date.now(),
  } = options;

  const VALID_OWNERS = new Set(['scan', 'recovery', 'start', 'library']);
  let owner = 'idle';
  /** @type {Set<() => void>} */
  const idleWaiters = new Set();

  function getOwner() {
    return owner;
  }

  function isIdle() {
    return owner === 'idle';
  }

  function notifyIdleWaiters() {
    for (const resolve of idleWaiters) {
      try {
        resolve();
      } catch (_) {
        // Waiter errors must not break release.
      }
    }
    idleWaiters.clear();
  }

  function tryAcquire(kind) {
    if (!VALID_OWNERS.has(kind)) {
      throw new Error(`Invalid recordings maintenance owner: ${kind}`);
    }
    if (owner !== 'idle') {
      return false;
    }
    owner = kind;
    return true;
  }

  function release(kind) {
    if (owner !== kind) {
      return false;
    }
    owner = 'idle';
    notifyIdleWaiters();
    return true;
  }

  /**
   * Atomically move ownership without passing through idle.
   * Used so recovery can hand off to scan/import without admitting start.
   */
  function transfer(fromKind, toKind) {
    if (!VALID_OWNERS.has(toKind)) {
      throw new Error(`Invalid recordings maintenance owner: ${toKind}`);
    }
    if (owner !== fromKind) {
      return false;
    }
    owner = toKind;
    return true;
  }

  function waitForIdle(timeoutMs) {
    if (owner === 'idle') {
      return Promise.resolve(true);
    }
    if (!(timeoutMs > 0)) {
      return Promise.resolve(false);
    }

    return new Promise((resolve) => {
      let settled = false;
      const finish = (value) => {
        if (settled) {
          return;
        }
        settled = true;
        idleWaiters.delete(onIdle);
        clearTimeoutFn(timer);
        resolve(value);
      };
      const onIdle = () => finish(true);
      const timer = setTimeoutFn(() => finish(false), timeoutMs);
      idleWaiters.add(onIdle);
      if (owner === 'idle') {
        finish(true);
      }
    });
  }

  function busyResult(currentOwner) {
    if (currentOwner === 'recovery') {
      return {
        ok: false,
        code: 'RECORDINGS_MAINTENANCE_IN_PROGRESS',
        owner: 'recovery',
        message: 'Interrupted-recording recovery is in progress.',
      };
    }
    if (currentOwner === 'start') {
      return {
        ok: false,
        code: 'RECORDING_START_IN_PROGRESS',
        owner: 'start',
        message: 'A recording is starting.',
      };
    }
    if (currentOwner === 'library') {
      return LIBRARY_BUSY;
    }
    return {
      ok: false,
      code: 'RECORDING_SCAN_IN_PROGRESS',
      owner: 'scan',
      message: 'Recording recovery scan is already running.',
    };
  }

  /** `waitForScanMs` is the wait behind a scan, a start or library, `waitForLibraryMs` the one behind library only. */
  async function acquire(kind, { waitForScanMs = 0, waitForLibraryMs = waitForScanMs } = {}) {
    const startedAt = nowFn();
    while (!tryAcquire(kind)) {
      const waitMs = { scan: waitForScanMs, start: waitForScanMs, library: waitForLibraryMs }[owner] || 0;
      const remaining = startedAt + waitMs - nowFn();
      if (remaining <= 0) {
        return busyResult(owner);
      }
      // eslint-disable-next-line no-await-in-loop
      await waitForIdle(remaining);
    }
    return { ok: true, owner: kind };
  }

  /**
   * Admission for start-recording: brief wait behind scan (or a brief rival
   * start reservation), then reserve `start` so recovery cannot race in before
   * capture state becomes non-idle.
   *
   * Waiting behind `start` matters for Cancel during gate wait: a discarded
   * Start A may briefly acquire after scan release, abort, and release — Start B
   * must be allowed to admit afterward instead of fail-fast.
   */
  async function admitStartRecording({ waitForScanMs = scanWaitMs } = {}) {
    if (owner === 'recovery') {
      return {
        ok: false,
        code: 'RECORDING_RECOVERY_IN_PROGRESS',
        owner: 'recovery',
        message: 'Finish or wait for interrupted-recording recovery before starting a new recording.',
      };
    }

    const deadline = nowFn() + Math.max(0, waitForScanMs);
    while (true) {
      if (tryAcquire('start')) {
        return { ok: true, owner: 'start' };
      }
      if (owner === 'recovery') {
        return {
          ok: false,
          code: 'RECORDING_RECOVERY_IN_PROGRESS',
          owner: 'recovery',
          message: 'Finish or wait for interrupted-recording recovery before starting a new recording.',
        };
      }
      if (nowFn() >= deadline) {
        if (owner === 'start') {
          return {
            ok: false,
            code: 'RECORDING_START_IN_PROGRESS',
            owner: 'start',
            message: 'A recording is starting.',
          };
        }
        if (owner === 'library') {
          return LIBRARY_BUSY;
        }
        return {
          ok: false,
          code: 'RECORDING_SCAN_IN_PROGRESS',
          owner: 'scan',
          message: 'Wait for recording recovery scan to finish before starting a new recording.',
        };
      }
      const remaining = deadline - nowFn();
      // eslint-disable-next-line no-await-in-loop
      await waitForIdle(remaining);
    }
  }

  return {
    getOwner,
    isIdle,
    tryAcquire,
    acquire,
    release,
    transfer,
    admitStartRecording,
    waitForIdle,
    scanWaitMs,
  };
}

module.exports = {
  createRecordingsMaintenanceGate,
};
