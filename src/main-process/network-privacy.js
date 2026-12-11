'use strict';

/**
 * Network privacy for the Electron shell (v0.5.0 H-16).
 *
 * Electron's built-in spellchecker downloads a Hunspell dictionary for the
 * system locale as soon as a session exists (measured on Linux; Electron
 * documents the same downloader for Windows). The request goes to
 * redirector.gvt1.com (Google), which redirects to a nearby Google cache,
 * with no user action. It starts when the session is created, so
 * `webPreferences.spellcheck: false` and a later `setSpellCheckerEnabled(false)`
 * do not stop it, and every session repeats it, including the `electron-updater`
 * partition. Electron also restores the locale default on each launch when the
 * stored list is empty, so the list has to be cleared every time.
 *
 * The fix is to clear the dictionary list in the `session-created` event,
 * which Electron emits in the same task that creates the session, before the
 * dictionary load reaches the network. The handler must stay synchronous:
 * clearing the list 50 ms later already lets the request out.
 *
 * macOS uses the system spellchecker and downloads nothing, so the list and
 * download-URL calls are no-ops there. `setSpellCheckerEnabled(false)` and
 * `spellcheck: false` still apply on macOS: spelling underlines are off on
 * every platform.
 *
 * Chromium's --disable-background-networking, --disable-component-update,
 * --disable-domain-reliability and --no-pings are not compiled into Electron
 * 46, so setting them would do nothing. Evidence: V0_5_QUALIFICATION.md (H-16).
 */

// Process-wide fallback for the dictionary downloader. The network service
// does not load file: URLs, so a dictionary load that still starts fails
// locally instead of contacting the default Google host.
const SPELLCHECK_DICTIONARY_DOWNLOAD_URL = 'file:///avanevis-spellcheck-dictionaries-disabled/';

function callSessionMethod(session, name, args, failures) {
  if (!session || typeof session[name] !== 'function') {
    return false;
  }
  try {
    session[name](...args);
    return true;
  } catch (error) {
    failures.push(`${name}: ${error && error.message ? error.message : error}`);
    return false;
  }
}

/**
 * Stop one session from loading or downloading spellcheck dictionaries.
 * Must run synchronously inside the `session-created` listener.
 */
function disableSessionSpellcheck(session, { logger = console } = {}) {
  const failures = [];
  // First: this is the call that cancels the pending dictionary load.
  const languagesCleared = callSessionMethod(session, 'setSpellCheckerLanguages', [[]], failures);
  const spellcheckDisabled = callSessionMethod(session, 'setSpellCheckerEnabled', [false], failures);
  const downloadUrlNeutralized = callSessionMethod(
    session,
    'setSpellCheckerDictionaryDownloadURL',
    [SPELLCHECK_DICTIONARY_DOWNLOAD_URL],
    failures,
  );
  if (failures.length > 0 && logger && typeof logger.warn === 'function') {
    logger.warn('Could not fully disable spellcheck dictionary downloads:', failures.join('; '));
  }
  return { languagesCleared, spellcheckDisabled, downloadUrlNeutralized };
}

/**
 * Apply the spellcheck policy to every session the app ever creates.
 * Call before `app.whenReady()` so the default session is covered too.
 */
function installSessionNetworkPrivacy(app, { logger = console } = {}) {
  if (!app || typeof app.on !== 'function') {
    return false;
  }
  app.on('session-created', (session) => {
    disableSessionSpellcheck(session, { logger });
  });
  return true;
}

/**
 * webPreferences for the main window. The renderer is sandboxed and isolated,
 * and its spellchecker stays off so it never asks the session for dictionaries.
 */
function buildMainWindowWebPreferences({ preloadPath } = {}) {
  if (typeof preloadPath !== 'string' || !preloadPath) {
    throw new TypeError('buildMainWindowWebPreferences requires a preloadPath.');
  }
  return {
    nodeIntegration: false,
    contextIsolation: true,
    sandbox: true,
    spellcheck: false,
    preload: preloadPath,
  };
}

module.exports = {
  SPELLCHECK_DICTIONARY_DOWNLOAD_URL,
  buildMainWindowWebPreferences,
  disableSessionSpellcheck,
  installSessionNetworkPrivacy,
};
