'use strict';

/**
 * The update preferences in userData/updater-preferences.json, and the rule between them:
 * while automatic checks are off, automatic download is off too.
 */

const path = require('path');

const PREFERENCES_FILENAME = 'updater-preferences.json';

/**
 * Checks are off only for a stored `false`, so a damaged file and a file without the key, as
 * 0.5.4 wrote it, keep them on. Download is on only for a stored `true`, and never with checks off.
 */
function normalizeUpdatePreferences(stored) {
  const autoCheck = stored?.autoCheck !== false;
  return { autoCheck, autoDownload: autoCheck && stored?.autoDownload === true };
}

/**
 * The preferences after `change`, or null when it asks for automatic download while checks
 * are off.
 */
function changeUpdatePreferences({ autoCheck, autoDownload }, change) {
  if (change.autoDownload === true && !autoCheck) {
    return null;
  }
  return normalizeUpdatePreferences({ autoCheck, autoDownload, ...change });
}

function createUpdaterPreferences({ userDataPath, fs, now = Date.now }) {
  const prefsPath = userDataPath ? path.join(userDataPath, PREFERENCES_FILENAME) : null;

  function read() {
    if (!prefsPath) {
      return normalizeUpdatePreferences(null);
    }
    try {
      return normalizeUpdatePreferences(JSON.parse(fs.readFileSync(prefsPath, 'utf8')));
    } catch (_error) {
      return normalizeUpdatePreferences(null);
    }
  }

  /** Writes both keys. Throws when they cannot be saved. */
  function write(preferences) {
    if (!prefsPath) {
      return;
    }
    const dir = path.dirname(prefsPath);
    if (typeof fs.mkdirSync === 'function') {
      fs.mkdirSync(dir, { recursive: true });
    }
    const tmpPath = path.join(
      dir,
      `${PREFERENCES_FILENAME}.tmp.${process.pid}.${now()}.${Math.random().toString(36).slice(2, 8)}`,
    );
    const payload = JSON.stringify(normalizeUpdatePreferences(preferences), null, 2);
    fs.writeFileSync(tmpPath, payload, 'utf8');
    fs.renameSync(tmpPath, prefsPath);
  }

  return { read, write };
}

module.exports = {
  changeUpdatePreferences,
  createUpdaterPreferences,
};
