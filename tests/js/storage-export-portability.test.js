'use strict';

/** What the ZIP export leaves out, what it says about that, and that no file in it holds a folder of this computer. */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawn } = require('node:child_process');
const { Readable } = require('node:stream');

const { createStorageExportService, redactHostPathsInDiagnosticText } = require('../../src/main/storage-export-service');
const { buildTranscriptionPlaceholderMarkdown } = require('../../src/main-process/transcription-placeholder');
const { pythonCommand } = require('./python-command');

function runPython(args, options) {
  const [python, ...pythonArgs] = pythonCommand();
  return execFileSync(python, [...pythonArgs, ...args], options);
}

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
    runPython(['-c', script, target, out]);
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
  const time = runPython(['-c', script, lib.target, 'recordings/a.captions.json'], { encoding: 'utf8' });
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
  capture('recording_2026-01-07T10-45-55', null);
  capture('recording_2026-01-07T10-45-55-789Z', null);
  capture('orphan', null);
  capture('orphan-without-bytes', null, 0);
  lib.write('orphan-in-folder.capture/more/mic.pcm', 'audio');
  // A discard that could neither delete nor mark its manifest: it names audio, and no file is left.
  lib.write('discard-rest.capture/manifest.json', { state: 'recording', ...track(9) });
  lib.write('discard-rest.capture/session.lock', '');
  lib.write('odd-count.capture/manifest.json', { state: 'recording', ...track(null) });
  capture('saved', { state: 'complete', ...track(9) });
  capture('mic-only', { state: 'complete', keepDesktopTrack: true, ...track(9) });
  capture('saved-mic-only', { state: 'complete', keepDesktopTrack: true, ...track(9) });
  lib.write('saved-mic-only.opus', 'audio');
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
  assert.deepEqual([...files.keys()].sort(), ['manifest.json', 'recordings/saved-mic-only.opus', 'recordings/saved.opus', 'settings.json']);
  const left = warning(result, 'CAPTURE_LEFT_OUT');
  assert.deepEqual(left.names, ['Recording 2026-01-07 10:45', 'not-committed', 'odd-count', 'old', 'unreadable', 'unsaved']);
  const kept = warning(result, 'DESKTOP_AUDIO_LEFT_OUT');
  assert.deepEqual(kept.names, ['mic-only', 'saved-mic-only']);
  assert.match(kept.message, /^2 recordings were saved without all of their desktop audio/);
  assert.match(left.message, /^6 recordings are not in the ZIP/);
  const lost = warning(result, 'AUDIO_WITHOUT_INDEX');
  assert.deepEqual(lost.names.length, 4);
  assert.deepEqual(lost.names.filter((name) => !name.startsWith('Recording 2026-01-07')), ['orphan', 'orphan-in-folder']);
  assert.match(lost.message, /^4 folders contain audio without a recording index/);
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

/** Every byte of the ZIP belongs to an entry that is listed: nothing of a skipped file is left between them. */
function assertNoRest(lib, files) {
  const script = [
    'import sys, zipfile', 'z = zipfile.ZipFile(sys.argv[1])', 'end = 0',
    'for i in sorted(z.infolist(), key=lambda i: i.header_offset):',
    '    assert i.header_offset == end, i.filename',
    '    end += 30 + len(i.filename.encode()) + 20 + i.compress_size + 24',
    'assert z.start_dir == end',
  ].join('\n');
  runPython(['-c', script, lib.target]);
  assert.deepEqual(fs.readdirSync(path.dirname(lib.target)), ['export.zip']);
  assert.equal(JSON.parse(files.get('manifest.json')).files.length, files.size - 1);
}

