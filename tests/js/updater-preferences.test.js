'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const { makeTempDir } = require('./temp-dir');
const { changeUpdatePreferences, createUpdaterPreferences } = require('../../src/main/updater/preferences');

function folder(content) {
  const userDataPath = makeTempDir('avanevis-updater-prefs-');
  const file = path.join(userDataPath, 'updater-preferences.json');
  if (content !== undefined) fs.writeFileSync(file, content, 'utf8');
  return { userDataPath, file, preferences: createUpdaterPreferences({ userDataPath, fs }) };
}

const on = { autoCheck: true, autoDownload: false };
const onWithDownload = { autoCheck: true, autoDownload: true };
const off = { autoCheck: false, autoDownload: false };

test('checks are off only for a stored false, and download on only for a stored true with checks on', () => {
  const files = [
    [undefined, on],
    ['{ "autoDownload": true }', onWithDownload], // As 0.5.4 wrote it.
    ['{ "autoDownload": false }', on],
    ['{ "autoCheck": false }', off],
    ['{ "autoCheck": false, "autoDownload": true }', off],
    ['{ "autoCheck": true, "autoDownload": true }', onWithDownload],
    ['{ "autoCheck": "false", "autoDownload": "true" }', on],
    ['{ "autoCheck": 0, "autoDownload": 1 }', on],
    ['{ "autoCheck": null }', on],
    ['', on],
    ['{ "autoCheck": false', on],
    ['[false]', on],
    ['false', on],
    ['null', on],
  ];
  for (const [content, expected] of files) {
    assert.deepEqual(folder(content).preferences.read(), expected, String(content));
  }
});

test('both keys are written each time, atomically, and read back', () => {
  const { userDataPath, file, preferences } = folder();
  for (const value of [off, onWithDownload, on]) {
    preferences.write(value);
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), value);
    assert.deepEqual(createUpdaterPreferences({ userDataPath, fs }).read(), value);
  }
  assert.deepEqual(fs.readdirSync(userDataPath), ['updater-preferences.json']);
});

test('a save that fails leaves the earlier file and nothing beside it', () => {
  const content = '{ "autoCheck": false }';
  for (const method of ['writeFileSync', 'renameSync']) {
    const { userDataPath, file } = folder(content);
    const failing = {
      ...fs,
      [method](...args) {
        // A full disk can end a write in the middle; a rename that is refused has done nothing.
        if (method === 'writeFileSync') fs.writeFileSync(args[0], '{');
        throw Object.assign(new Error('refused'), { code: 'EPERM' });
      },
    };
    const preferences = createUpdaterPreferences({ userDataPath, fs: failing });
    assert.throws(() => preferences.write(onWithDownload), /refused/, method);
    assert.deepEqual(fs.readdirSync(userDataPath), ['updater-preferences.json'], method);
    assert.equal(fs.readFileSync(file, 'utf8'), content, method);
  }
});

test('without a user data folder the defaults are read and nothing is written', () => {
  const untouchable = new Proxy({}, { get: () => () => assert.fail('the file system was used') });
  const preferences = createUpdaterPreferences({ userDataPath: '', fs: untouchable });
  assert.deepEqual(preferences.read(), on);
  preferences.write(off);
});

test('a change keeps the other preference, except that checks off takes download with it', () => {
  assert.deepEqual(changeUpdatePreferences(onWithDownload, { autoCheck: false }), off);
  assert.deepEqual(changeUpdatePreferences(off, { autoCheck: true }), on);
  assert.deepEqual(changeUpdatePreferences(onWithDownload, { autoCheck: true }), onWithDownload);
  assert.deepEqual(changeUpdatePreferences(on, { autoDownload: true }), onWithDownload);
  assert.deepEqual(changeUpdatePreferences(onWithDownload, { autoDownload: false }), on);
  assert.deepEqual(changeUpdatePreferences(off, { autoDownload: false }), off);
});

test('automatic download cannot be turned on while checks are off', () => {
  assert.equal(changeUpdatePreferences(off, { autoDownload: true }), null);
});
