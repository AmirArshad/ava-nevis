'use strict';

// The note of the Microsoft Store version that an uninstall deletes the library: when it stands on the Record page, and
// what takes it away for good.

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadRendererPage, settle } = require('./renderer-page-helpers');

const STORE = { distributionMode: 'store', isStoreBuild: true, storeChannel: 'microsoft-store' };

async function open({ mode = STORE, meetings = [], exportUserDataZip = async () => ({ success: true, fileCount: 1, totalBytes: 10, filePath: 'out.zip' }), storage } = {}) {
  let progress;
  const toasts = [];
  const loaded = loadRendererPage({
    electronAPI: { getDistributionMode: async () => mode, exportUserDataZip: (...args) => exportUserDataZip((event) => progress(event), ...args), onDataExportProgress: (listener) => { progress = listener; return () => {}; } },
  });
  const { page, set, document, byId } = loaded;
  page.showAppToast = (message, tone) => toasts.push([message, tone]);
  if (storage) page.saveSettings(storage);
  byId('data-export-zip-modal').classList.add('hidden');
  page.setupStorageAndZipExportSettings();
  set({ meetings, recordingState: 'idle' });
  const box = page.createLibraryCopyNote();
  document.body.append(box);
  await settle();
  const press = async (label) => { box.querySelectorAll('button').find((button) => button.textContent === label).click(); await settle(); };
  return { ...loaded, box, press, toasts, isShown: () => box.classList.contains('is-shown'), isStored: () => page.loadSettings().libraryCopyNoteSeen === true };
}

const saved = [{ id: '1', title: 'Talk' }];

test('the note comes with the first saved recording and says what an uninstall deletes', async () => {
  const { page, set, box, isShown } = await open();
  assert.equal(isShown(), false, 'nothing was recorded yet');
  set({ recordingState: 'recording' });
  set({ meetings: saved });
  page.renderActivityList();
  assert.equal(isShown(), false, 'while recording');
  set({ recordingState: 'idle' });
  page.notifyRecordingStateChange('idle', 'recording');
  assert.equal(isShown(), true);
  assert.equal(box.querySelector('[role="status"]').textContent, 'Keep a copy of your libraryUninstalling AvaNevis deletes your library. Export it first to keep your recordings and transcripts.');
  assert.deepEqual(box.querySelectorAll('button').map((button) => button.textContent), ['Export', 'Close']);
  set({ recordingState: 'recording' });
  page.drawLibraryCopyNote();
  assert.equal(isShown(), false, 'the next recording takes it away');
});

test('somebody who has recordings already sees it at the start, until it was closed', async () => {
  const { page, press, isShown, isStored } = await open({ meetings: saved });
  assert.deepEqual([isShown(), isStored()], [true, false]);
  await press('Close');
  assert.deepEqual([isShown(), isStored()], [false, true]);
  page.renderActivityList();
  assert.equal(isShown(), false);
  assert.equal((await open({ meetings: saved, storage: { libraryCopyNoteSeen: true } })).isShown(), false, 'after a restart');
  assert.equal('libraryCopyNoteSeen' in page.window.settingsPreferencesHelpers.buildPortableSettingsSnapshot(page.loadSettings()), false);
});

test('no other version ever shows it', async () => {
  for (const mode of [
    { distributionMode: 'direct', isStoreBuild: false, storeChannel: 'direct' }, { ...STORE, storeChannel: 'mac-app-store' }, { ...STORE, storeChannel: 'flathub' },
    { ...STORE, storeChannel: 'unknown-store' }, null,
  ]) assert.equal((await open({ mode, meetings: saved })).isShown(), false, JSON.stringify(mode));
});

test('Export opens the export window, and the note goes once an export began', async () => {
  let finish;
  const { press, byId, isShown, isStored, toasts } = await open({
    meetings: saved,
    exportUserDataZip: (progress) => { progress({ phase: 'scanning', percent: 0 }); return new Promise((resolve) => { finish = resolve; }); },
  });
  await press('Export');
  assert.equal(byId('data-export-zip-modal').classList.contains('hidden'), false);
  assert.deepEqual([isShown(), isStored()], [true, false], 'nothing was exported yet');
  byId('data-export-zip-confirm-btn').click();
  await settle();
  assert.deepEqual([isShown(), isStored()], [false, true]);
  finish({ success: true, fileCount: 2, totalBytes: 10, filePath: 'out.zip', warnings: [{ message: 'One file was left out.' }] });
  await settle();
  // The line of the Storage page is out of sight here.
  assert.equal(toasts.length, 1);
  assert.match(toasts[0][0], /^Exported 2 files .*to out\.zip\. One file was left out\.$/);
});

test('a window that is closed again, or a file that was not chosen, keeps the note', async () => {
  const { press, byId, isShown, isStored } = await open({ meetings: saved, exportUserDataZip: async () => ({ success: false, cancelled: true }) });
  await press('Export');
  byId('data-export-zip-cancel-btn').click();
  assert.deepEqual([isShown(), isStored()], [true, false]);
  await press('Export');
  byId('data-export-zip-confirm-btn').click();
  await settle();
  assert.deepEqual([isShown(), isStored()], [true, false]);
});

test('an export from Settings leaves the note, and says nothing on the Record page', async () => {
  const { byId, isShown, toasts } = await open({ meetings: saved, exportUserDataZip: async (progress) => { progress({ phase: 'scanning' }); return { success: true, fileCount: 1, totalBytes: 1, filePath: 'out.zip' }; } });
  byId('storage-export-zip-btn').click();
  byId('data-export-zip-confirm-btn').click();
  await settle();
  assert.deepEqual([isShown(), toasts], [true, []]);
});
