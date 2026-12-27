'use strict';

/**
 * The short changes of the library that are being saved: a title, a tag, the name of a speaker, a new recording.
 * Quit ends every Python process, so it waits a moment for these. One that hangs does not hold it up for long.
 */

const SAVE_LIMIT_MS = 3000;

function createLibraryChanges() {
  const running = new Set();

  /** Counts the change from now until it has ended, and gives the promise back. */
  function track(change) {
    running.add(change);
    const forget = () => running.delete(change);
    change.then(forget, forget);
    return change;
  }

  const hasActive = () => running.size > 0;

  /** Ends when nothing is being saved, also what began meanwhile, or at the limit. */
  async function whenSaved() {
    let timer;
    let isLate = false;
    const limit = new Promise((resolve) => {
      timer = setTimeout(() => { isLate = true; resolve(); }, SAVE_LIMIT_MS);
    });
    while (hasActive() && !isLate) {
      // eslint-disable-next-line no-await-in-loop
      await Promise.race([Promise.allSettled([...running]), limit]);
    }
    clearTimeout(timer);
  }

  return { track, hasActive, whenSaved };
}

module.exports = { createLibraryChanges, SAVE_LIMIT_MS };
