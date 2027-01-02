'use strict';

/** What Settings > Storage says when an action fails: plain words, raw text in the log and behind Details. */

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadRendererPage, settle } = require('./renderer-page-helpers');

const fromMain = (channel, text) => new Error(`Error invoking remote method '${channel}': Error: ${text}`);
const RAW = 'EIO at C:\\Users\\Robin\\AvaNevis\\data.bin';
const REDACTED = 'EIO at ~\\AvaNevis\\data.bin';

function openStorage(api = {}) {
  const log = [];
  const view = loadRendererPage({
    electronAPI: {
      getStorageUsage: async () => ({ totalBytes: 0, retiredWhisperCaches: [] }),
      openDataFolder: async () => ({ success: true }),
      clearTransientCaches: async () => ({ success: true, removedCount: 0, freedBytes: 0 }),
      removeRetiredWhisperCache: async () => ({ success: true, removed: true, freedBytes: 0 }),
      exportUserDataZip: async () => ({ success: true, fileCount: 1, totalBytes: 10, filePath: 'out.zip' }),
      listRecentlyDeleted: async () => ({ success: true, retentionDays: 30, totalBytes: 0, entries: [], unreadable: [] }),
      ...api,
    },
  });
  view.page.addLog = (message) => { log.push(message); };
  view.page.confirm = () => true;

  // Mount the two error elements in containers so Details can sit right after them.
  const statusWrap = view.document.createElement('div');
  statusWrap.append(view.byId('storage-action-status'));
  const modalBody = view.document.createElement('div');
  modalBody.append(view.byId('data-export-zip-error'));
  view.byId('data-export-zip-modal').append(modalBody);

  // The row of Recently Deleted goes after this one.
  const recordings = view.document.createElement('div');
  recordings.className = 'info-row';
  recordings.append(view.document.querySelector('[data-storage-category="recordings"]'));
  view.document.createElement('div').append(recordings);

  view.page.setupStorageAndZipExportSettings();

  const statusText = () => view.byId('storage-action-status').textContent;
  const statusDetails = () => statusWrap.querySelector('.error-details-text')?.textContent || '';
  const exportErrorText = () => view.byId('data-export-zip-error').textContent;
  const exportErrorDetails = () => modalBody.querySelector('.error-details-text')?.textContent || '';

  return { ...view, log, statusText, statusDetails, exportErrorText, exportErrorDetails };
}

test('failed storage usage calculation shows plain words, redacted Details and clears Details on retry', async () => {
  for (const [raw, sentence, details] of [
    [RAW, 'Could not calculate storage usage. Try again.', REDACTED],
    ['EACCES: permission denied, scandir', 'A folder could not be read. Close other programs that may use AvaNevis files, then try again.', 'EACCES: permission denied, scandir'],
    ['ENOENT: no such file or directory, stat', 'A folder could not be found. Restart AvaNevis, then try again.', 'ENOENT: no such file or directory, stat'],
  ]) {
    const view = openStorage({ getStorageUsage: async () => { throw fromMain('get-storage-usage', raw); } });
    await view.page.refreshStorageUsage();
    assert.deepEqual([view.statusText(), view.statusDetails()], [sentence, details]);
    assert.ok(view.log.includes(`${sentence} (${details})`));
  }

  let fail = true;
  const view = openStorage({
    getStorageUsage: async () => {
      if (fail) throw fromMain('get-storage-usage', RAW);
      return { totalBytes: 0, retiredWhisperCaches: [] };
    },
  });
  await view.page.refreshStorageUsage();
  assert.equal(view.statusDetails(), REDACTED);
  fail = false;
  view.byId('storage-refresh-btn').click();
  await settle();
  assert.deepEqual([view.statusText(), view.statusDetails()], ['', '']);
});

