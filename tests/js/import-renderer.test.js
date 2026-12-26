'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const path = require('node:path');
const { createElectronTestLaunch } = require('./electron-test-helpers');
test('sidebar opens History and the import dialog restores focus to its opener', { timeout: 60000 }, async (t) => {
  // A throwaway profile: never the default Electron user data folder.
  const launch = createElectronTestLaunch(
    path.join(__dirname, 'import-renderer-fixture.js'),
    { prefix: 'avanevis-import-renderer-' },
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
  const result = JSON.parse(output.split('IMPORT_RENDERER_RESULT ')[1]);
  assert.equal(result.historyOpened, true);
  assert.equal(result.opened, true); assert.equal(result.name, 'Long meeting.wav');
  assert.equal(result.focus, 'import-audio-tag'); assert.equal(result.inert, true);
  assert.equal(result.resultActionsHidden, true);
  assert.equal(result.languageCollapsed, true);
  assert.equal(result.call.transcriptionSelection.engine, 'parakeet');
  // H-2: the import sends the language chosen in the dialog (default Auto-detect).
  assert.equal(result.call.transcriptionSelection.language, 'auto');
  assert.equal(result.call.language, 'auto');
  assert.equal(result.resultTitle, 'Imported into History'); assert.equal(result.resultFocus, 'import-audio-open');
  assert.equal(result.activeStatus, 'Transcribing. You can play the audio now.');
  assert.equal(result.readyStatus, 'Transcript ready. You can play the audio now.');
  assert.equal(result.staleStatus, result.readyStatus);
  assert.equal(result.closed, true); assert.equal(result.restored, 'import-audio-rail-button');
  assert.equal(result.draftPreserved, true); assert.equal(result.returnedToEdit, true);
  assert.equal(result.finalFocus, 'cap-play-btn');
  assert.match(result.diskMessage, /Not enough free disk space/); assert.equal(result.diskRetry, 'Try again');
  assert.equal(result.retryResult, 'Imported into History');
  assert.match(result.placeholderText, /Your transcript will appear here/);
  assert.doesNotMatch(result.placeholderText, /recording was saved successfully/);
  assert.equal(result.hasActivity, true); assert.match(result.previousText, /A previous transcript/);
  assert.equal(result.cancelChip, 'Cancelled'); assert.equal(result.rowFocus, 'new');
  assert.equal(result.failedRetryVisible, true); assert.match(result.failedText, /transcription/i);
  assert.match(result.readyText, /Finished transcript/); assert.equal(result.readyRetryHidden, true);
  assert.equal(result.focusAfterDismiss, 'import-audio-button');
  assert.equal(result.alertCalled, false);
  assert.match(result.pickerMessage, /^Couldn’t choose a file\. Try again\./);
  assert.equal(result.immediateOpenId, 'fresh'); assert.equal(result.immediateOpenFocus, 'cap-play-btn');
  assert.deepEqual(result.shortWindowLayout, {
    dialogFits: true,
    bodyScrolls: true,
    bodyFitsWidth: true,
    footerVisible: true,
    footerStaysPut: true
  });
});