/** Another process that holds `file`: not to be opened at all, or not to be read from `offset` on. */
async function holdFile(t, file, offset = null) {
  const script = offset === null
    ? 'import ctypes, sys\nf = ctypes.windll.kernel32.CreateFileW(sys.argv[1], 0x80000000, 0, None, 3, 0, None)\nassert f not in (-1, 0xffffffff)'
    : 'import msvcrt, sys\nf = open(sys.argv[1], "r+b")\nf.seek(int(sys.argv[2]))\nmsvcrt.locking(f.fileno(), msvcrt.LK_NBLCK, 1000)';
  const [python, ...pythonArgs] = pythonCommand();
  const child = spawn(python, [...pythonArgs, '-c', `${script}\nprint("held", flush=True)\nsys.stdin.read()`, file, String(offset)], { windowsHide: true });
  const closed = new Promise((resolve) => { child.once('close', resolve); });
  t.after(async () => { child.stdin.end(); await closed; });
  await Promise.race([
    new Promise((resolve) => { child.stdout.once('data', resolve); }),
    closed.then((code) => { throw new Error(`The holder ended with ${code}`); }),
  ]);
}

test('Windows: a file that another program locks is skipped and named, also when only its middle is locked', { skip: process.platform !== 'win32' }, async (t) => {
  const lib = library(t);
  const names = ['a.opus', 'b.opus', 'c.opus', 'c.wav', 'd.md', 'd.speakers.json', 'e.opus'];
  for (const name of names) lib.write(name, Buffer.alloc(400000, name));
  lib.write('meetings.json', [{ id: 'd', audioPath: 'd.opus', transcriptPath: 'd.md' }]);
  // Released before the folder of the test goes.
  await t.test('while the files are held', async (step) => {
    await Promise.all([
      holdFile(step, path.join(lib.recordings, 'b.opus')),
      holdFile(step, path.join(lib.recordings, 'c.opus'), 300000),
      holdFile(step, path.join(lib.recordings, 'c.wav'), 300000),
      holdFile(step, path.join(lib.recordings, 'd.md')),
      holdFile(step, path.join(lib.recordings, 'd.speakers.json')),
    ]);
    const { result, files } = await lib.run();
    assert.equal(result.success, true, result.error);
    assert.deepEqual([...files.keys()].sort(), ['manifest.json', 'recordings/a.opus', 'recordings/e.opus', 'recordings/meetings.json', 'settings.json']);
    assert.deepEqual(files.get('recordings/e.opus'), Buffer.alloc(400000, 'e.opus'));
    const unreadable = warning(result, 'FILE_UNREADABLE');
    assert.deepEqual(unreadable.names, ['b.opus', 'c.opus', 'c.wav', 'd.md', 'd.speakers.json']);
    assert.ok(!JSON.stringify(result.warnings).includes(path.basename(lib.root)));
    assert.equal(warning(result, 'FILE_MISSING'), undefined);
    assertNoRest(lib, files);
  });
});

test('macOS and Linux: a file without read permission is skipped and named', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, async (t) => {
  const lib = library(t);
  for (const name of ['a.opus', 'b.opus', 'b.md', 'c.opus']) lib.write(name, name);
  for (const name of ['b.opus', 'b.md']) fs.chmodSync(path.join(lib.recordings, name), 0);
  const { result, files } = await lib.run();
  assert.deepEqual([...files.keys()].sort(), ['manifest.json', 'recordings/a.opus', 'recordings/c.opus', 'settings.json']);
  assert.deepEqual(warning(result, 'FILE_UNREADABLE').names, ['b.md', 'b.opus']);
  assertNoRest(lib, files);
});

/** The disk fails while `names` are read: after `chunks` good chunks of 64 KiB. */
function failReads(t, names, { chunks = 3, code = 'EIO' } = {}) {
  const open = fs.promises.open;
  t.mock.method(fs.promises, 'open', async (file, ...rest) => {
    const handle = await open(file, ...rest);
    if (!names.includes(path.basename(file))) return handle;
    let left = chunks;
    return {
      close: () => handle.close(),
      createReadStream: () => new Readable({
        read() {
          left -= 1;
          if (left >= 0) this.push(Buffer.alloc(65536, 'x'));
          else this.destroy(Object.assign(new Error(`${code}: read '${file}'`), { code, syscall: 'read' }));
        },
      }),
    };
  });
}

