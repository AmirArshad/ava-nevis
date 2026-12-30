'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const path = require('node:path');
const { createElectronTestLaunch } = require('./electron-test-helpers');
test('the languages page works by keyboard, keeps the focus, and fits every width', { timeout: 60000 }, async (t) => {
  // A throwaway profile: never the default Electron user data folder.
  const launch = createElectronTestLaunch(
    path.join(__dirname, 'language-page-renderer-fixture.js'),
    { prefix: 'avanevis-language-page-' },
  );
  t.after(() => launch.cleanup());
  const output = await new Promise((resolve, reject) => {
    const child = spawn(launch.electronBinary, launch.args, { env: launch.env, windowsHide: true });
    const onAbort = () => {
      try { child.kill(); } catch (_err) {}
    };
    t.signal?.addEventListener('abort', onAbort, { once: true });
    const finish = (fn, value) => {
      t.signal?.removeEventListener('abort', onAbort);
      fn(value);
    };
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', (err) => finish(reject, err));
    child.on('close', (code) => (code ? finish(reject, new Error(stderr + stdout)) : finish(resolve, stdout)));
  });
  const result = JSON.parse(output.split('LANGUAGE_PAGE_RESULT ')[1]);
  assert.deepEqual(result.errors, []);
  assert.deepEqual([result.lineReached, result.opened, result.removeReached], [true, 'true', true]);
  assert.deepEqual([result.questionFocus, result.afterEscape], ['cancel', 'Remove language, Persian'], 'Escape gives the focus back');
  // Persian was the last line: the one before it takes the focus, and its model went with it.
  assert.deepEqual([result.afterRemoval, result.removedModels], ['line:ckb', ['tinyasr-fa']]);
  assert.deepEqual([result.addFocus, result.afterAdd], ['Search languages', 'line:fa']);
  assert.deepEqual(result.widths, { narrow: [], 800: [], 1200: [], 1600: [], 'text 125%': [] });
  assert.deepEqual(result.unnamed, []);
});
