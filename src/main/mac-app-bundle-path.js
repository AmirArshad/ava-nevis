'use strict';

const path = require('path');

/** The `.app` directory that holds this app, or null when it does not run from one. */
function resolveMacAppBundlePath({
  resourcesPath = process.resourcesPath,
  execPath = process.execPath,
} = {}) {
  if (typeof resourcesPath === 'string' && resourcesPath.trim()) {
    const candidate = path.posix.resolve(resourcesPath.trim(), '..', '..');
    if (candidate.endsWith('.app')) {
      return candidate;
    }
  }
  if (typeof execPath === 'string' && execPath.trim()) {
    const candidate = path.posix.resolve(execPath.trim(), '..', '..', '..');
    if (candidate.endsWith('.app')) {
      return candidate;
    }
  }
  return null;
}

module.exports = { resolveMacAppBundlePath };