test('a file that fails in the middle leaves nothing in the ZIP, and the rest follows', async (t) => {
  for (const chunks of [0, 1, 40]) {
    await t.test(`after ${chunks} chunks`, async (step) => {
      const lib = library(step);
      for (const name of ['a.opus', 'b.opus', 'b.wav', 'c.opus', 'c.wav']) lib.write(name, Buffer.alloc(200000, name));
      failReads(step, ['b.opus', 'b.wav'], { chunks });
      const { result, files } = await lib.run();
      assert.equal(result.success, true, result.error);
      assert.deepEqual(warning(result, 'FILE_UNREADABLE').names, ['b.opus', 'b.wav']);
      assert.deepEqual(files.get('recordings/c.wav'), Buffer.alloc(200000, 'c.wav'));
      assertNoRest(lib, files);
    });
  }
});

test('a full disk, a failed write and a lack of file handles still fail the export, without a folder in the message', async (t) => {
  const { Writable } = require('node:stream');
  const systemError = (code, syscall) => Object.assign(new Error(`${code}: ${syscall} 'C:\\Users\\Jo Smith\\x.zip'`), { code, syscall });
  for (const [name, setUp] of [
    ['disk full', () => {
      let written = 0;
      return { createWriteStream: () => new Writable({ write(chunk, _, done) { written += chunk.length; done(written > 100000 ? systemError('ENOSPC', 'write') : null); } }) };
    }],
    ['write fails', () => ({ createWriteStream: () => new Writable({ write(chunk, _, done) { done(systemError('EIO', 'write')); } }) })],
    ['the unfinished entry cannot be cut off', (step) => {
      failReads(step, ['b.opus']);
      return { promises: { ...fs.promises, truncate: async () => { throw systemError('EIO', 'ftruncate'); } } };
    }],
    ['the last step fails', () => ({ promises: { ...fs.promises, rename: async () => { throw systemError('EPERM', 'rename'); } } })],
    ['no file handles', (step) => { failReads(step, ['b.opus'], { code: 'EMFILE' }); return {}; }],
    ['the folder cannot be made', () => ({ promises: { ...fs.promises, mkdir: async () => { throw systemError('EPERM', 'mkdir'); } } })],
    ['the list of recordings is locked', () => ({ promises: { ...fs.promises, readFile: async (file, ...rest) => (path.basename(file) === 'meetings.json' ? Promise.reject(systemError('EBUSY', 'open')) : fs.promises.readFile(file, ...rest)) } })],
  ]) {
    await t.test(name, async (step) => {
      const lib = library(step);
      step.mock.method(console, 'error', () => {});
      for (const file of ['a.opus', 'b.opus', 'c.wav']) lib.write(file, Buffer.alloc(300000, file));
      lib.write('meetings.json', []);
      const { result } = await lib.run({}, { fs: { ...fs, ...setUp(step) } });
      assert.equal(result.success, false);
      assert.ok(result.code && result.error);
      assert.doesNotMatch(result.error, TRACES);
      assert.equal(result.warnings, undefined);
      if (fs.existsSync(path.dirname(lib.target))) assert.deepEqual(fs.readdirSync(path.dirname(lib.target)), []);
    });
  }
});

test('a recordings folder that leads to a missing drive is an error, and no folder at all is a warning', async (t) => {
  const lib = library(t);
  fs.rmdirSync(lib.recordings);
  const none = await lib.run();
  assert.equal(none.result.success, true);
  assert.deepEqual(warning(none.result, 'NO_RECORDINGS_FOLDER').message, 'No recordings folder was found, so the ZIP holds no recordings.');
  fs.rmSync(lib.target);

  fs.symlinkSync(path.join(lib.root, 'gone', 'recordings'), lib.recordings, 'junction');
  const { result } = await lib.run();
  assert.equal(result.success, false);
  assert.equal(result.code, 'RECORDINGS_FOLDER_UNAVAILABLE');
  assert.match(result.error, /connect that drive/);
  assert.equal(fs.existsSync(lib.target), false);
});

