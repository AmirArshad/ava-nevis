'use strict';

/**
 * Asks Python once in 24 hours to remove what is due in Recently Deleted: first after a scan of this launch
 * has succeeded, then while the app runs. It never runs beside a recording or a quit; then it stays due, and
 * the next hour or the next scan tries again. The page hears nothing of it.
 */

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
// The first screens of the app come first.
const DELAY_AFTER_SCAN_MS = 10_000;

function createClockCheck(context) {
  const { libraryActions, runLibraryCommand, isRecorderBusy, trackMutation, notifyMeetingsMutated } = context;
  let hourly = null;
  let lastRunAt = null;
  let checking = false;

  /** A computer clock that was set back must not put the next check off. */
  const isDue = () => lastRunAt === null || Date.now() < lastRunAt || Date.now() - lastRunAt >= DAY_MS;

  async function removeDueEntries() {
    // A recording may have started while the check waited for its turn.
    if (isRecorderBusy()) return;
    const { code, output } = await runLibraryCommand(['check-recently-deleted']);
    if (code !== 0) throw new Error(output.getStderr().trim() || `Python ended with ${code}`);
    output.assertStdoutWithinLimit();
    const answer = JSON.parse(output.getStdout());
    if (typeof answer?.ran !== 'boolean' || !Array.isArray(answer.purged)) throw new Error('the answer is not complete');
    if (answer.ran) lastRunAt = Date.now();
    if (answer.purged.length > 0) notifyMeetingsMutated({ action: 'purge' });
  }

  async function checkWhenDue() {
    if (checking || !isDue() || isRecorderBusy()) return;
    checking = true;
    try {
      await libraryActions.run(() => trackMutation(removeDueEntries));
    } catch (error) {
      if (!error.isLibraryRefusal) console.warn('The check of Recently Deleted failed:', error.message);
    } finally {
      checking = false;
    }
  }

  return function onScanSucceeded() {
    if (!hourly) {
      hourly = setInterval(checkWhenDue, HOUR_MS);
      hourly.unref?.();
    }
    if (isDue()) setTimeout(checkWhenDue, DELAY_AFTER_SCAN_MS).unref?.();
  };
}

module.exports = { createClockCheck };
