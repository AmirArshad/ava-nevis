'use strict';

/**
 * Windows passes a click in the Action Center on only if the Start menu shortcut of the app names its toast activator.
 * The installer's shortcut does not, and the one that Electron adds beside it at the first message does not help.
 */

const path = require('node:path');

/** As `build.nsis.shortcutName` in package.json. */
const SHORTCUT_NAME = 'AvaNevis Audio Recorder & Transcriber.lnk';

const isSameText = (one, other) => String(one || '').toLowerCase() === String(other || '').toLowerCase();

/**
 * Adds the activator to the installer's shortcut of this very app. Another copy's shortcut stays as it is.
 * shortcut: an install for all users keeps its shortcut in ProgramData, which needs rights that the app does not have,
 * so a click in the Action Center does nothing there; let build/installer.nsh write the activator if that is reported.
 * @returns {boolean} whether the shortcut was changed
 */
function addActivatorToShortcut({
  shell, activatorClsid, isPackaged, platform = process.platform, isStore = process.windowsStore === true,
  execPath = process.execPath, env = process.env, logWarn = console.warn,
}) {
  if (platform !== 'win32' || !isPackaged || isStore || !env.APPDATA) return false;
  // app.getPath('appData') is another folder by now: see "Where the library is" in meeting-persistence.md.
  const shortcutPath = path.win32.join(env.APPDATA, 'Microsoft', 'Windows', 'Start Menu', 'Programs', SHORTCUT_NAME);
  let details;
  try {
    details = shell.readShortcutLink(shortcutPath);
  } catch {
    return false; // The person removed it, or the install is for all users.
  }
  if (!isSameText(details.target, execPath) || isSameText(details.toastActivatorClsid, activatorClsid)) return false;
  try {
    if (shell.writeShortcutLink(shortcutPath, 'update', { target: details.target, toastActivatorClsid: activatorClsid })) return true;
    logWarn('Could not prepare the Start menu shortcut for clicks on messages.');
  } catch (error) {
    logWarn('Could not prepare the Start menu shortcut for clicks on messages:', error?.message || error);
  }
  return false;
}

module.exports = { SHORTCUT_NAME, addActivatorToShortcut };