test('a drive that goes away during the export is an error, not a list of removed files', async (t) => {
  const lib = library(t);
  const real = path.join(lib.root, 'drive');
  fs.renameSync(lib.recordings, real);
  fs.symlinkSync(real, lib.recordings, 'junction');
  for (const name of ['a.opus', 'b.opus']) fs.writeFileSync(path.join(real, name), name);
  const { result } = await lib.run({}, {
    sendToRenderer: (_channel, { phase, currentFile }) => {
      if (phase === 'archiving' && currentFile === 'recordings/a.opus' && fs.existsSync(real)) fs.renameSync(real, `${real}-gone`);
    },
  });
  assert.equal(result.code, 'RECORDINGS_FOLDER_UNAVAILABLE');
  assert.deepEqual(fs.readdirSync(path.dirname(lib.target)), []);
});

const MARK = '~[0-9a-f]{8}~';
/** The one entry whose name is this, with a mark in place of each `#`. */
const marked = (files, name) => {
  const pattern = new RegExp(`^${name.replace(/[.]/g, '\\.').replaceAll('#', MARK)}$`);
  const found = [...files.keys()].filter((entry) => pattern.test(entry));
  assert.equal(found.length, 1, `${name}: ${[...files.keys()].join(', ')}`);
  return found[0];
};

test('odd file names do not stop the export, and the manifest says what they were', { skip: process.platform === 'win32' }, async (t) => {
  const lib = library(t);
  const audio = lib.write('a\\b.opus', 'odd');
  const note = lib.write('a\\b.md', '# Audio Transcript\n\nHello\n');
  lib.write('a_b.opus', 'usual');
  lib.write('a/b.opus', 'in a folder');
  lib.write('end\\', 'end');
  lib.write('bell\u0007.opus', 'bell');
  lib.write('sub\tfolder/c.opus', 'sub');
  lib.write('Icon\r', 'picture of the folder');
  lib.write('sub\tfolder/Icon\r', 'picture of the folder');
  lib.write('meetings.json', [{ id: 'a', audioPath: audio, transcriptPath: note }]);
  const { result, files, text, json } = await lib.run();
  assert.equal(result.success, true, result.error);
  const [oddAudio, oddNote, oddText, bell, end, sub] = ['a_#b.opus', 'a_#b.md', 'a_#b.txt', 'bell_#.opus', 'end_#', 'sub_#folder/c.opus']
    .map((name) => marked(files, `recordings/${name}`));
  const recordings = [...files.keys()].filter((name) => name.startsWith('recordings/')).sort();
  assert.deepEqual(recordings, ['recordings/a/b.opus', 'recordings/a_b.opus', 'recordings/meetings.json',
    oddAudio, oddNote, oddText, bell, end, sub].sort());
  assert.deepEqual(['recordings/a_b.opus', oddAudio, 'recordings/a/b.opus'].map(text), ['usual', 'odd', 'in a folder']);
  assert.equal(path.parse(oddAudio).name, path.parse(oddNote).name, 'the files of one recording still belong together');
  const [row] = json('recordings/meetings.json');
  assert.deepEqual([row.audioPath, row.transcriptPath], [oddAudio, oddNote]);
  const sources = Object.fromEntries(json('manifest.json').files.filter((file) => file.sourcePath).map((file) => [file.path, file.sourcePath]));
  assert.deepEqual(sources, {
    [oddNote]: 'recordings/a\\b.md',
    [oddAudio]: 'recordings/a\\b.opus',
    [bell]: 'recordings/bell\u0007.opus',
    [end]: 'recordings/end\\',
    [sub]: 'recordings/sub\tfolder/c.opus',
  });
});

test('a changed folder name never meets a file or another folder', { skip: process.platform === 'win32' }, async (t) => {
  const lib = library(t);
  const names = ['a_b', 'a\\b/x.wav', 'a\\b/deep/y.wav', 'c_d', 'c\u0001d/x.wav', 'c\u0002d/x.wav', 'e_/x.wav', 'e\\'];
  names.forEach((name) => lib.write(name, name));
  const { result, files, text, json } = await lib.run();
  assert.equal(result.success, true, result.error);
  const place = new Map(json('manifest.json').files.map((file) => [file.sourcePath || file.path, file.path]));
  for (const name of names) assert.equal(text(place.get(`recordings/${name}`)), name);
  assert.equal(path.dirname(place.get('recordings/a\\b/x.wav')), path.dirname(path.dirname(place.get('recordings/a\\b/deep/y.wav'))));
  assert.equal(files.has('recordings/a_b'), true);
});

