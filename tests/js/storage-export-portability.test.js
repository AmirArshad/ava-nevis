'use strict';

/** What the ZIP export leaves out, what it says about that, and that no file in it holds a folder of this computer. */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const { createStorageExportService, redactHostPathsInDiagnosticText } = require('../../src/main/storage-export-service');
const { buildTranscriptionPlaceholderMarkdown } = require('../../src/main-process/transcription-placeholder');

const HOST_PATHS = [
  'C:\\Users\\Jo Smith\\AppData\\Roaming\\AvaNevis\\models\\x.bin',
  'D:/Other User/data/x.bin',
  '\\\\?\\C:\\Users\\Jo Smith\\x.bin',
  '\\\\fileserver\\Team Share\\Jo Smith\\x.wav',
  '//fileserver/share/Jo/x.wav',
  '/Users/jo/Library/Application Support/AvaNevis/recordings/x.opus',
  '/home/jo/.config/AvaNevis/recordings/x.opus',
  'file:///home/jo/x.wav',
];
const TRACES = /Users|home\/jo|Jo Smith|Other User|fileserver|Team Share|Application Support|\.config|AppData/;

function library(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-export-portable-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const userData = path.join(root, 'userData');
  const recordings = path.join(userData, 'recordings');
  const target = path.join(root, 'out', 'export.zip');
  const write = (file, content, base = recordings) => {
    const full = path.join(base, file);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, typeof content === 'string' || Buffer.isBuffer(content) ? content : JSON.stringify(content));
    return full;
  };
  const service = (overrides = {}) => createStorageExportService({
    app: { getPath: () => userData, getVersion: () => '0.5.3' },
    dialog: { showSaveDialog: async () => ({ canceled: false, filePath: target }) },
    shell: { openPath: async () => '' },
    ...overrides,
  });
  const run = async (options = {}, overrides = {}) => {
    const result = await service(overrides).exportUserDataZip({}, options);
    if (!result.success) return { result };
    const out = path.join(root, 'extracted');
    const script = 'import sys, zipfile\nz = zipfile.ZipFile(sys.argv[1])\nassert z.testzip() is None\nz.extractall(sys.argv[2])';
    execFileSync(process.platform === 'win32' ? 'python' : 'python3', ['-c', script, target, out]);
    const files = new Map(fs.readdirSync(out, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => {
        const full = path.join(entry.parentPath, entry.name);
        return [path.relative(out, full).split(path.sep).join('/'), fs.readFileSync(full)];
      }));
    return { result, files, text: (name) => files.get(name).toString('utf8'), json: (name) => JSON.parse(files.get(name)) };
  };
  fs.mkdirSync(recordings, { recursive: true });
  return { root, userData, recordings, target, write, service, run };
}

const warning = (result, code) => (result.warnings || []).find((item) => item.code === code);

