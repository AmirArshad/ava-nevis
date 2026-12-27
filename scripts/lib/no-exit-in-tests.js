'use strict';

/**
 * Loaded into every test process by run-js-tests.js. A test file that calls `process.exit` before
 * its last test would count as passed, and the tests after the call would never run.
 * A worker thread loads this too, but there `process.exit` ends only the thread, so it stays as it is.
 */
if (require('node:worker_threads').isMainThread) {
  process.exit = (code) => {
    // Also when the caller catches the error below.
    process.exitCode = 1;
    throw new Error(`process.exit(${code ?? ''}) was called in a test process`);
  };
}