test('open data folder shows plain words for OS errors and rejected calls', async () => {
  const replyFail = openStorage({ openDataFolder: async () => ({ success: false, error: 'Failed to open path C:\\Users\\Robin\\AppData' }) });
  replyFail.byId('storage-open-folder-btn').click();
  await settle();
  assert.deepEqual(
    [replyFail.statusText(), replyFail.statusDetails()],
    ['The data folder could not be opened. Try again.', 'Failed to open path ~\\AppData'],
  );
  assert.ok(replyFail.log.includes('The data folder could not be opened. Try again. (Failed to open path ~\\AppData)'));

  const denied = openStorage({ openDataFolder: async () => { throw fromMain('open-data-folder', 'EACCES: permission denied'); } });
  denied.byId('storage-open-folder-btn').click();
  await settle();
  assert.deepEqual(
    [denied.statusText(), denied.statusDetails()],
    ['The data folder could not be opened. Check its permissions and close any programs using it, then try again.', 'EACCES: permission denied'],
  );
});

test('clearing transient caches keeps main plain sentences and wraps raw errors without hiding partial cleanup', async () => {
  for (const [code, error] of [
    ['CACHE_CLEAR_BUSY', 'Cannot clear temporary files while downloads, recordings, export, another cleanup, or local AI jobs are active.'],
    ['CACHE_CLEAR_STOPPED', 'AvaNevis is quitting. The temporary files that are left can be cleared next time.'],
  ]) {
    const view = openStorage({ clearTransientCaches: async () => ({ success: false, code, error }) });
    view.byId('storage-clear-caches-btn').click();
    await settle();
    assert.deepEqual([view.statusText(), view.statusDetails()], [error, '']);
  }

  for (const [raw, sentence, details] of [
    [RAW, 'Temporary files could not be cleared. Refresh storage usage to see what is left, then try again.', REDACTED],
    ['EBUSY: resource busy or locked, unlink', 'Not all temporary files could be cleared because a file is in use or access was denied. Close other programs that may use AvaNevis files, then try again.', 'EBUSY: resource busy or locked, unlink'],
    ['ENOENT: no such file or directory', 'Temporary files could not be cleared because a file was not found. Refresh storage usage, then try again.', 'ENOENT: no such file or directory'],
  ]) {
    const view = openStorage({ clearTransientCaches: async () => { throw fromMain('clear-transient-caches', raw); } });
    view.byId('storage-clear-caches-btn').click();
    await settle();
    assert.deepEqual([view.statusText(), view.statusDetails()], [sentence, details]);
    assert.ok(view.log.includes(`${sentence} (${details})`));
  }
});

test('removing a retired Whisper cache keeps plain refusals, hides jail paths and wraps raw errors', async () => {
  const row = { id: 'models--Systran--faster-whisper-small', label: 'Whisper small', formattedBytes: '1 B' };

  for (const [code, error] of [
    ['CACHE_CLEAR_BUSY', 'Cannot remove model files while downloads, recordings, export, cleanup of temporary files, or local AI jobs are active.'],
    ['RETIRED_WHISPER_CACHE_UNKNOWN', 'This is not a retired Whisper model folder.'],
  ]) {
    const view = openStorage({ removeRetiredWhisperCache: async () => ({ success: false, code, error }) });
    await view.page.removeRetiredWhisperCacheRow(row);
    assert.deepEqual([view.statusText(), view.statusDetails()], [error, '']);
  }

  const refused = openStorage({
    removeRetiredWhisperCache: async () => ({
      success: false,
      code: 'RETIRED_WHISPER_CACHE_REFUSED',
      error: 'Left in place: C:\\Users\\Robin\\.cache\\huggingface\\hub is a symbolic link or junction.',
    }),
  });
  await refused.page.removeRetiredWhisperCacheRow(row);
  assert.deepEqual(
    [refused.statusText(), refused.statusDetails()],
    [
      'Whisper small was not removed because its folder could not be verified. Nothing was deleted; remove it yourself if you no longer need it.',
      'Left in place: ~\\.cache\\huggingface\\hub is a symbolic link or junction.',
    ],
  );

  for (const [errOrReply, sentence, details] of [
    [{ success: false, code: 'RETIRED_WHISPER_CACHE_FAILED', error: 'EBUSY: resource busy or locked' }, 'Whisper small could not be removed because a file is in use or access was denied. Close other programs that may use it, then try again.', 'EBUSY: resource busy or locked'],
    [fromMain('remove-retired-whisper-cache', RAW), 'Whisper small could not be removed. Refresh storage usage to check what is left, then try again.', REDACTED],
  ]) {
    const view = openStorage({
      removeRetiredWhisperCache: async () => {
        if (errOrReply instanceof Error) throw errOrReply;
        return errOrReply;
      },
    });
    await view.page.removeRetiredWhisperCacheRow(row);
    assert.deepEqual([view.statusText(), view.statusDetails()], [sentence, details]);
    assert.ok(view.log.includes(`${sentence} (${details})`));
  }
});