test('no exported file type holds a folder of this or another computer', async (t) => {
  const lib = library(t);
  const audio = lib.write('a.opus', 'audio');
  const own = path.join(lib.recordings, 'a.speakers.json');
  const spoken = 'We keep it in C:\\Users\\Shared\\plan and /srv/data/plan.';
  const failures = HOST_PATHS.map((item) => `Could not read ${item} (code 2)`);
  const escaped = JSON.stringify(HOST_PATHS);
  lib.write('a.md', `# Audio Transcript\n\n${spoken}\n`);
  lib.write('b.md', buildTranscriptionPlaceholderMarkdown({
    audioPath: 'b.opus', errorMessage: failures.slice(0, 2).join(' '),
  }));
  lib.write('a.speakers.json', {
    status: 'completed', audioPath: audio, segmentsPath: own, speakerCount: 2,
    segments: [{ start: 0, end: 1, speaker: 'Speaker 1', text: spoken }],
    speakerSegments: [{ start: 0, end: 1, speaker: 'Speaker 1' }],
    model: HOST_PATHS[0], warnings: failures, log: escaped, run: { command: HOST_PATHS.join(' '), outputPath: HOST_PATHS[1] },
  });
  lib.write('a.captions.json', { schemaVersion: 1, engine: HOST_PATHS[0], cues: [{ startMs: 0, endMs: 1, text: spoken }] });
  lib.write('a.summary.json', {
    summary: { summary: spoken, key_points: [spoken] }, metadata: { model: HOST_PATHS[5], note: failures.join(' ') },
  });
  lib.write('a.summary.md', `# Summary\n\n${spoken}\n`);
  lib.write('sub/run-record.json', { crash: failures, sourcePath: HOST_PATHS[6] });
  lib.write('meetings.corrupt.20260101_000000.json', [{ id: 'old', audioPath: audio, transcriptionError: failures[0] }]);
  lib.write('meetings.json', [{
    id: 'a', title: spoken, audioPath: audio, transcriptPath: path.join(lib.recordings, 'a.md'),
    transcriptionError: `${failures.join(' ')} ${escaped}`,
    ai: { summary: { error: escaped }, diarization: { segmentsPath: own, error: failures.join(' ') } },
  }]);
  lib.write('chat/threads.json', {
    schemaVersion: 1,
    threads: [{ id: 't1', title: 'Plan', messages: [{ id: 'm', role: 'assistant', content: spoken, failureReason: failures[0] }] }],
  }, lib.userData);
  const before = fs.readdirSync(lib.recordings).map((name) => [name, fs.statSync(path.join(lib.recordings, name)).mtimeMs]);

  const { result, files, json, text } = await lib.run({ settingsSnapshot: { language: 'en', lastProblem: failures[0] } });
  assert.deepEqual(result.warnings, []);
  for (const [name, bytes] of files) {
    const rest = bytes.toString('utf8').replaceAll(spoken, '').replaceAll(JSON.stringify(spoken).slice(1, -1), '');
    assert.doesNotMatch(rest, TRACES, name);
    assert.ok(!rest.includes(path.basename(lib.root)), name);
  }
  const speakers = json('recordings/a.speakers.json');
  assert.equal(speakers.audioPath, 'recordings/a.opus');
  assert.equal(speakers.segmentsPath, 'recordings/a.speakers.json');
  assert.equal(speakers.run.outputPath, undefined);
  assert.equal(speakers.warnings[0], 'Could not read [path] (code 2)');
  // What was said and written stays as it is, in every file.
  assert.equal(speakers.segments[0].text, spoken);
  assert.equal(json('recordings/a.captions.json').cues[0].text, spoken);
  assert.deepEqual(json('recordings/a.summary.json').summary, { summary: spoken, key_points: [spoken] });
  assert.equal(json('recordings/meetings.json')[0].title, spoken);
  assert.equal(json('chat/threads.json').threads[0].messages[0].content, spoken);
  for (const name of ['recordings/a.md', 'recordings/a.txt', 'recordings/a.summary.md']) assert.ok(text(name).includes(spoken), name);
  assert.match(text('recordings/b.md'), /\*\*Last error:\*\* Could not read \[path\]/);
  assert.equal(json('recordings/meetings.corrupt.20260101_000000.json')[0].audioPath, 'recordings/a.opus');
  assert.deepEqual(before, fs.readdirSync(lib.recordings).map((name) => [name, fs.statSync(path.join(lib.recordings, name)).mtimeMs]));
});

test('a sidecar without a path keeps its bytes and its time', async (t) => {
  const lib = library(t);
  const content = '{"cues":[{"startMs":0,"endMs":1.0,"text":"é"}]}';
  const file = lib.write('a.captions.json', content);
  fs.utimesSync(file, new Date(2024, 1, 3, 4, 5, 6), new Date(2024, 1, 3, 4, 5, 6));
  const { text } = await lib.run();
  assert.equal(text('recordings/a.captions.json'), content);
  const script = 'import sys, zipfile\nprint(zipfile.ZipFile(sys.argv[1]).getinfo(sys.argv[2]).date_time)';
  const time = execFileSync(process.platform === 'win32' ? 'python' : 'python3', ['-c', script, lib.target, 'recordings/a.captions.json'], { encoding: 'utf8' });
  assert.equal(time.trim(), '(2024, 2, 3, 4, 5, 6)');
});

test('redaction keeps the words around a path and leaves web addresses alone', () => {
  const redact = (text) => redactHostPathsInDiagnosticText(text, { privateRoots: ['C:\\Users\\Jo'], caseInsensitive: true });
  assert.equal(redact('Get https://huggingface.co/a/b and/or retry'), 'Get https://huggingface.co/a/b and/or retry');
  assert.equal(redact('No C:\\Users\\John\\x.bin here'), 'No [path] here');
  assert.equal(redact('open "/home/jo/a b/c.wav" failed'), 'open "[path]" failed');
  assert.equal(redact('failed:/tmp/x/y.wav, then stopped'), 'failed:[path] then stopped');
});

