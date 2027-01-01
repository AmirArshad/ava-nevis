'use strict';

/**
 * Keeps the computer from going to sleep by itself while model work or a download runs. The screen may still turn
 * off. The recorder has its own blocker with its own ID, so neither can release that of the other.
 *
 * On Linux Electron only asks services that GNOME and KDE have. Under Hyprland nobody answers, and Electron does not
 * say so. There systemd holds the sleep back as long as `cat` runs, which ends with the pipe, also when the app is killed.
 *
 * @param {object} deps
 * @param {import('electron').PowerSaveBlocker} deps.powerSaveBlocker
 * @param {typeof import('child_process').spawn} deps.spawn
 * @returns {<T>(work: Promise<T>) => Promise<T>} Holds the blocker until `work` ends, however it ends.
 */
function createKeepAwake({ powerSaveBlocker, spawn, platform = process.platform }) {
  let runningCount = 0;
  let blockerId = null;
  let releaseSystemd = null;

  function holdWithSystemd() {
    const child = spawn('systemd-inhibit', [
      '--what=sleep', '--mode=block', '--who=AvaNevis', '--why=Work in progress', 'cat',
    ], { stdio: ['pipe', 'ignore', 'ignore'] });
    // A computer without systemd has only what Electron does.
    child.on('error', (error) => console.warn('systemd-inhibit is not available:', error.message));
    child.stdin?.on('error', () => {});
    return () => child.stdin?.end();
  }

  function release() {
    runningCount -= 1;
    if (runningCount > 0) return;
    releaseSystemd?.();
    releaseSystemd = null;
    if (blockerId === null) return;
    const id = blockerId;
    blockerId = null;
    try {
      powerSaveBlocker.stop(id);
    } catch (error) {
      console.warn('Could not let the computer sleep again:', error?.message || error);
    }
  }

  return function keepAwake(work) {
    runningCount += 1;
    if (runningCount === 1) {
      try {
        if (platform === 'linux') releaseSystemd = holdWithSystemd();
        blockerId = powerSaveBlocker.start('prevent-app-suspension');
      } catch (error) {
        console.warn('Could not keep the computer awake:', error?.message || error);
      }
    }
    work.then(release, release);
    return work;
  };
}

module.exports = { createKeepAwake };
