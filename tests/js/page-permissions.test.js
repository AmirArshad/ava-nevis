'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const path = require('node:path');
const { promisify } = require('node:util');
const { createElectronTestLaunch } = require('./electron-test-helpers');

const MARKER = 'PAGE_PERMISSIONS ';

test('the page can use the microphone, play audio and copy, and nothing else that needs a permission', { timeout: 60_000 }, async (t) => {
  const launch = createElectronTestLaunch(path.join(__dirname, '../fixtures/electron/page-permissions.js'), { prefix: 'avanevis-page-permissions-' });
  t.after(launch.cleanup);
  const { stdout } = await promisify(execFile)(launch.electronBinary, launch.args, { env: launch.env, windowsHide: true, signal: t.signal });
  const line = stdout.split(/\r?\n/).find((item) => item.startsWith(MARKER));
  assert.ok(line, `no result:\n${stdout}`);
  const { copy, copied, ...result } = JSON.parse(line.slice(MARKER.length));
  assert.deepEqual(result, {
    namedMicrophones: true,
    heard: true,
    played: true,
    camera: 'NotAllowedError',
    cameraWithMicrophone: 'NotAllowedError',
    readClipboard: 'NotAllowedError',
    notifications: 'denied',
    place: 'denied',
  });
  if (copy === 'not tried') t.diagnostic('Copy was not tried: the clipboard holds something');
  else assert.deepEqual([copy, copied], ['allowed', 'copied by the page']);
});