test('raw captures, leftovers of a delete and internal records stay out, and each lost recording is named', async (t) => {
  const lib = library(t);
  const capture = (stem, manifest, bytes = 8) => {
    if (manifest !== null) lib.write(`${stem}.capture/manifest.json`, manifest);
    lib.write(`${stem}.capture/mic.000001.pcm.part`, Buffer.alloc(bytes));
    lib.write(`${stem}.capture/session.lock`, '');
  };
  const track = (committedFrames) => ({ tracks: { mic: { committedFrames } } });
  capture('meeting_20260107_104555', { state: 'recording', ...track(9) });
  capture('unreadable', '{');
  capture('discarded', { state: 'discarded', ...track(9) });
  capture('empty', { state: 'error', ...track(0) }, 0);
  capture('not-committed', { state: 'error', ...track(0) });
  capture('orphan', null);
  capture('saved', { state: 'complete', ...track(9) });
  capture('mic-only', { state: 'complete', keepDesktopTrack: true, ...track(9) });
  capture('unsaved', { state: 'complete', ...track(9) });
  lib.write('saved.opus', 'audio');
  lib.write('old.pcm.tmp', Buffer.alloc(100));
  lib.write('saved.pcm.tmp', Buffer.alloc(100));
  lib.write('short.pcm.tmp', Buffer.alloc(44));
  lib.write('.a.opus.deleting.4711', 'deleted');
  lib.write('sub/.a.speakers.json.deleting.4711.1', '{}');
  lib.write('.library-leftovers-to-keep', '[]');
  lib.write('x.recovering.opus', 'staging');
  lib.write('capture_create.lock', '');

  const { result, files, json } = await lib.run();
  assert.deepEqual([...files.keys()].sort(), ['manifest.json', 'recordings/saved.opus', 'settings.json']);
  const left = warning(result, 'CAPTURE_LEFT_OUT');
  assert.deepEqual(left.names, ['Recording 2026-01-07 10:45', 'not-committed', 'old', 'unreadable', 'unsaved']);
  assert.match(left.message, /^5 recordings are not in the ZIP/);
  assert.deepEqual(json('manifest.json').warnings, result.warnings);
});

test('a damaged meetings.json, threads.json or sidecar goes in byte for byte, with a warning about folder names', async (t) => {
  for (const [library_, threads, sidecar] of [
    [Buffer.from('[{"id":"a","audioPath":"C:\\\\Users'), Buffer.from('{"threads":['), Buffer.from('{')],
    [Buffer.concat([Buffer.from('[{"title":"'), Buffer.from([0xff]), Buffer.from('"}]')]), Buffer.from('{"threads":{}}'), Buffer.from('')],
    [Buffer.from('{"other":1}'), Buffer.from('7'), Buffer.from('nul')],
  ]) {
    await t.test(library_.toString('latin1'), async (step) => {
      const lib = library(step);
      lib.write('meetings.json', library_);
      lib.write('a.speakers.json', sidecar);
      lib.write('chat/threads.json', threads, lib.userData);
      const { result, files } = await lib.run();
      assert.deepEqual(files.get('recordings/meetings.json'), library_);
      assert.deepEqual(files.get('chat/threads.json'), threads);
      assert.deepEqual(files.get('recordings/a.speakers.json'), sidecar);
      const damaged = warning(result, 'DAMAGED_FILE_INCLUDED');
      assert.deepEqual([...damaged.names].sort(), ['a.speakers.json', 'meetings.json', 'threads.json']);
      assert.match(damaged.message, /may contain folder names of this computer/);
    });
  }
});

test('a library with one broken entry is still made portable, with a warning', async (t) => {
  const lib = library(t);
  const audio = lib.write('a.opus', 'audio');
  lib.write('meetings.json', [null, { id: 'a', audioPath: audio }]);
  const { result, json } = await lib.run();
  assert.deepEqual(json('recordings/meetings.json'), [null, { id: 'a', audioPath: 'recordings/a.opus' }]);
  assert.deepEqual(warning(result, 'DAMAGED_FILE_INCLUDED').names, ['meetings.json']);
});

test('files that a delete removes during the export are skipped and named, and the ZIP is good', async (t) => {
  const lib = library(t);
  for (const name of ['a.opus', 'b.opus', 'b.speakers.json', 'b.md', 'c.opus']) lib.write(name, name.endsWith('.json') ? '{}' : name);
  let removed = false;
  const { result, files } = await lib.run({}, {
    sendToRenderer: (_channel, progress) => {
      if (progress.currentFile === 'recordings/a.opus' && !removed) {
        removed = true;
        fs.renameSync(path.join(lib.recordings, 'b.opus'), path.join(lib.recordings, '.b.opus.deleting.1'));
        fs.rmSync(path.join(lib.recordings, 'b.md'));
        fs.rmSync(path.join(lib.recordings, 'b.speakers.json'));
      }
    },
  });
  assert.equal(result.success, true);
  assert.deepEqual([...files.keys()].sort(), ['manifest.json', 'recordings/a.opus', 'recordings/c.opus', 'settings.json']);
  assert.deepEqual(warning(result, 'FILE_MISSING').names, ['b.md', 'b.opus', 'b.speakers.json']);
});

