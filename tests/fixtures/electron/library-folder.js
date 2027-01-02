'use strict';

/** Says where Electron has the library before and after the call at the start of src/main.js. Opens no window. */
const fs = require('node:fs');
const path = require('node:path');
const { app } = require('electron');

app.dock?.hide();
app.setName('avanevis-folder-test');
app.whenReady().then(() => {
  const before = app.getPath('userData');
  app.setPath('cache', path.join(before, 'Cache'));
  fs.writeSync(1, `${JSON.stringify({ before, after: app.getPath('userData') })}\n`);
  app.exit(0);
});
