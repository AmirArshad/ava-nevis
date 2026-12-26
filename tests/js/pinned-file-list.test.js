'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { readPinnedFileList } = require('../../scripts/lib/pinned-file-list');

const validList = () => ({
  upstreamRepository: 'someone/model',
  upstreamRevision: '1'.repeat(40),
  repository: 'avanevis/model',
  revision: '2'.repeat(40),
  totalSizeBytes: 30,
  files: [
    { path: 'a b.bin', sizeBytes: 10, sha256: 'a'.repeat(64) },
    { path: 'sub/c.json', sizeBytes: 20, sha256: 'c'.repeat(64) },
  ],
});

function listFile(t, content) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-pinned-list-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const filePath = path.join(directory, 'model.files.json');
  fs.writeFileSync(filePath, typeof content === 'string' ? content : JSON.stringify(content));
  return filePath;
}

test('every file of a list is checked in our copy and in the original', (t) => {
  const host = 'https://huggingface.co';
  const ours = `${host}/avanevis/model/resolve/${'2'.repeat(40)}`;
  const theirs = `${host}/someone/model/resolve/${'1'.repeat(40)}`;
  const first = { sizeBytes: 10, sha256: 'a'.repeat(64) };
  const second = { sizeBytes: 20, sha256: 'c'.repeat(64) };
  assert.deepEqual(readPinnedFileList(listFile(t, validList())), [
    { url: `${ours}/a%20b.bin`, ...first },
    { url: `${theirs}/a%20b.bin`, ...first },
    { url: `${ours}/sub/c.json`, ...second },
    { url: `${theirs}/sub/c.json`, ...second },
  ]);
});

test('names with dots in them are ordinary names', (t) => {
  const list = validList();
  list.repository = 'avanevis/model-0.6b.v3';
  list.files[1].path = 'sub.dir/..c.json';
  assert.equal(readPinnedFileList(listFile(t, list)).length, 4);
});

test('a malformed list stops with a sentence that names the fault', (t) => {
  const faults = [
    [(list) => { delete list.upstreamRepository; }, /"upstreamRepository" is not a repository written as owner\/name/],
    [(list) => { list.repository = 'model'; }, /"repository" is not a repository written as owner\/name/],
    [(list) => { delete list.upstreamRevision; }, /"upstreamRevision" is not a full 40-character commit/],
    [(list) => { delete list.revision; }, /"revision" is not a full 40-character commit/],
    [(list) => { list.revision = 'main'; }, /"revision" is not a full 40-character commit/],
    [(list) => { delete list.files; }, /"files" names no file/],
    [(list) => { list.files = []; list.totalSizeBytes = 0; }, /"files" names no file/],
    [(list) => { delete list.files[1].path; }, /file 2 has no path/],
    [(list) => { list.files[1] = null; }, /file 2 has no path/],
    [(list) => { list.files[1].path = 'a b.bin'; }, /a b\.bin is listed twice/],
    ...[undefined, 0, -10, 10.5, '10'].map((size) => [
      (list) => { list.files[0].sizeBytes = size; }, /a b\.bin has no size in whole bytes above zero/,
    ]),
    ...[undefined, 'a'.repeat(63), 'a'.repeat(65), 'g'.repeat(64), 'A'.repeat(64)].map((sha256) => [
      (list) => { list.files[0].sha256 = sha256; }, /a b\.bin has no SHA-256 of 64 lower-case hex characters/,
    ]),
    [(list) => { list.totalSizeBytes = 31; }, /"totalSizeBytes" is 31, but the files add up to 30/],
    ...['../..', './model', 'someone/..', 'someone/.'].flatMap((name) => ['upstreamRepository', 'repository'].map((key) => [
      (list) => { list[key] = name; }, new RegExp(`"${key}" has an empty, "\\." or "\\.\\." part`),
    ])),
    [(list) => { list.repository = list.upstreamRepository; }, /"repository" and "upstreamRepository" are the same/],
    [(list) => { list.repository = list.upstreamRepository; list.revision = list.upstreamRevision; },
      /"repository" and "upstreamRepository" are the same/],
    ...['../c.json', 'sub/../c.json', '/c.json', '//c.json', 'sub//c.json', 'sub/', './c.json', 'sub/.', '..'].map((name) => [
      (list) => { list.files[1].path = name; }, /^model\.files\.json: \S+ has an empty, "\." or "\.\." part in its path\.$/,
    ]),
    [(list) => { delete list.totalSizeBytes; }, /"totalSizeBytes" is undefined, but the files add up to 30/],
  ];
  for (const [damage, fault] of faults) {
    const list = validList();
    damage(list);
    const filePath = listFile(t, list);
    assert.throws(() => readPinnedFileList(filePath), (error) => {
      assert.match(error.message, fault);
      assert.match(error.message, /^model\.files\.json: /);
      return true;
    });
  }
});

test('a list that is missing or is not JSON stops with the file named', (t) => {
  const broken = listFile(t, '{ "files": [');
  assert.throws(() => readPinnedFileList(broken), /^Error: model\.files\.json: it cannot be read \(/);
  const missing = path.join(path.dirname(broken), 'gone.files.json');
  assert.throws(() => readPinnedFileList(missing), /^Error: gone\.files\.json: it cannot be read \(/);
  assert.throws(() => readPinnedFileList(listFile(t, 'null')), /"upstreamRepository" is not a repository/);
});