test('files and folders that the system does not let the app read are named', async (t) => {
  const lib = library(t);
  for (const name of ['a.opus', 'sub/locked.opus', 'locked.pcm.tmp', 'closed/b.opus']) lib.write(name, name);
  lib.write('chat/threads.corrupt.1.json', '{', lib.userData);
  const refuse = (full) => { throw Object.assign(new Error(`EPERM: ${full}`), { code: 'EPERM' }); };
  const promises = {
    ...fs.promises,
    lstat: async (full) => (/locked\.(?:opus|pcm\.tmp)$/.test(full) ? refuse(full) : fs.promises.lstat(full)),
    readdir: async (full, options) => (path.basename(full) === 'closed' ? refuse(full) : fs.promises.readdir(full, options)),
    readFile: async (full, options) => (/corrupt/.test(full) ? refuse(full) : fs.promises.readFile(full, options)),
  };
  const { result, files } = await lib.run({}, { fs: { ...fs, promises } });
  assert.ok(files.has('recordings/a.opus'));
  const unreadable = warning(result, 'FILE_UNREADABLE');
  assert.deepEqual(unreadable.names, ['closed', 'locked.pcm.tmp', 'sub/locked.opus', 'threads.corrupt.1.json']);
  assert.doesNotMatch(unreadable.message, TRACES);
});

test('a recordings folder that cannot be listed is named without its real name', async (t) => {
  const lib = library(t);
  const real = path.join(lib.root, 'JohnSmith-private');
  fs.renameSync(lib.recordings, real);
  fs.symlinkSync(real, lib.recordings, 'junction');
  const promises = {
    ...fs.promises,
    readdir: async (full, options) => {
      if (path.basename(full) === 'JohnSmith-private') throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
      return fs.promises.readdir(full, options);
    },
  };
  const { result } = await lib.run({}, { fs: { ...fs, promises } });
  assert.deepEqual(warning(result, 'FILE_UNREADABLE').names, ['recordings']);
});

test('a damaged chat file that the app set aside goes in, with a warning', async (t) => {
  const lib = library(t);
  lib.write('chat/threads.json', { schemaVersion: 2, threads: [] }, lib.userData);
  lib.write('chat/threads.corrupt.1797976383000.json', '{"threads":[', lib.userData);
  lib.write('chat/other.json', '{}', lib.userData);
  const { result, files, text } = await lib.run();
  assert.equal(text('chat/threads.corrupt.1797976383000.json'), '{"threads":[');
  assert.equal(files.has('chat/other.json'), false);
  assert.deepEqual(warning(result, 'DAMAGED_FILE_INCLUDED').names, ['threads.corrupt.1797976383000.json']);
});

test('a linked recordings folder is exported, and the ZIP may not go into its real location', async (t) => {
  const lib = library(t);
  const real = path.join(lib.root, 'big-drive', 'my recordings');
  fs.mkdirSync(real, { recursive: true });
  fs.rmdirSync(lib.recordings);
  fs.symlinkSync(real, lib.recordings, 'junction');
  lib.write('a.opus', 'audio');
  lib.write('meetings.json', [{ id: 'a', audioPath: path.join(lib.recordings, 'a.opus') }, { id: 'b', audioPath: path.join(real, 'a.opus') }]);

  for (const inside of [path.join(real, 'x.zip'), path.join(real, 'new', 'x.zip'), path.join(lib.recordings, 'x.zip')]) {
    const { result } = await lib.run({}, { dialog: { showSaveDialog: async () => ({ canceled: false, filePath: inside }) } });
    assert.equal(result.code, 'INVALID_EXPORT_DESTINATION', inside);
  }
  assert.deepEqual(fs.readdirSync(real).sort(), ['a.opus', 'meetings.json']);
  const { files, json } = await lib.run();
  assert.ok(files.has('recordings/a.opus'));
  assert.deepEqual(json('recordings/meetings.json').map((row) => row.audioPath), ['recordings/a.opus', 'recordings/a.opus']);
});
