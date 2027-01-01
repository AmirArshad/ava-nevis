'use strict';

/**
 * The look of the app, System, Light or Dark, in userData/appearance-preferences.json. Main keeps it,
 * because the window needs it before the page exists: nativeTheme then answers the page's
 * prefers-color-scheme, draws the menus and message boxes, and gives the window its own ground.
 */

const path = require('path');
const { writeFileAtomicSync } = require('../ai-addon/manifest-store');

const PREFERENCES_FILENAME = 'appearance-preferences.json';
const APPEARANCES = ['system', 'light', 'dark'];
/** --surface-0 of each look (tests/js/appearance.test.js keeps them the same). */
const WINDOW_GROUND = { dark: '#101214', light: '#eceff4' };

function createAppearance({ userDataPath, fs, nativeTheme, getWindows, assertTrustedRendererSender }) {
  const prefsPath = path.join(userDataPath, PREFERENCES_FILENAME);

  /** A missing or damaged file follows the system. */
  function read() {
    try {
      const { appearance } = JSON.parse(fs.readFileSync(prefsPath, 'utf8'));
      return APPEARANCES.includes(appearance) ? appearance : 'system';
    } catch (_error) {
      return 'system';
    }
  }

  const getWindowGround = () => WINDOW_GROUND[nativeTheme.shouldUseDarkColors ? 'dark' : 'light'];

  /** Call once, before the first window. */
  function apply() {
    nativeTheme.themeSource = read();
    nativeTheme.on('updated', () => {
      getWindows().forEach((window) => window.setBackgroundColor(getWindowGround()));
    });
  }

  function registerIpc(ipcMain) {
    ipcMain.handle('get-appearance', (event) => {
      assertTrustedRendererSender(event);
      return nativeTheme.themeSource;
    });
    ipcMain.handle('set-appearance', (event, appearance) => {
      assertTrustedRendererSender(event);
      if (!APPEARANCES.includes(appearance)) throw new TypeError('set-appearance takes system, light or dark.');
      nativeTheme.themeSource = appearance;
      // The look has changed also when it cannot be saved; the page then says so.
      fs.mkdirSync(userDataPath, { recursive: true });
      writeFileAtomicSync(fs, prefsPath, JSON.stringify({ appearance }, null, 2));
      return appearance;
    });
  }

  return { apply, registerIpc, getWindowGround };
}

module.exports = { createAppearance, WINDOW_GROUND };