test('data export keeps main plain sentences and wraps technical or rejected failures with clear no-file wording', async () => {
  for (const [code, error] of [
    ['EXPORT_ALREADY_IN_PROGRESS', 'A data export is already in progress.'],
    ['QUIT_IN_PROGRESS', 'AvaNevis is quitting.'],
    ['INVALID_EXPORT_DESTINATION', 'Choose a destination folder outside AvaNevis data storage.'],
    ['INSUFFICIENT_DISK_SPACE', 'Not enough free disk space on the destination drive. Free at least 2.5 GB more space and try again.'],
    ['LIBRARY_UNREADABLE', 'AvaNevis could not read the list of recordings. Another program may be using it. Try the export again.'],
    ['RECORDINGS_FOLDER_UNAVAILABLE', 'The recordings folder cannot be reached. If it is on another drive, connect that drive, then export again.'],
    ['EXPORT_FAILED', 'The destination drive is full. Free up space, then export again.'],
  ]) {
    const view = openStorage({ exportUserDataZip: async () => ({ success: false, code, error }) });
    view.page.openDataExportZipModal();
    view.byId('data-export-zip-confirm-btn').click();
    await settle();
    assert.deepEqual([view.exportErrorText(), view.exportErrorDetails()], [error, '']);
  }

  for (const [replyOrErr, sentence, details] of [
    [
      { success: false, code: 'EXPORT_FAILED', error: 'The ZIP could not be written (EACCES). Try again, or choose another folder.' },
      'No export file was written because access was denied or a file is in use. Close other programs that may use it, or choose another folder and try again.',
      'The ZIP could not be written (EACCES). Try again, or choose another folder.',
    ],
    [
      { success: false, code: 'EXPORT_FAILED', error: 'The ZIP could not be written (ENOENT). Try again, or choose another folder.' },
      'No export file was written because a folder or file could not be found. Choose another folder and try again.',
      'The ZIP could not be written (ENOENT). Try again, or choose another folder.',
    ],
    [
      fromMain('export-user-data-zip', 'ENOSPC: no space left on device, write'),
      'No export file was written because the disk is full. Free some space, or choose another drive and try again.',
      'ENOSPC: no space left on device, write',
    ],
    [
      fromMain('export-user-data-zip', RAW),
      'No export file was written. Try again, or choose another folder.',
      REDACTED,
    ],
  ]) {
    const view = openStorage({
      exportUserDataZip: async () => {
        if (replyOrErr instanceof Error) throw replyOrErr;
        return replyOrErr;
      },
    });
    view.page.openDataExportZipModal();
    view.byId('data-export-zip-confirm-btn').click();
    await settle();
    assert.deepEqual([view.exportErrorText(), view.exportErrorDetails()], [sentence, details]);
    assert.ok(view.log.includes(`${sentence} (${details})`));
    // Reopening the modal clears the error and its Details.
    view.page.openDataExportZipModal();
    assert.deepEqual([view.exportErrorText(), view.exportErrorDetails()], ['', '']);
  }
});

