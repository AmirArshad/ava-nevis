'use strict';

/** The ZIP export and the storage numbers leave Recently Deleted out, and the export says so. */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createStorageExportService } = require('../../src/main/storage-export-service');

const SECRET = 'words of a deleted recording';

function open(t, fsPromises = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-export-deleted-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const userData = path.join(root, 'userData');
  const bin = path.join(userData, 'recently-deleted');
  const target = path.join(root, 'export.zip');
  fs.mkdirSync(path.join(userData, 'recordings'), { recursive: true });
  fs.writeFileSync(path.join(userData, 'recordings', 'a.md'), 'kept words');
  fs.writeFileSync(path.join(userData, 'recordings', 'meetings.json'), '[]');
  const service = createStorageExportService({
    app: { getPath: () => userData, getVersion: () => '0.5.5' },
    fs: Object.create(fs, { promises: { value: Object.assign(Object.create(fs.promises), fsPromises) } }),
    shell: {},
    dialog: { showSaveDialog: async () => ({ canceled: false, filePath: target }) },
  });
  return {
    root, bin, target, service,
    addEntry(name, file = '0.md') {
      fs.mkdirSync(path.join(bin, name), { recursive: true });
      fs.writeFileSync(path.join(bin, name, file), SECRET);
    },
    async warnings() {
      const result = await service.exportUserDataZip({}, {});
      assert.equal(result.success, true, JSON.stringify(result));
      return result.warnings.map(({ code, message, names }) => ({ code, message, names }));
    },
  };
}

const leftOut = (message) => [{ code: 'RECENTLY_DELETED_LEFT_OUT', message, names: [] }];
const UNCHECKED = [{
  code: 'RECENTLY_DELETED_UNCHECKED', message: 'Recently Deleted could not be checked. Any recordings in it are not in the ZIP.', names: [],
}];

test('nothing of Recently Deleted gets into the ZIP, and it says how many recordings that are', async (t) => {
  const app = open(t);
  app.addEntry('abcdefgh1234');
  assert.deepEqual(await app.warnings(), leftOut('1 recording in Recently Deleted is not in the ZIP.'));
  const zip = fs.readFileSync(app.target);
  assert.ok(zip.includes('recordings/a.md'));
  for (const text of ['recently-deleted', 'abcdefgh1234', SECRET]) assert.equal(zip.includes(text), false, text);
});

test('unreadable entries count, what is already being removed and loose files do not', async (t) => {
  const app = open(t);
  for (const name of ['abcdefgh1234', 'bbbbbbbb', 'Not a token', '.cccccccc.removing', '.dddddddd.removing.2']) app.addEntry(name);
  fs.writeFileSync(path.join(app.bin, 'clock.json'), '{}');
  assert.deepEqual(await app.warnings(), leftOut('3 recordings in Recently Deleted are not in the ZIP.'));
});

test('without anything in it, the export says nothing', async (t) => {
  const app = open(t);
  assert.deepEqual(await app.warnings(), []);
  app.addEntry('.cccccccc.removing');
  assert.deepEqual(await app.warnings(), []);
});

test('a folder that cannot be read, is a link or is no folder is said to be unchecked', async (t) => {
  const denied = open(t, {
    readdir: async (dir, ...rest) => {
      if (path.basename(dir) === 'recently-deleted') throw Object.assign(new Error('denied'), { code: 'EACCES' });
      return fs.promises.readdir(dir, ...rest);
    },
  });
  denied.addEntry('abcdefgh1234');
  assert.deepEqual(await denied.warnings(), UNCHECKED);
  const linked = open(t);
  const elsewhere = path.join(linked.root, 'elsewhere');
  fs.mkdirSync(path.join(elsewhere, 'abcdefgh1234'), { recursive: true });
  fs.symlinkSync(elsewhere, linked.bin, 'junction');
  assert.deepEqual(await linked.warnings(), UNCHECKED);
  const file = open(t);
  fs.writeFileSync(file.bin, 'x');
  assert.deepEqual(await file.warnings(), UNCHECKED);
});

test('the storage number of Recordings and the total do not count it', async (t) => {
  const app = open(t);
  const before = await app.service.getStorageUsage();
  app.addEntry('abcdefgh1234');
  const after = await app.service.getStorageUsage();
  assert.deepEqual([after.recordings, after.totalBytes], [before.recordings, before.totalBytes]);
});
