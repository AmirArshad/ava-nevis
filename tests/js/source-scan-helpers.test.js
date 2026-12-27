'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { extractIpcHandlerSource, extractTopLevelFunctionSource, hasIpcHandler } = require('./source-scan-helpers');

test('a function and a handler are cut out whole, whatever stands inside them', () => {
  const first = "ipcMain.handle('first-channel', async (_event, { text = '(' }) => text.replace(/[(]/g, `${`{${text}`}`))";
  const second = "ipcMain.handle('second-channel', () => assertTrustedSender())";
  const inner = "async function clean({ text } = {}) {\n    return /[({]/.test(text) ? `${`}`}` : '}';\n  }";
  const files = [
    `/* FILE: src/a.js */\nconst ipcMain = 1;\n${first};\n${second};`,
    `/* FILE: src/b.js */\nconst ipcMain = 2;\nfunction create() {\n  ${inner}\n  return clean;\n}`,
  ];
  const source = files.join('\n');
  assert.equal(extractIpcHandlerSource(source, 'first-channel'), first);
  assert.equal(extractIpcHandlerSource(source, 'second-channel'), second);
  assert.equal(extractTopLevelFunctionSource(source, 'clean'), inner);
  assert.match(extractTopLevelFunctionSource(source, 'create'), /return clean;\n\}$/);
});

test('what is not in the source is an error and not an empty text', () => {
  const source = "function run() {} // stop\nipcMain.handle('run', run);";
  assert.throws(() => extractTopLevelFunctionSource(source, 'stop'), /No function stop/);
  assert.throws(() => extractIpcHandlerSource(source, 'stop'), /No ipcMain\.handle\('stop'\)/);
  assert.equal(hasIpcHandler(source, 'run'), true);
  assert.equal(hasIpcHandler(source, 'stop'), false);
});