/** The size lines as index.html has them before the first reading. */
function sizeLines(view) {
  const lines = ['recordings', 'chat', 'searchIndex', 'aiModels', 'transientCaches'].map((id) => view.document.querySelector(`[data-storage-category="${id}"]`));
  lines.push(view.byId('storage-usage-total'));
  lines.forEach((line) => { line.textContent = 'Calculating…'; });
  return () => lines.map((line) => line.textContent);
}

test('the copy for a faster start has a line of its own below the models, only while there is one', async () => {
  let bytes = 0;
  const view = openStorage({ getStorageUsage: async () => ({ totalBytes: 3000, startCopy: { bytes, fileCount: 4 }, retiredWhisperCaches: [] }) });
  const models = view.document.createElement('div');
  models.className = 'info-row';
  models.append(view.document.querySelector('[data-storage-category="aiModels"]'));
  const list = view.document.createElement('div');
  list.append(models);
  const line = () => list.querySelector('.start-copy-storage');
  await view.page.refreshStorageUsage();
  assert.equal(line(), null);
  for (const [size, text] of [[708e6, '708 MB'], [709e6, '709 MB']]) {
    bytes = size;
    await view.page.refreshStorageUsage();
    assert.equal(line().querySelector('.info-value').textContent, text);
    assert.match(line().textContent, /^Faster transcription start.*sooner.*remove the model/);
    assert.deepEqual([...list.children], [models, line()]);
  }
  bytes = 0;
  await view.page.refreshStorageUsage();
  assert.equal(line(), null);
});

test('sizes that could not be read say so, and a later good reading takes the sentence away', async () => {
  let fail = true;
  const view = openStorage({
    getStorageUsage: async () => {
      if (fail) throw fromMain('get-storage-usage', RAW);
      return { totalBytes: 3000, categories: { recordings: 1000 }, recordings: 1000, retiredWhisperCaches: [] };
    },
  });
  const texts = sizeLines(view);
  await view.page.refreshStorageUsage();
  assert.deepEqual(texts(), Array(6).fill('Could not be read'));

  fail = false;
  await view.page.refreshStorageUsage();
  assert.equal(texts().at(-1), '3 KB');
  assert.equal(texts().includes('Could not be read'), false);
  assert.deepEqual([view.statusText(), view.statusDetails(), view.byId('storage-action-status').hidden], ['', '', true]);

  // A failure after that keeps the sizes from before.
  fail = true;
  await view.page.refreshStorageUsage();
  assert.equal(texts().at(-1), '3 KB');
  assert.equal(view.statusText(), 'Could not calculate storage usage. Try again.');
});

test('a good reading leaves the message of another action where it is', async () => {
  const view = openStorage();
  view.page.setStorageActionStatus('Data export cancelled.');
  await view.page.refreshStorageUsage();
  assert.equal(view.statusText(), 'Data export cancelled.');

  const failing = openStorage({ getStorageUsage: async () => { throw fromMain('get-storage-usage', RAW); } });
  await failing.page.refreshStorageUsage();
  failing.page.setStorageActionStatus('Data export cancelled.');
  failing.page.electronAPI.getStorageUsage = async () => ({ totalBytes: 0, retiredWhisperCaches: [] });
  await failing.page.refreshStorageUsage();
  assert.equal(failing.statusText(), 'Data export cancelled.');
});

test('the total says when Recently Deleted is missing in it', async () => {
  const view = openStorage({
    getStorageUsage: async () => ({ totalBytes: 3000, retiredWhisperCaches: [] }),
    listRecentlyDeleted: async () => ({ success: false, code: 'RECENTLY_DELETED_UNAVAILABLE', message: 'x' }),
  });
  await view.page.refreshStorageUsage();
  assert.equal(view.byId('storage-usage-total').textContent, '3 KB without Recently Deleted');
});

