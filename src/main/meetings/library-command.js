'use strict';

/**
 * One run of `meeting_manager` that moves or removes recordings.
 *
 * Whoever changes the library keeps scans and recording starts waiting, so a run that hangs is ended. What it
 * left half done is settled by the next scan.
 *
 * Between two disks such a run copies the audio while it holds the lock of the library, and every other run of
 * Python gives up on that lock after 10 seconds. So main lets the others wait with `afterLibraryCommands`. A
 * library command itself waits for nothing in main, so the two cannot wait for each other.
 */

const LIBRARY_COMMAND_TIMEOUT_MS = 10 * 60 * 1000;
// How soon a run that waits notices that the app is closing.
const QUIT_LOOK_MS = 250;

function createLibraryCommand(context) {
  const {
    app, path, pythonConfig, spawnTrackedPython, getBackendModuleArgs, collectPythonProcessOutput, terminateProcessBestEffort,
    isQuitting = () => false,
  } = context;
  const running = new Set();

  /** Whoever waits for the library waits for each change of it, so one that hangs is ended and rejected. */
  function endWhenItHangs(python, reject) {
    const timer = setTimeout(async () => {
      try {
        await terminateProcessBestEffort(python);
      } catch (_) {
        // The caller hears of the time limit even if the process cannot be ended.
      }
      reject(new Error('The change of the recordings took too long and was stopped.'));
    }, LIBRARY_COMMAND_TIMEOUT_MS);
    timer.unref?.();
    python.on('close', () => clearTimeout(timer));
    python.on('error', () => clearTimeout(timer));
  }

  /** Resolves with the exit code and the output once Python has ended. */
  function runLibraryCommand(args) {
    const run = new Promise((resolve, reject) => {
      const recordingsDir = path.join(app.getPath('userData'), 'recordings');
      const python = spawnTrackedPython(
        getBackendModuleArgs('meeting_manager', ['--recordings-dir', recordingsDir, ...args]),
        { cwd: pythonConfig.backendPath },
      );
      const output = collectPythonProcessOutput(python, { jsonResult: true });
      endWhenItHangs(python, reject);
      python.on('close', (code) => resolve({ code, output }));
      python.on('error', reject);
    });
    running.add(run);
    const forget = () => running.delete(run);
    run.then(forget, forget);
    return run;
  }

  /** Ends when no library command runs, or when the app closes: then nothing may hold up the quit. */
  async function waitForLibraryCommands() {
    while (running.size > 0 && !isQuitting()) {
      let timer;
      const look = new Promise((resolve) => { timer = setTimeout(resolve, QUIT_LOOK_MS); });
      // eslint-disable-next-line no-await-in-loop
      await Promise.race([Promise.allSettled([...running]), look]);
      clearTimeout(timer);
    }
  }

  /** Calls `start` at once when no library command runs, else after it. */
  function afterLibraryCommands(start) {
    return running.size > 0 ? waitForLibraryCommands().then(start) : start();
  }

  return { runLibraryCommand, endWhenItHangs, waitForLibraryCommands, afterLibraryCommands };
}

module.exports = { createLibraryCommand, LIBRARY_COMMAND_TIMEOUT_MS };
