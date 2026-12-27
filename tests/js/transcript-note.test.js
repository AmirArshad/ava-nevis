'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { writeTranscriptNote } = require('../../src/main/transcript-note');

function openFolder(t) {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-note-'));
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  return folder;
}

function failing(names) {
  const refuse = (code) => async () => { throw Object.assign(new Error(code), { code }); };
  return { promises: { ...fs.promises, ...Object.fromEntries(Object.entries(names).map(([name, code]) => [name, refuse(code)])) } };
}

for (const [disk, fileSystem] of [['with links', fs], ['without links', failing({ link: 'EPERM' })]]) {
  test(`a note that must not replace anything is written whole, on a disk ${disk}`, async (t) => {
    const note = path.join(openFolder(t), 'a.md');
    await writeTranscriptNote(fileSystem, note, 'the note', { keepExisting: true });
    assert.equal(fs.readFileSync(note, 'utf8'), 'the note');
    await writeTranscriptNote(fileSystem, note, 'a second note', { keepExisting: true });
    assert.equal(fs.readFileSync(note, 'utf8'), 'the note');
    await writeTranscriptNote(fileSystem, note, 'a third note');
    assert.equal(fs.readFileSync(note, 'utf8'), 'a third note');
    assert.deepEqual(fs.readdirSync(path.dirname(note)), ['a.md']);
  });
}

test('on a disk with links a transcript that comes at the last moment stays', async (t) => {
  const note = path.join(openFolder(t), 'a.md');
  const late = (name) => async (...args) => {
    fs.writeFileSync(note, 'the words of the user');
    return fs.promises[name](...args);
  };
  const fileSystem = { promises: { ...fs.promises, link: late('link'), rename: late('rename') } };
  await writeTranscriptNote(fileSystem, note, 'the note', { keepExisting: true });
  assert.equal(fs.readFileSync(note, 'utf8'), 'the words of the user');
  assert.deepEqual(fs.readdirSync(path.dirname(note)), ['a.md']);
});

test('a note is not written when it cannot be seen whether there is one', async (t) => {
  const folder = openFolder(t);
  const fileSystem = failing({ link: 'EPERM', access: 'EIO' });
  await assert.rejects(writeTranscriptNote(fileSystem, path.join(folder, 'a.md'), 'the note', { keepExisting: true }), { code: 'EIO' });
  assert.deepEqual(fs.readdirSync(folder), []);
});

for (const [letters, stem, number] of [
  ['ASCII', 'n'.repeat(252), 'e4bd1aa0a8ed282e'], ['multibyte', '\u4f1a'.repeat(84), '3098d0738b807329'],
]) {
  test(`the longest name that a disk takes gets its note, in ${letters} letters`, async (t) => {
    const folder = openFolder(t);
    const name = `${stem}.md`;
    assert.equal(Buffer.byteLength(name), 255);
    const unfinished = [];
    const fileSystem = {
      promises: {
        ...fs.promises,
        writeFile: (filePath, ...rest) => { unfinished.push(path.basename(filePath)); return fs.promises.writeFile(filePath, ...rest); },
      },
    };
    await writeTranscriptNote(fileSystem, path.join(folder, name), 'the note', { keepExisting: true });
    await writeTranscriptNote(fileSystem, path.join(folder, name), 'the second note');
    assert.equal(fs.readFileSync(path.join(folder, name), 'utf8'), 'the second note');
    await assert.rejects(writeTranscriptNote({ promises: { ...fileSystem.promises, ...failing({ rename: 'EACCES' }).promises, writeFile: fileSystem.promises.writeFile } },
      path.join(folder, name), 'the third note'), { code: 'EACCES' });
    assert.deepEqual(fs.readdirSync(folder), [name]);
    assert.deepEqual(unfinished.map((entry) => Buffer.byteLength(entry) <= 255), [true, true, true]);
    // recording_file_names.py finds what a crash leaves by this number (test_delete_whole_recording.py).
    assert.match(unfinished[0], new RegExp(`^\\.note-${number}\\.[0-9a-f]{8}\\.tmp$`));
  });
}
