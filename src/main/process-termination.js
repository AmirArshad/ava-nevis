'use strict';

const { execFile } = require('child_process');
const { signalProcessTree, signalOwnedProcessGroup } = require('../main-process/quit-lifecycle-helpers');

function terminateProcessBestEffort(proc) {
  if (!proc) {
    return Promise.resolve();
  }
  if (proc.exitCode !== null && proc.exitCode !== undefined || proc.signalCode) {
    if (process.platform !== 'win32') {
      signalOwnedProcessGroup(proc, 'SIGKILL');
    }
    return Promise.resolve();
  }

  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(waitTimeout);
      if (process.platform !== 'win32') {
        signalOwnedProcessGroup(proc, 'SIGKILL');
      }
      resolve();
    };

    if (typeof proc.once === 'function') {
      proc.once('close', finish);
      proc.once('error', finish);
    }

    const waitTimeout = setTimeout(finish, 15000);
    waitTimeout.unref?.();

    try {
      if (process.platform === 'win32' && proc.pid) {
        execFile('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { windowsHide: true }, () => {});
        return;
      }

      signalProcessTree(proc, 'SIGTERM');
      setTimeout(() => {
        if (!settled && proc && typeof proc.kill === 'function') {
          try {
            signalProcessTree(proc, 'SIGKILL');
          } catch (error) {
            // Best effort cleanup.
          }
        }
      }, 3000).unref?.();
    } catch (error) {
      finish();
    }
  });
}

module.exports = { terminateProcessBestEffort };