test('a name that is not UTF-8 never brings in a neighbour in its place', { skip: process.platform !== 'linux' }, async (t) => {
  const lib = library(t);
  const odd = Buffer.concat([Buffer.from(`${lib.recordings}/caf`), Buffer.from([0xe9])]);
  fs.writeFileSync(Buffer.concat([odd, Buffer.from('.wav')]), 'the lost one');
  lib.write('caf\ufffd.wav', 'the valid one');
  fs.mkdirSync(odd);
  fs.writeFileSync(Buffer.concat([odd, Buffer.from('/x.wav')]), 'the lost one');
  lib.write('caf\ufffd/x.wav', 'the valid one');
  const { result, files } = await lib.run();
  const audio = [...files].filter(([name]) => name.endsWith('.wav')).map(([name, bytes]) => [name, bytes.toString()]).sort();
  assert.deepEqual(audio, [['recordings/caf\ufffd.wav', 'the valid one'], ['recordings/caf\ufffd/x.wav', 'the valid one']]);
  assert.deepEqual([...warning(result, 'FILE_UNREADABLE').names].sort(), ['caf\ufffd', 'caf\ufffd.wav']);
});

test('a file name that is not UTF-8 is named as left out', { skip: process.platform !== 'linux' }, async (t) => {
  const lib = library(t);
  lib.write('good.opus', 'audio');
  fs.writeFileSync(Buffer.concat([Buffer.from(`${lib.recordings}/caf`), Buffer.from([0xe9]), Buffer.from('.opus')]), 'audio');
  const { result, files } = await lib.run();
  assert.ok(files.has('recordings/good.opus'));
  assert.deepEqual(warning(result, 'FILE_UNREADABLE').names, ['caf\ufffd.opus']);
});

test('the ZIP is on the disk before it takes the place of an older one', async (t) => {
  const lib = library(t);
  lib.write('a.opus', 'audio');
  lib.write('export.zip', 'older backup', path.dirname(lib.target));
  const runWith = (code) => {
    const steps = [];
    const promises = {
      ...fs.promises,
      open: async (file, flags) => {
        const handle = await fs.promises.open(file, flags);
        return {
          sync: async () => {
            steps.push(`sync ${path.basename(file) === 'export.zip' ? 'target' : 'temp'}`);
            if (code) throw Object.assign(new Error(code), { code });
            await handle.sync();
          },
          close: () => { steps.push('close'); return handle.close(); },
        };
      },
      rename: async (from, to) => { steps.push('rename'); return fs.promises.rename(from, to); },
    };
    return lib.service({ fs: { ...fs, promises } }).exportUserDataZip({}, {}).then((result) => ({ result, steps }));
  };
  const failed = await runWith('EIO');
  assert.deepEqual([failed.result.success, failed.result.code, failed.steps], [false, 'EXPORT_FAILED', ['sync temp', 'close']]);
  assert.equal(fs.readFileSync(lib.target, 'utf8'), 'older backup');
  assert.deepEqual(fs.readdirSync(path.dirname(lib.target)), ['export.zip']);
  // A network share may have no such command.
  assert.equal((await runWith('ENOTSUP')).result.success, true);
  assert.notEqual(fs.readFileSync(lib.target, 'utf8'), 'older backup');
  assert.deepEqual((await runWith(null)).steps, ['sync temp', 'close', 'rename']);
});

test('Storage counts what is behind a linked folder', async (t) => {
  const lib = library(t);
  for (const name of ['recordings', 'chat']) {
    const real = path.join(lib.root, `real ${name}`);
    fs.mkdirSync(real);
    fs.rmSync(path.join(lib.userData, name), { recursive: true, force: true });
    fs.symlinkSync(real, path.join(lib.userData, name), 'junction');
    fs.writeFileSync(path.join(real, 'file'), '12345');
  }
  const usage = await lib.service({ homeDir: lib.root }).getStorageUsage();
  assert.deepEqual([usage.recordings, usage.chat, usage.totalBytes], [{ bytes: 5, fileCount: 1 }, { bytes: 5, fileCount: 1 }, 10]);
});
