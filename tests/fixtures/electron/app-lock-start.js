'use strict';

/**
 * One start of the real src/main.js in Electron, up to its lock. Says "open" and ends before the first service, or
 * says "message" and stays there, as the message does until somebody presses OK. It never shows a window.
 */

const fs = require('node:fs');
const path = require('node:path');
const { app, dialog } = require('electron');

const SRC = path.join(__dirname, '../../../src');
const say = (text) => fs.writeSync(1, `${text}\n`);

app.dock?.hide();
app.setPath('userData', app.commandLine.getSwitchValue('user-data-dir'));
// An open message goes on answering other starts, which a blocked process would not do. So this one only never ends.
dialog.showMessageBoxSync = () => {
  app.exit = () => {};
  say('message');
  return 0;
};
const appLock = require(path.join(SRC, 'main/app-lock'));
const { takeAppLock } = appLock;
appLock.takeAppLock = (options) => {
  if (!takeAppLock({ ...options, waitMs: 200 })) return false;
  say('open');
  return process.exit(0);
};
require(path.join(SRC, 'main.js'));
