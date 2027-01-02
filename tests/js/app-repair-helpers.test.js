'use strict';

// Windows deletes the library together with the Microsoft Store version. So no text there may send a person to install
// the app again, or to uninstall it, without the warning.

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const { MICROSOFT_STORE_ADVICE, getAppRepairAdvice, setAppRepairMode } = require('../../src/renderer/app-repair-helpers');
const { resolveDistributionMode } = require('../../src/main/distribution-mode');
const { describeImportFailure } = require('../../src/renderer/audio-import-helpers');
const { describeStartFailure } = require('../../src/renderer/recording-outcome-helpers');
const { describeTranscriptionError } = require('../../src/renderer/transcription-error-helpers');
const { ROOT } = require('./source-scan-helpers');

const modeOf = (processFlags, env = {}) => resolveDistributionMode({ isPackaged: true, processFlags, env, resourcesPath: null });
const DIRECT = modeOf({});
const STORE = modeOf({ windowsStore: true });

test.afterEach(() => setAppRepairMode(null));

test('the Store version is repaired in Windows, and says what deletes the recordings', () => {
  assert.match(MICROSOFT_STORE_ADVICE, /^Do not uninstall AvaNevis or select Reset, because both delete your recordings\..*select Repair\..*check the Microsoft Store for updates\.$/);
  assert.equal(getAppRepairAdvice(STORE), MICROSOFT_STORE_ADVICE);
  assert.equal(getAppRepairAdvice(DIRECT), 'Reinstall AvaNevis.');
});

test('a version that is not known, or from another store, gets words that are safe on all of them', () => {
  for (const mode of [null, undefined, {}, modeOf({}, { FLATPAK_ID: 'com.example.App' }), modeOf({ mas: true })]) {
    assert.match(getAppRepairAdvice(mode), /Do not uninstall it first, because that can delete your recordings\.$/);
  }
});

const PAGE_TEXTS = {
  'import without a reader': () => describeImportFailure({ code: 'IMPORT_DECODER_UNAVAILABLE' }, 'audio').sentence,
  'start without a file': () => describeStartFailure({ success: false, code: 'STARTUP_FAILED', message: 'FileNotFoundError: [Errno 2] No such file or directory' }, 'win32').message,
  'start without a recorder': () => describeStartFailure({ success: false, code: 'STARTUP_FAILED', reason: 'RECORDER_NOT_STARTED' }, 'win32').message,
  'start without desktop audio': () => describeStartFailure({ success: false, code: 'STARTUP_FAILED', reason: 'NO_DESKTOP_AUDIO_BACKEND' }, 'win32').message,
};

test('the page uses the words of the version that it belongs to', () => {
  for (const [name, read] of Object.entries(PAGE_TEXTS)) {
    setAppRepairMode(STORE);
    assert.ok(read().includes(MICROSOFT_STORE_ADVICE), `${name}: ${read()}`);
    setAppRepairMode(DIRECT);
    assert.ok(read().includes('Reinstall AvaNevis.'), `${name}: ${read()}`);
  }
  assert.ok(describeTranscriptionError('STORE_BUNDLED_RUNTIME_MISSING').message.includes(MICROSOFT_STORE_ADVICE));
});

test('main uses the words of the version that runs', () => {
  const read = (flags) => spawnSync(process.execPath, ['-e', `
    ${flags}
    const { createStoreBundledRuntimeMissingError, getOwnAppRepairAdvice } = require('./src/main/distribution-mode');
    const { SPEAKRS_PACKAGED_CLI_MISSING_MESSAGE } = require('./src/ai-addon/speakrs-cli-integrity');
    console.log(JSON.stringify([getOwnAppRepairAdvice(), SPEAKRS_PACKAGED_CLI_MISSING_MESSAGE, createStoreBundledRuntimeMissingError().message]));
  `], { cwd: ROOT, encoding: 'utf8' }).stdout;
  for (const text of JSON.parse(read('process.windowsStore = true;'))) assert.ok(text.includes(MICROSOFT_STORE_ADVICE), text);
  const [own, speakers] = JSON.parse(read(''));
  assert.equal(own, 'Reinstall AvaNevis.');
  assert.equal(speakers, 'Speaker Identification components are missing. Reinstall AvaNevis.');
});

test('no other file tells a person to install the app again', () => {
  // The helpers hold the two sentences. The rest is shown on a Mac or by the direct Windows and Linux versions only.
  // library-copy-note.js advises nothing: it warns that an uninstall of the Store version deletes the library.
  const ALLOWED = {
    'src/main-process/recording-preflight-helpers.js': 1,
    'src/main/parakeet/target.js': 1,
    'src/renderer/app-repair-helpers.js': 2,
    'src/renderer/library-copy-note.js': 1,
    'src/renderer/recording-controls.js': 2,
  };
  const found = {};
  const names = ['src', 'build/shared'].flatMap((dir) => fs.readdirSync(path.join(ROOT, dir), { recursive: true }).map((name) => `${dir}/${name.replaceAll('\\', '/')}`));
  for (const name of names) {
    if (!/\.(js|html)$/.test(name)) continue;
    const code = fs.readFileSync(path.join(ROOT, name), 'utf8').replace(/^\s*(?:\/\/|\*|\/\*).*$/gm, '');
    const count = [...code.matchAll(/\b(?:re|un)install(?:ing)? (?:AvaNevis|the app|it\.)/gi)].length;
    if (count) found[name] = count;
  }
  assert.deepEqual(found, ALLOWED);
});