test('the keyboard stays in the export window: on Cancel export while it runs, on Export after a failure', async () => {
  let finish;
  const view = openStorage({
    exportUserDataZip: () => new Promise((resolve) => { finish = resolve; }),
    cancelDataExport: async () => ({ success: true }),
  });
  const { document, byId } = view;
  const modal = byId('data-export-zip-modal');
  const [title, cancel, cancelExport, confirm] = ['title', 'cancel-btn', 'cancel-export-btn', 'confirm-btn'].map((id) => byId(`data-export-zip-${id}`));
  const footer = document.createElement('div');
  footer.append(cancel, cancelExport, confirm);
  modal.append(footer);
  // The page finds elements by tag, and a disabled button is none that takes the focus.
  modal.querySelectorAll = (selector) => (selector.startsWith('button') ? footer.children.filter((button) => !button.disabled) : []);
  // In a browser every key reaches the document, also one from <body>.
  const press = (key, shiftKey = false) => document.fire('keydown', { key, shiftKey }).defaultPrevented;
  const tab = (shiftKey) => press('Tab', shiftKey);
  const focused = () => document.activeElement.id;

  const opener = document.createElement('button');
  view.page.openDataExportZipModal(opener);
  assert.equal(focused(), title.id);
  assert.deepEqual([tab(true), focused()], [true, confirm.id], 'back from the first stop to the last');
  assert.deepEqual([tab(), focused()], [true, cancel.id], 'and on to the first');
  assert.equal(tab(), false, 'the browser moves between the two buttons');

  // A click on plain text leaves the focus on <body>.
  document.activeElement = document.body;
  assert.deepEqual([tab(), focused()], [true, cancel.id]);
  document.activeElement = document.body;
  assert.equal(press('Escape'), true);
  assert.equal(modal.classList.contains('hidden'), true);
  assert.deepEqual([press('Escape'), tab()], [false, false], 'a closed window leaves the keys alone');
  view.page.openDataExportZipModal(opener);

  confirm.click();
  assert.equal(focused(), cancelExport.id);
  assert.deepEqual([press('Escape'), modal.classList.contains('hidden')], [false, false], 'Escape does not leave a running export');
  assert.deepEqual([tab(), focused()], [true, cancelExport.id], 'nothing else can be pressed');
  cancelExport.click();
  assert.equal(focused(), title.id, 'a disabled button loses the focus');
  assert.deepEqual([tab(), tab(true), focused()], [true, true, title.id]);
  finish({ success: false, code: 'EXPORT_FAILED', error: 'The destination drive is full. Free up space, then export again.' });
  await settle();
  assert.equal(focused(), confirm.id);

  confirm.click();
  finish({ success: true, cancelled: true });
  await settle();
  assert.ok(document.activeElement === opener, 'a closed window gives the focus back');
});

test('after the temporary files are cleared, the cards read again what is saved of stopped downloads', async () => {
  const asked = [];
  for (const removedCount of [0, 2]) {
    const view = openStorage({
      clearTransientCaches: async () => ({ success: true, removedCount, freedBytes: 5 }),
      getTranscriptionEngineStatus: async ({ engine }) => { asked.push(engine); return { engine, status: 'not-installed', models: [] }; },
    });
    asked.length = 0;
    view.run("startedDownloads = new Set(['summary:b']); setupDownloads.isPaused = true; saveSettings({ startedDownloads: ['summary:b'], onboardingDownloadStarted: true });");
    view.byId('storage-clear-caches-btn').click();
    await settle();
    assert.deepEqual(asked.sort(), removedCount ? ['parakeet', 'qwen3-asr', 'tinyasr'] : []);
    const isLeft = removedCount === 0;
    assert.equal(view.run("isDownloadStarted('summary:b')"), isLeft, 'a part of shared files that comes later is not this download');
    assert.equal(view.run('loadSettings().startedDownloads.length'), isLeft ? 1 : 0);
    assert.equal(view.run('isSetupDownloadPaused()'), isLeft);
  }
});
