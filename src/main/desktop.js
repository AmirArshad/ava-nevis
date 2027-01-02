'use strict';

/**
 * The parts of Electron that the app uses: windows, dialogs, messages, tray. The Electron app takes them from
 * Electron. Under plain Node `src/helper/start.js` gives its own before it loads main.js.
 */

let given = null;

function useDesktop(parts) {
  given = parts;
}

const getDesktop = () => given || require('electron');

module.exports = { getDesktop, useDesktop };
