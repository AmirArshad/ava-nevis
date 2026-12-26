'use strict';

/**
 * One run of `meeting_manager` that moves or removes recordings.
 *
 * Whoever changes the library keeps scans and recording starts waiting, so a run that hangs is ended. What it
 * left half done is settled by the next scan.
 */

const LIBRARY_COMMAND_TIMEOUT_MS = 10 * 60 * 1000;

function createLibraryCommand(context) {
  const {
    app, path, pythonConfig, spawnTrackedPython, getBackendModuleArgs, collectPythonProcessOutput, terminateProcessBestEffort,
  } = context;

  /** Resolves with the exit code and the output once Python has ended. */
  return function runLibraryCommand(args) {
    return new Promise((resolve, reject) => {
      const recordingsDir = path.join(app.getPath('userData'), 'recordings');
      const python = spawnTrackedPython(
        getBackendModuleArgs('meeting_manager', ['--recordings-dir', recordingsDir, ...args]),
        { cwd: pythonConfig.backendPath },
      );
      const output = collectPythonProcessOutput(python, { jsonResult: true });
      const timer = setTimeout(async () => {
        try {
          await terminateProcessBestEffort(python);
        } catch (_) {
          // The caller hears of the time limit even if the process cannot be ended.
        }
        reject(new Error('The change of the recordings took too long and was stopped.'));
      }, LIBRARY_COMMAND_TIMEOUT_MS);
      timer.unref?.();
      python.on('close', (code) => {
        clearTimeout(timer);
        resolve({ code, output });
      });
      python.on('error', (error) => {
        clearTimeout(timer);
        reject(error);
      });
    });
  };
}

module.exports = { createLibraryCommand, LIBRARY_COMMAND_TIMEOUT_MS };
