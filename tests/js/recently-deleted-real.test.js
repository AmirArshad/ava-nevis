'use strict';

/** Delete, list, restore and "Delete all" from the page through the real channels to the real Python and back. */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

const { openLibrary } = require('./library-client-helpers');
const { open } = require('./recently-deleted-page-fixture');

const ROOT = path.join(__dirname, '..', '..');
const BACKEND = path.join(ROOT, 'backend');

/** The first Python that can run the library, or null: some hosted jobs have none with its packages. */
function findPython() {
  const own = process.platform === 'win32' ? path.join('.venv', 'Scripts', 'python.exe') : path.join('.venv', 'bin', 'python3');
  return [path.join(ROOT, own), 'python3', 'python']
    .find((python) => spawnSync(python, ['-c', 'import meeting_manager'], { cwd: BACKEND, timeout: 30_000 }).status === 0) ?? null;
}

const python = findPython();

function writeRecording(folder, id, title) {
  const base = path.join(folder, `meeting_${id}`);
  fs.writeFileSync(`${base}.opus`, `audio of ${title}`);
  fs.writeFileSync(`${base}.md`, `words of ${title}`);
  return {
    id, title, date: '2026-01-01T10:00:00', duration: '0:05', audioPath: `${base}.opus`, transcriptPath: `${base}.md`,
    transcriptionStatus: 'completed',
  };
}

const readAll = (folder) => Object.fromEntries(fs.readdirSync(folder).filter((name) => name.startsWith('meeting_')).sort()
  .map((name) => [name, fs.readFileSync(path.join(folder, name), 'utf8')]));

async function until(isTrue, what) {
  const end = Date.now() + 15_000;
  while (!isTrue()) {
    if (Date.now() > end) throw new Error(`It did not happen: ${what}`);
    await new Promise((resolve) => { setTimeout(resolve, 20); });
  }
}

test('a recording is deleted, listed, restored and deleted for good from the page', { skip: python ? false : 'no Python with the packages of the app' }, async (t) => {
  const library = openLibrary(t, {
    fs,
    getBackendModuleArgs: (moduleName, args) => ['-m', moduleName, ...args],
    spawnTrackedPython: (args) => spawn(python, args, { cwd: BACKEND }),
  });
  const folder = path.join(library.userData, 'recordings');
  fs.mkdirSync(folder);
  const rows = [writeRecording(folder, '20260102_100000', 'Second'), writeRecording(folder, '20260101_100000', 'First')];
  fs.writeFileSync(path.join(folder, 'meetings.json'), JSON.stringify(rows));
  const before = readAll(folder);

  const call = (channel) => async (...args) => {
    const answer = library.ask(channel, ...args);
    await answer.done;
    if (answer.error) throw answer.error;
    return answer.value;
  };
  const page = await open({
    isOpen: false,
    electronAPI: {
      listMeetings: call('list-meetings'),
      deleteMeeting: call('delete-meeting'),
      listRecentlyDeleted: call('list-recently-deleted'),
      restoreRecentlyDeleted: call('restore-recently-deleted'),
      deleteRecentlyDeleted: call('delete-recently-deleted'),
      deleteAllRecentlyDeleted: call('delete-all-recently-deleted'),
    },
  });
  const inHistory = () => page.byId('meeting-list').querySelectorAll('.meeting-item').map((item) => item.dataset.id);
  const remove = async (id) => {
    const done = page.page.deleteMeetingHandler(id);
    await until(() => page.dialog(), 'the question opens');
    await page.answer('delete');
    await done;
  };
  const press = async (label, isDone) => {
    await page.press(page.button(label));
    if (page.dialog()) await page.answer('delete');
    await until(() => isDone() && page.all('.recently-deleted-action').every((button) => button.getAttribute('aria-disabled') === null), label);
  };

  await remove('20260101_100000');
  assert.deepEqual([inHistory(), page.said().at(-1)], [['20260102_100000'], ['info', 'Moved “First” to Recently Deleted.']]);
  assert.deepEqual(Object.keys(readAll(folder)), ['meeting_20260102_100000.md', 'meeting_20260102_100000.opus']);
  await until(() => page.historyRow(), 'the row in History');

  await page.page.openRecentlyDeleted();
  assert.deepEqual(page.titles(), ['First']);
  assert.match(page.facts()[0], /30 days left/);

  await press('Restore', () => page.titles().length === 0 && inHistory().length === 2);
  assert.deepEqual(page.said().at(-1), ['success', '“First” was restored to History.']);
  assert.deepEqual(readAll(folder), before);

  await remove('20260101_100000');
  await remove('20260102_100000');
  await page.page.openRecentlyDeleted();
  assert.deepEqual(page.titles(), ['Second', 'First'], 'the last one deleted stands first');
  await press('Delete now', () => page.titles().length === 1);
  await press('Delete all', () => page.titles().length === 0);
  assert.deepEqual(fs.readdirSync(library.recentlyDeletedDir), ['clock.json']);
  assert.deepEqual([inHistory(), readAll(folder)], [[], {}]);
});
