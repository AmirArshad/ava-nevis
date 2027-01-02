'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');

const {
  createStorageExportService,
  sanitizePortableSettings,
  normalizePortableMeetingRecord,
  renderChatThreadMarkdown,
  EXPORT_SCHEMA_VERSION,
  EXPORT_PROGRESS_CHANNEL,
} = require('../../src/main/storage-export-service');
const { pythonCommand } = require('./python-command');

function makeTempDir(prefix = 'avanevis-storage-export-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function extractAndVerifyZipWithPython(zipPath, extractDir) {
  const [python, ...pythonArgs] = pythonCommand();
  const script = [
    'import hashlib, json, os, sys, zipfile',
    'zip_path, extract_dir = sys.argv[1], sys.argv[2]',
    'with zipfile.ZipFile(zip_path, "r") as zf:',
    '    bad = zf.testzip()',
    '    zf.extractall(extract_dir)',
    '    entries = {}',
    '    for info in zf.infolist():',
    '        data = zf.read(info.filename)',
    '        entries[info.filename] = {',
    '            "size": len(data),',
    '            "sha256": hashlib.sha256(data).hexdigest(),',
    '        }',
    '    print(json.dumps({"bad": bad, "entries": entries}))',
  ].join('\n');
  const stdout = execFileSync(python, [...pythonArgs, '-c', script, zipPath, extractDir], { encoding: 'utf8' });
  return JSON.parse(stdout);
}

function createFakeIpcMain() {
  const handlers = new Map();
  return {
    handle(channel, fn) {
      handlers.set(channel, fn);
    },
    invoke(channel, event, ...args) {
      const fn = handlers.get(channel);
      if (!fn) throw new Error(`No handler for ${channel}`);
      return fn(event, ...args);
    },
    channels() {
      return [...handlers.keys()];
    },
  };
}

function writeFileEnsureDir(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content);
}

test('sanitizePortableSettings preserves safe prefs and strips secrets, opaque IDs, and host paths', () => {
  const result = sanitizePortableSettings({
    language: 'en',
    model: 'small',
    captureMode: 'both',
    transcriptionEngine: 'parakeet',
    parakeetDevice: 'gpu',
    summaryProfile: 'balanced',
    defaultExportFormat: 'md',
    exportIncludeTimestamps: true,
    exportIncludeSpeakers: true,
    micDeviceLabelHint: 'MacBook Pro Microphone',
    desktopDeviceLabelHint: 'System Audio',
    // Secrets that must be stripped:
    hfToken: 'hf_secret_token_1234567890',
    apiKey: 'sk-1234567890abcdef1234567890',
    safeStorageToken: 'encrypted-blob',
    authHeader: 'Bearer abcdef',
    password: 'hunter2',
    bearerToken: 'secret',
    // Opaque device IDs that must be stripped:
    micDeviceId: 'alsa_input.pci-0000_00_1f.3.analog-stereo',
    desktopSinkId: 'wasapi-loopback-001',
    // Machine paths that must be stripped:
    lastExportDir: '/Users/bob/private',
    windowsCustomPath: 'C:\\Users\\alice\\secret',
    uncPath: '\\\\server\\share\\file',
    fileUri: 'file:///Users/bob/Desktop/file.wav',
    nested: {
      theme: 'dark',
      secretKey: 'nope',
      hostPath: '/home/carol/docs',
      valueWithToken: 'hf_abcdefghijklmnop',
    },
  });

  assert.equal(result.language, 'en');
  assert.equal(result.model, 'small');
  assert.equal(result.captureMode, 'both');
  assert.equal(result.micDeviceLabelHint, 'MacBook Pro Microphone');
  assert.equal(result.exportIncludeTimestamps, true);
  assert.deepEqual(result.nested, { theme: 'dark' });

  const serialized = JSON.stringify(result);
  for (const forbidden of [
    'hfToken', 'apiKey', 'safeStorageToken', 'authHeader', 'password', 'bearerToken',
    'micDeviceId', 'desktopSinkId', '/Users/bob', 'C:\\\\Users\\\\alice', '\\\\server',
    'file://', '/home/carol', 'hf_abc', 'sk-1234', 'hunter2',
  ]) {
    assert.ok(!serialized.includes(forbidden), `Expected "${forbidden}" to be stripped from settings.json`);
  }
});

test('normalizePortableMeetingRecord converts recordings paths to portable relative paths and strips outside host paths in path fields only', () => {
  const tempDir = makeTempDir();
  const recordingsDir = path.join(tempDir, 'recordings');
  fs.mkdirSync(recordingsDir, { recursive: true });

  try {
    const normalized = normalizePortableMeetingRecord({
      id: 'meeting_1',
      title: 'Weekly Sync',
      audioPath: path.join(recordingsDir, 'meeting_1.opus'),
      transcriptPath: path.join(recordingsDir, 'meeting_1.md'),
      captionsPath: path.join(recordingsDir, 'meeting_1.captions.json'),
      sourceImportPath: '/Users/bob/Desktop/private-import.wav',
      note: 'C:\\Users\\alice\\secret\\clip.wav was the original name',
      ai: {
        summary: {
          status: 'completed',
          path: path.join(recordingsDir, 'meeting_1.summary.md'),
          jsonPath: path.join(recordingsDir, 'meeting_1.summary.json'),
        },
        diarization: {
          path: path.join(recordingsDir, 'meeting_1.diarization.json'),
          segmentsPath: path.join(recordingsDir, 'meeting_1.segments.json'),
          speakerNames: { 'Speaker 1': 'Alice' },
        },
      },
    }, recordingsDir);

    assert.equal(normalized.audioPath, 'recordings/meeting_1.opus');
    assert.equal(normalized.transcriptPath, 'recordings/meeting_1.md');
    assert.equal(normalized.captionsPath, 'recordings/meeting_1.captions.json');
    assert.equal(normalized.ai.summary.path, 'recordings/meeting_1.summary.md');
    assert.equal(normalized.ai.summary.jsonPath, 'recordings/meeting_1.summary.json');
    assert.equal(normalized.ai.diarization.segmentsPath, 'recordings/meeting_1.segments.json');
    assert.deepEqual(normalized.ai.diarization.speakerNames, { 'Speaker 1': 'Alice' });
    assert.equal(normalized.sourceImportPath, undefined);
    // Free text under non-path keys is user content and is never dropped.
    assert.equal(normalized.note, 'C:\\Users\\alice\\secret\\clip.wav was the original name');
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('normalizePortableMeetingRecord redacts host paths only inside app-written diagnostic fields', () => {
  const home = path.join(os.tmpdir(), 'Jo Smith');
  const payload = {
    meetings: [{
      id: 'm1',
      title: '/home/jo/notes title stays',
      tags: ['/Users/jo/tag'],
      transcriptionError: `Model load failed: ${path.join(home, '.cache', 'x.bin')} not found (see /var/log/app/err.log)`,
      ai: {
        summary: { status: 'failed', error: 'llama-cli exited: C:\\Users\\jo\\AppData\\llama-cli.exe crashed' },
        diarization: { status: 'failed', error: 'Speakrs failed reading /home/jo/rec.wav', speakerNames: { 'Speaker 1': '/home/jo' } },
      },
    }],
  };
  const out = normalizePortableMeetingRecord(payload, path.join(os.tmpdir(), 'recordings'), { privateRoots: [home] });
  const m = out.meetings[0];
  assert.equal(m.transcriptionError, `Model load failed: [path]${path.sep}.cache${path.sep}x.bin not found (see [path])`);
  assert.ok(!m.transcriptionError.includes('Jo Smith'));
  assert.equal(m.ai.summary.error, 'llama-cli exited: [path] crashed');
  assert.equal(m.ai.diarization.error, 'Speakrs failed reading [path]');
  // User content is untouched.
  assert.equal(m.title, '/home/jo/notes title stays');
  assert.deepEqual(m.tags, ['/Users/jo/tag']);
  assert.deepEqual(m.ai.diarization.speakerNames, { 'Speaker 1': '/home/jo' });
  // Source object is not mutated.
  assert.ok(payload.meetings[0].transcriptionError.includes('Jo Smith'));
});

test('renderChatThreadMarkdown formats thread metadata, messages, and citations cleanly', () => {
  const md = renderChatThreadMarkdown({
    id: 'thread_abc12345',
    title: 'Q3 Roadmap Discussion',
    createdAt: '2026-04-01T10:00:00.000Z',
    scope: { type: 'all' },
    messages: [
      { id: 'm1', role: 'user', content: 'What did Alice decide?', createdAt: '2026-04-01T10:01:00.000Z' },
      {
        id: 'm2',
        role: 'assistant',
        content: 'Alice confirmed the v0.5.0 release date [E1].',
        createdAt: '2026-04-01T10:01:05.000Z',
        modelName: 'Qwen3-4B',
        citations: [
          { evidenceId: 'E1', meetingId: 'meeting_1', meetingTitle: 'Weekly Sync', meetingDate: '2026-04-01', excerpt: 'We ship v0.5.0 on Friday.' },
        ],
      },
    ],
  });

  assert.ok(md.includes('# Q3 Roadmap Discussion'));
  assert.ok(md.includes('## User'));
  assert.ok(md.includes('What did Alice decide?'));
  assert.ok(md.includes('## Assistant'));
  assert.ok(md.includes('Qwen3-4B'));
  assert.ok(md.includes('### Citations'));
  assert.ok(md.includes('[E1] Weekly Sync (2026-04-01) — We ship v0.5.0 on Friday.'));
});

test('a chat in the export counts the chosen recordings that were deleted apart from the others', async (t) => {
  const rootDir = makeTempDir();
  t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));
  const scopeLine = async (name, library, meetingIds) => {
    const userDataDir = path.join(rootDir, name);
    const target = path.join(rootDir, 'out', `${name}.zip`);
    if (library !== null) writeFileEnsureDir(path.join(userDataDir, 'recordings', 'meetings.json'), library);
    writeFileEnsureDir(path.join(userDataDir, 'chat', 'threads.json'), JSON.stringify([
      { id: 'thread_1', title: 'Plan', scope: { type: 'selected_meetings', meetingIds }, messages: [] },
    ]));
    const ipcMain = createFakeIpcMain();
    createStorageExportService({
      app: { getPath: () => userDataDir, getVersion: () => '0.5.5' },
      dialog: { showSaveDialog: async () => ({ canceled: false, filePath: target }) },
      shell: { openPath: async () => '' },
    }).registerIpcHandlers(ipcMain);
    assert.equal((await ipcMain.invoke('export-user-data-zip', {})).success, true, name);
    const extracted = path.join(rootDir, `${name}-extracted`);
    extractAndVerifyZipWithPython(target, extracted);
    const readable = path.join(extracted, 'chat', 'readable');
    return /\*\*Scope:\*\* (.*)/.exec(fs.readFileSync(path.join(readable, fs.readdirSync(readable)[0]), 'utf8'))[1];
  };
  const library = JSON.stringify([{ id: 'a', title: 'A' }, { id: 'b', title: 'B' }]);
  assert.equal(await scopeLine('all-there', library, ['a', 'b']), '2 selected recordings');
  assert.equal(await scopeLine('one-gone', library, ['a', 'gone']), '1 selected recording · 1 deleted');
  assert.equal(await scopeLine('all-gone', library, ['x', 'y', 'x']), '0 selected recordings · 2 deleted');
  // Without a sound list nobody knows what was deleted.
  assert.equal(await scopeLine('damaged', '[{"id": "a"}, 5]', ['a', 'gone']), '2 selected recordings');
  assert.equal(await scopeLine('not-json', '{', ['a', 'gone']), '2 selected recordings');
  assert.equal(await scopeLine('no-list', null, ['a', 'gone']), '2 selected recordings');
});

test('a chat in the export says below an answer that something was left out of it', () => {
  const render = (extra) => renderChatThreadMarkdown({
    title: 'Launch',
    messages: [{ role: 'assistant', status: 'answered', content: 'We ship [E1].', citations: [{ evidenceId: 'E1', meetingTitle: 'Sync' }], ...extra }],
  });
  const note = '_Part of this answer was left out because it was not found in your recordings._';
  assert.ok(render({ leftOutLines: 2 }).includes(`We ship [E1].\n\n${note}\n\n### Citations`));
  // The export reads the stored file as it is.
  const damaged = ['2', true, 0.5, [5], 1e99].map((leftOutLines) => ({ leftOutLines }));
  for (const extra of [{}, ...damaged, { leftOutLines: 0 }, { leftOutLines: 1, status: 'verification_failed' }, { leftOutLines: 1, role: 'user' }]) {
    assert.equal(render(extra).includes('left out'), false, JSON.stringify(extra));
  }
});

test('get-storage-usage, open-data-folder, clear-transient-caches and remove-retired-whisper-cache enforce safety and busy refusal', async (t) => {
  const rootDir = makeTempDir();
  t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));

  const userDataDir = path.join(rootDir, 'userData');
  const homeDir = path.join(rootDir, 'home');

  // Seed files across categories
  writeFileEnsureDir(path.join(userDataDir, 'recordings', 'meeting_1.opus'), Buffer.alloc(1000, 1));
  writeFileEnsureDir(path.join(userDataDir, 'recordings', 'meeting_1.md'), 'Hello world');
  writeFileEnsureDir(path.join(userDataDir, 'chat', 'threads.json'), '{"threads":[]}');
  writeFileEnsureDir(path.join(userDataDir, 'search', 'history-index.sqlite'), Buffer.alloc(2048, 2));
  writeFileEnsureDir(path.join(userDataDir, 'ai-addons', 'models', 'qwen.gguf'), Buffer.alloc(4096, 3));
  writeFileEnsureDir(path.join(userDataDir, 'ai-addons', 'models', 'partial.download'), Buffer.alloc(512, 4));
  writeFileEnsureDir(path.join(userDataDir, 'ai-addons', 'staging.zip.tmp'), Buffer.alloc(256, 5));
  writeFileEnsureDir(
    path.join(homeDir, '.cache', 'huggingface', 'hub', 'models--Systran--faster-whisper-small', 'blobs', 'abc.incomplete'),
    Buffer.alloc(128, 6),
  );
  writeFileEnsureDir(
    path.join(homeDir, '.cache', 'huggingface', 'hub', 'models--Systran--faster-whisper-small', 'snapshots', '1', 'model.bin'),
    Buffer.alloc(3000, 7),
  );
  // Resumable partial + its validator sidecar are cleared together.
  writeFileEnsureDir(path.join(userDataDir, 'ai-addons', 'models', 'partial.download.meta.json'), Buffer.alloc(64, 8));
  // Parakeet staging partial + sidecar and a Speakrs per-attempt partial.
  const parakeetStaging = path.join(userDataDir, 'ai-addons', 'staging', 'parakeet', 'op-1');
  writeFileEnsureDir(path.join(parakeetStaging, 'encoder.onnx.partial'), Buffer.alloc(32, 1));
  writeFileEnsureDir(path.join(parakeetStaging, 'encoder.onnx.partial.meta.json'), Buffer.alloc(16, 1));
  writeFileEnsureDir(
    path.join(userDataDir, 'ai-addons', 'models', 'diarization', 'rev.pack.tar.zst.download-0f1e2d3c-aaaa'),
    Buffer.alloc(8, 1),
  );
  // Another application's model and in-flight download in the shared HF hub.
  const foreignRepo = path.join(homeDir, '.cache', 'huggingface', 'hub', 'models--someone--other-model');
  writeFileEnsureDir(path.join(foreignRepo, 'blobs', 'xyz.incomplete'), Buffer.alloc(111, 9));
  writeFileEnsureDir(path.join(foreignRepo, 'snapshots', '1', 'weights.bin'), Buffer.alloc(5000, 9));

  let isBusy = true;
  const openedPaths = [];
  let senderChecked = 0;

  const ipcMain = createFakeIpcMain();
  const service = createStorageExportService({
    app: { getPath: () => userDataDir, getVersion: () => '0.5.0' },
    dialog: { showSaveDialog: async () => ({ canceled: true }) },
    shell: {
      openPath: async (p) => {
        openedPaths.push(p);
        return '';
      },
    },
    homeDir,
    platform: 'linux',
    assertTrustedRendererSender: () => { senderChecked += 1; },
    hasActiveDownloadsOrCompute: () => isBusy,
  });
  service.registerIpcHandlers(ipcMain);

  assert.deepEqual(
    ipcMain.channels().sort(),
    ['cancel-data-export', 'clear-transient-caches', 'export-user-data-zip', 'get-storage-usage', 'open-data-folder', 'remove-retired-whisper-cache'],
  );

  const keptCopy = path.join(userDataDir, 'ai-addons', 'models', 'transcription', 'parakeet', 'revision', 'int8', 'start-copy', 'copy');
  fs.mkdirSync(keptCopy, { recursive: true });
  fs.writeFileSync(path.join(keptCopy, 'encoder-model.int8.onnx'), Buffer.alloc(700));

  // 1. get-storage-usage
  const usage = await ipcMain.invoke('get-storage-usage', {});
  assert.equal(usage.recordings.bytes, 1000 + Buffer.byteLength('Hello world'));
  assert.equal(usage.recordings.fileCount, 2);
  assert.equal(usage.chat.fileCount, 1);
  assert.equal(usage.searchIndex.bytes, 2048);
  // Retired Whisper folders in the shared hub are listed separately, never
  // counted as app storage and never part of transient-cache cleanup.
  assert.equal(usage.aiModels.bytes, 4096);
  assert.deepEqual(usage.startCopy, { bytes: 700, fileCount: 1 });
  assert.equal(usage.transientCaches.bytes, 512 + 64 + 256 + 32 + 16 + 8);
  assert.equal(usage.transientCaches.fileCount, 6);
  const whisperRepo = path.join(homeDir, '.cache', 'huggingface', 'hub', 'models--Systran--faster-whisper-small');
  assert.deepEqual(usage.retiredWhisperCaches, [
    { id: 'models--Systran--faster-whisper-small', path: whisperRepo, bytes: 128 + 3000 },
  ]);
  assert.equal(
    usage.totalBytes,
    usage.recordings.bytes + usage.chat.bytes + usage.searchIndex.bytes + usage.aiModels.bytes + usage.startCopy.bytes
      + usage.transientCaches.bytes,
  );
  assert.equal(usage.dataDir, userDataDir);

  // 2. open-data-folder ignores any renderer-passed arguments and opens app userData
  const openRes = await ipcMain.invoke('open-data-folder', {}, '/etc/passwd');
  assert.equal(openRes.success, true);
  assert.deepEqual(openedPaths, [userDataDir]);

  // 3. clear-transient-caches refuses while busy
  const busyRes = await ipcMain.invoke('clear-transient-caches', {});
  assert.equal(busyRes.success, false);
  assert.equal(busyRes.code, 'CACHE_CLEAR_BUSY');
  assert.ok(fs.existsSync(path.join(userDataDir, 'ai-addons', 'models', 'partial.download')));

  // 4. clear-transient-caches deletes only transient files when idle
  isBusy = false;
  const clearRes = await ipcMain.invoke('clear-transient-caches', {});
  assert.equal(clearRes.success, true);
  assert.equal(clearRes.removedCount, 6);
  assert.equal(clearRes.freedBytes, 512 + 64 + 256 + 32 + 16 + 8);
  assert.deepEqual(fs.readdirSync(parakeetStaging), []);
  assert.ok(!fs.existsSync(path.join(userDataDir, 'ai-addons', 'models', 'partial.download.meta.json')));
  // Files outside AvaNevis-owned model folders are never touched.
  assert.ok(fs.existsSync(path.join(foreignRepo, 'blobs', 'xyz.incomplete')));
  assert.ok(fs.existsSync(path.join(foreignRepo, 'snapshots', '1', 'weights.bin')));

  // Completed models and recordings are untouched
  assert.ok(fs.existsSync(path.join(userDataDir, 'recordings', 'meeting_1.opus')));
  assert.ok(fs.existsSync(path.join(userDataDir, 'ai-addons', 'models', 'qwen.gguf')));
  assert.ok(fs.existsSync(path.join(homeDir, '.cache', 'huggingface', 'hub', 'models--Systran--faster-whisper-small', 'snapshots', '1', 'model.bin')));
  assert.ok(!fs.existsSync(path.join(userDataDir, 'ai-addons', 'models', 'partial.download')));
  assert.ok(!fs.existsSync(path.join(userDataDir, 'ai-addons', 'staging.zip.tmp')));
  assert.ok(fs.existsSync(path.join(whisperRepo, 'blobs', 'abc.incomplete')));

  // 5. remove-retired-whisper-cache: busy refusal, renderer cannot name another folder, then explicit removal.
  isBusy = true;
  const busyRemove = await ipcMain.invoke('remove-retired-whisper-cache', {}, { id: 'models--Systran--faster-whisper-small' });
  assert.equal(busyRemove.code, 'CACHE_CLEAR_BUSY');
  assert.ok(fs.existsSync(whisperRepo));
  isBusy = false;
  const foreignRemove = await ipcMain.invoke('remove-retired-whisper-cache', {}, { id: 'models--someone--other-model' });
  assert.equal(foreignRemove.code, 'RETIRED_WHISPER_CACHE_UNKNOWN');
  const pathRemove = await ipcMain.invoke('remove-retired-whisper-cache', {}, { id: foreignRepo });
  assert.equal(pathRemove.code, 'RETIRED_WHISPER_CACHE_UNKNOWN');
  assert.ok(fs.existsSync(path.join(foreignRepo, 'snapshots', '1', 'weights.bin')));
  const removeRes = await ipcMain.invoke('remove-retired-whisper-cache', {}, { id: 'models--Systran--faster-whisper-small' });
  assert.equal(removeRes.success, true);
  assert.equal(removeRes.freedBytes, 128 + 3000);
  assert.ok(!fs.existsSync(whisperRepo));
  assert.deepEqual((await ipcMain.invoke('get-storage-usage', {})).retiredWhisperCaches, []);
  assert.ok(senderChecked >= 8);
});

test('get-storage-usage and clear-transient-caches classify and remove *.download.hf-download directories', async (t) => {
  const rootDir = makeTempDir();
  t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));

  const userDataDir = path.join(rootDir, 'userData');
  const homeDir = path.join(rootDir, 'home');
  const modelDir = path.join(userDataDir, 'ai-addons', 'models', 'summary', 'qwen4-35b-a3b');
  const committedShard = path.join(modelDir, 'Qwen4-35B-A3B-UD-IQ2_XXS-00001-of-00002.gguf');
  const hfStageDir = path.join(modelDir, 'Qwen4-35B-A3B-UD-IQ2_XXS-00002-of-00002.gguf.download.hf-download');

  writeFileEnsureDir(committedShard, Buffer.alloc(4096, 1));
  writeFileEnsureDir(path.join(hfStageDir, '.cache', 'huggingface', 'download', 'UD-IQ2_XXS', 'blob.incomplete'), Buffer.alloc(1024, 2));
  writeFileEnsureDir(path.join(hfStageDir, '.cache', 'huggingface', 'download', 'UD-IQ2_XXS', 'blob.metadata'), Buffer.alloc(128, 3));
  writeFileEnsureDir(path.join(hfStageDir, '.cache', 'huggingface', 'download', 'UD-IQ2_XXS', 'blob.lock'), Buffer.alloc(16, 4));
  writeFileEnsureDir(path.join(hfStageDir, 'UD-IQ2_XXS', 'Qwen4-35B-A3B-UD-IQ2_XXS-00002-of-00002.gguf'), Buffer.alloc(2048, 5));

  const ipcMain = createFakeIpcMain();
  const service = createStorageExportService({
    app: { getPath: () => userDataDir, getVersion: () => '0.5.0' },
    dialog: { showSaveDialog: async () => ({ canceled: true }) },
    shell: { openPath: async () => '' },
    homeDir,
    platform: 'darwin',
    assertTrustedRendererSender: () => {},
    hasActiveDownloadsOrCompute: () => false,
  });
  service.registerIpcHandlers(ipcMain);

  const usageBefore = await ipcMain.invoke('get-storage-usage', {});
  assert.equal(usageBefore.aiModels.bytes, 4096);
  assert.equal(usageBefore.aiModels.fileCount, 1);
  assert.equal(usageBefore.transientCaches.bytes, 1024 + 128 + 16 + 2048);
  assert.equal(usageBefore.transientCaches.fileCount, 4);

  const cleared = await ipcMain.invoke('clear-transient-caches', {});
  assert.equal(cleared.success, true);
  assert.equal(cleared.freedBytes, 1024 + 128 + 16 + 2048);
  assert.equal(cleared.removedCount, 4);
  assert.equal(fs.existsSync(hfStageDir), false);
  assert.equal(fs.existsSync(committedShard), true);

  const usageAfter = await ipcMain.invoke('get-storage-usage', {});
  assert.equal(usageAfter.aiModels.bytes, 4096);
  assert.equal(usageAfter.transientCaches.bytes, 0);
});

test('export-user-data-zip creates a verified portable ZIP64 archive excluding caches/junk/symlinks/secrets', async (t) => {
  const rootDir = makeTempDir();
  t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));

  const userDataDir = path.join(rootDir, 'userData');
  const recordingsDir = path.join(userDataDir, 'recordings');
  const exportTarget = path.join(rootDir, 'out', 'avanevis-export.zip');

  // Seed real recording artifacts
  const audioPath = path.join(recordingsDir, 'meeting_1.opus');
  const transcriptPath = path.join(recordingsDir, 'meeting_1.md');
  const captionsPath = path.join(recordingsDir, 'meeting_1.captions.json');
  const summaryPath = path.join(recordingsDir, 'meeting_1.summary.md');

  writeFileEnsureDir(audioPath, crypto.randomBytes(64 * 1024));
  writeFileEnsureDir(
    transcriptPath,
    '# Weekly Sync\n\n**[00:00 - 00:05]** **Speaker 1:** Welcome everyone to the sync.\n**[00:05 - 00:10]** **Speaker 2:** Thanks!\n',
  );
  writeFileEnsureDir(captionsPath, JSON.stringify({ schemaVersion: 1, cues: [] }));
  writeFileEnsureDir(summaryPath, '# Summary\n\nKey takeaway.\n');

  writeFileEnsureDir(
    path.join(recordingsDir, 'meetings.json'),
    JSON.stringify({
      meetings: [
        {
          id: 'meeting_1',
          title: 'Weekly Sync',
          audioPath,
          transcriptPath,
          captionsPath,
          sourceImportPath: '/Users/bob/private/import.wav',
          ai: {
            summary: { status: 'completed', path: summaryPath },
            diarization: {
              speakerNames: { 'Speaker 1': 'Alice', 'Speaker 2': 'Bob' },
            },
          },
        },
      ],
    }, null, 2),
  );

  // Seed excluded recording junk & symlink
  writeFileEnsureDir(path.join(recordingsDir, 'active.pcm.tmp'), 'temp pcm');
  writeFileEnsureDir(path.join(recordingsDir, '.capture', 'track.pcm'), 'capture');
  writeFileEnsureDir(path.join(recordingsDir, 'meetings.json.lock'), '12345');
  writeFileEnsureDir(path.join(recordingsDir, '.DS_Store'), 'junk');
  const outsideSecret = path.join(rootDir, 'outside-secret.txt');
  fs.writeFileSync(outsideSecret, 'TOP SECRET');
  try {
    fs.symlinkSync(outsideSecret, path.join(recordingsDir, 'sneaky-link.md'));
  } catch (_) {
    // Symlink creation may require privilege on some Windows setups.
  }

  // Seed chat history
  writeFileEnsureDir(
    path.join(userDataDir, 'chat', 'threads.json'),
    JSON.stringify({
      schemaVersion: 1,
      threads: [
        {
          id: 'thread_12345678',
          title: 'Architecture Review',
          createdAt: '2026-04-02T09:00:00.000Z',
          scope: { type: 'all' },
          messages: [
            { id: 'm1', role: 'user', content: 'Summarize the sync.', createdAt: '2026-04-02T09:01:00.000Z' },
            { id: 'm2', role: 'assistant', content: 'Alice welcomed everyone.', createdAt: '2026-04-02T09:01:02.000Z' },
          ],
        },
      ],
    }, null, 2),
  );

  // Seed excluded dirs: search index, AI models, tokens
  writeFileEnsureDir(path.join(userDataDir, 'search', 'history-index.sqlite'), 'sqlite-bytes');
  writeFileEnsureDir(path.join(userDataDir, 'ai-addons', 'models', 'big.gguf'), 'gguf-bytes');
  writeFileEnsureDir(path.join(userDataDir, 'ai-addons', 'tokens', 'secret.bin'), 'token-bytes');

  const progressEvents = [];
  const ipcMain = createFakeIpcMain();
  const service = createStorageExportService({
    app: { getPath: () => userDataDir, getVersion: () => '0.5.0' },
    dialog: {
      showSaveDialog: async () => ({ canceled: false, filePath: exportTarget }),
    },
    shell: { openPath: async () => '' },
    sendToRenderer: (channel, payload) => {
      if (channel === EXPORT_PROGRESS_CHANNEL) {
        progressEvents.push(payload);
      }
    },
    nowFn: () => new Date('2026-04-05T12:00:00.000Z'),
  });
  service.registerIpcHandlers(ipcMain);

  const exportRes = await ipcMain.invoke('export-user-data-zip', {}, {
    settingsSnapshot: {
      language: 'en',
      model: 'small',
      defaultExportFormat: 'md',
      micDeviceLabelHint: 'Studio Mic',
      hfToken: 'hf_super_secret_token_999',
      apiKey: 'sk-should-not-leak-1234567890',
      safeStorageToken: 'raw-secret',
      windowsPath: 'C:\\Users\\alice\\secret',
      macPath: '/Users/bob/private',
    },
  });

  assert.equal(exportRes.success, true);
  assert.equal(exportRes.filePath, exportTarget);
  assert.ok(fs.existsSync(exportTarget));
  assert.ok(progressEvents.some((e) => e.phase === 'completed' && e.percent === 100));

  // Verify with Python zipfile + full SHA-256 manifest audit
  const extractDir = path.join(rootDir, 'extracted');
  const verified = extractAndVerifyZipWithPython(exportTarget, extractDir);
  assert.equal(verified.bad, null, 'ZIP archive must pass Python zipfile.testzip()');

  const names = Object.keys(verified.entries);
  // Required files present
  assert.ok(names.includes('manifest.json'));
  assert.ok(names.includes('settings.json'));
  assert.ok(names.includes('recordings/meetings.json'));
  assert.ok(names.includes('recordings/meeting_1.opus'));
  assert.ok(names.includes('recordings/meeting_1.md'));
  assert.ok(names.includes('recordings/meeting_1.txt'), 'Plain-text .txt transcript must be generated');
  assert.ok(names.includes('recordings/meeting_1.captions.json'));
  assert.ok(names.includes('recordings/meeting_1.summary.md'));
  assert.ok(names.includes('chat/threads.json'));
  const readableChat = names.find((n) => n.startsWith('chat/readable/') && n.endsWith('.md'));
  assert.ok(readableChat, 'Readable chat Markdown file must be generated');

  // Excluded files absent
  for (const forbidden of [
    'recordings/active.pcm.tmp',
    'recordings/.capture/track.pcm',
    'recordings/meetings.json.lock',
    'recordings/.DS_Store',
    'recordings/sneaky-link.md',
    'search/history-index.sqlite',
    'ai-addons/models/big.gguf',
    'ai-addons/tokens/secret.bin',
  ]) {
    assert.ok(!names.includes(forbidden), `Excluded file "${forbidden}" must not be in archive`);
  }

  // Verify manifest.json schema and every SHA-256 hash
  const manifest = JSON.parse(fs.readFileSync(path.join(extractDir, 'manifest.json'), 'utf8'));
  assert.equal(manifest.schema, EXPORT_SCHEMA_VERSION);
  assert.equal(manifest.appVersion, '0.5.0');
  assert.deepEqual(manifest.excluded, ['ai-addons', 'whisper-cache', 'search-index', 'tokens']);
  assert.equal(manifest.totals.fileCount, manifest.files.length);

  for (const entry of manifest.files) {
    assert.ok(verified.entries[entry.path], `Manifest entry ${entry.path} missing from ZIP`);
    assert.equal(entry.sha256, verified.entries[entry.path].sha256, `SHA-256 mismatch for ${entry.path}`);
    assert.equal(entry.sizeBytes, verified.entries[entry.path].size, `Size mismatch for ${entry.path}`);
  }

  // Verify plain-text transcript has speaker names applied
  const txtContent = fs.readFileSync(path.join(extractDir, 'recordings', 'meeting_1.txt'), 'utf8');
  assert.ok(txtContent.includes('Alice: Welcome everyone to the sync.'));
  assert.ok(txtContent.includes('Bob: Thanks!'));

  // Verify zero secrets or host paths leaked into settings.json or meetings.json
  const exportedSettingsText = fs.readFileSync(path.join(extractDir, 'settings.json'), 'utf8');
  const exportedMeetingsText = fs.readFileSync(path.join(extractDir, 'recordings', 'meetings.json'), 'utf8');
  for (const leak of ['hfToken', 'apiKey', 'safeStorageToken', 'hf_super_secret', 'C:\\\\Users\\\\alice', '/Users/bob/private', userDataDir]) {
    assert.ok(!exportedSettingsText.includes(leak), `Leak "${leak}" found in settings.json`);
    assert.ok(!exportedMeetingsText.includes(leak), `Leak "${leak}" found in recordings/meetings.json`);
  }
  const exportedMeetings = JSON.parse(exportedMeetingsText);
  assert.equal(exportedMeetings.meetings[0].audioPath, 'recordings/meeting_1.opus');
  assert.equal(exportedMeetings.meetings[0].transcriptPath, 'recordings/meeting_1.md');
});

test('export-user-data-zip fails closed on insufficient disk space and names the amount to free', async (t) => {
  const rootDir = makeTempDir();
  t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));

  const userDataDir = path.join(rootDir, 'userData');
  writeFileEnsureDir(path.join(userDataDir, 'recordings', 'clip.opus'), Buffer.alloc(1024, 9));

  const exportTarget = path.join(rootDir, 'out', 'export.zip');
  const fakeFs = Object.assign(Object.create(fs), {
    statfsSync: () => ({ bavail: 100, bsize: 4096 }), // 400 KiB free (< 64 MiB headroom)
  });

  const ipcMain = createFakeIpcMain();
  const service = createStorageExportService({
    app: { getPath: () => userDataDir, getVersion: () => '0.5.0' },
    fs: fakeFs,
    dialog: { showSaveDialog: async () => ({ canceled: false, filePath: exportTarget }) },
    shell: { openPath: async () => '' },
  });
  service.registerIpcHandlers(ipcMain);

  const res = await ipcMain.invoke('export-user-data-zip', {});
  assert.equal(res.success, false);
  assert.equal(res.code, 'INSUFFICIENT_DISK_SPACE');
  assert.match(res.error, /Free at least [\d.]+ MB more space and try again\.$/);
  assert.ok(!fs.existsSync(exportTarget));
});

test('cancel-data-export aborts an in-flight export and cleans up the temp zip file', async (t) => {
  const rootDir = makeTempDir();
  t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));

  const userDataDir = path.join(rootDir, 'userData');
  // Create several 4 MiB files so export spans multiple async chunks
  const chunk = crypto.randomBytes(1024 * 1024);
  for (let i = 0; i < 6; i += 1) {
    const filePath = path.join(userDataDir, 'recordings', `rec_${i}.opus`);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const fd = fs.openSync(filePath, 'w');
    for (let j = 0; j < 4; j += 1) {
      fs.writeSync(fd, chunk);
    }
    fs.closeSync(fd);
  }

  const outDir = path.join(rootDir, 'out');
  const exportTarget = path.join(outDir, 'cancelled.zip');
  let cancelTriggered = false;

  const ipcMain = createFakeIpcMain();
  const service = createStorageExportService({
    app: { getPath: () => userDataDir, getVersion: () => '0.5.0' },
    dialog: { showSaveDialog: async () => ({ canceled: false, filePath: exportTarget }) },
    shell: { openPath: async () => '' },
    sendToRenderer: (channel, payload) => {
      if (channel === EXPORT_PROGRESS_CHANNEL && payload.phase === 'archiving' && !cancelTriggered) {
        cancelTriggered = true;
        service.cancelDataExport();
      }
    },
  });
  service.registerIpcHandlers(ipcMain);

  const res = await ipcMain.invoke('export-user-data-zip', {});
  assert.equal(res.success, false);
  assert.equal(res.cancelled, true);
  assert.ok(!fs.existsSync(exportTarget), 'Final zip must not exist after cancellation');
  if (fs.existsSync(outDir)) {
    const leftover = fs.readdirSync(outDir);
    assert.deepEqual(leftover, [], 'Temp .zip.tmp file must be cleaned up on cancellation');
  }
});

test('export-user-data-zip rejects destinations inside userData or userData/recordings with INVALID_EXPORT_DESTINATION', async (t) => {
  const rootDir = makeTempDir();
  t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));

  const userDataDir = path.join(rootDir, 'userData');
  writeFileEnsureDir(path.join(userDataDir, 'recordings', 'clip.opus'), Buffer.alloc(128, 1));

  const forbiddenTargets = [
    path.join(userDataDir, 'backup.zip'),
    path.join(userDataDir, 'recordings', 'backup.zip'),
    path.join(userDataDir, 'nested', 'nonexistent', 'backup.zip'),
  ];

  for (const target of forbiddenTargets) {
    const ipcMain = createFakeIpcMain();
    const service = createStorageExportService({
      app: { getPath: () => userDataDir, getVersion: () => '0.5.0' },
      dialog: { showSaveDialog: async () => ({ canceled: false, filePath: target }) },
      shell: { openPath: async () => '' },
    });
    service.registerIpcHandlers(ipcMain);

    const res = await ipcMain.invoke('export-user-data-zip', {});
    assert.equal(res.success, false, `Expected ${target} to be rejected`);
    assert.equal(res.code, 'INVALID_EXPORT_DESTINATION');
    assert.equal(res.error, 'Choose a destination folder outside AvaNevis data storage.');
    assert.ok(!fs.existsSync(target));
  }
});

test('export-user-data-zip exports top-level array chat/threads.json verbatim plus readable Markdown', async (t) => {
  const rootDir = makeTempDir();
  t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));

  const userDataDir = path.join(rootDir, 'userData');
  const exportTarget = path.join(rootDir, 'out', 'array-threads.zip');

  // Realistic chat-thread-store records (src/main/chat-thread-store.js shape).
  const threads = [
    {
      id: 'thread_arr_001',
      title: '/r/foo/bar notes',
      createdAt: '2026-04-03T10:00:00.000Z',
      updatedAt: '2026-04-03T10:01:05.000Z',
      scope: { type: 'selected_meetings', meetingIds: ['meeting_1'], dateFrom: null, dateTo: null, tags: ['work'] },
      modelId: 'qwen3-4b',
      messages: [
        {
          id: 'm1',
          role: 'user',
          content: '/usr/local/bin is where the tool lives, right? Also what about ~/notes and C:\\Tools?',
          createdAt: '2026-04-03T10:01:00.000Z',
        },
        {
          id: 'm2',
          role: 'assistant',
          content: 'sk-style keys were discussed; the Bearer token rotation is covered in [E1].',
          createdAt: '2026-04-03T10:01:05.000Z',
          status: 'answered',
          modelId: 'qwen3-4b',
          modelName: 'Qwen3-4B',
          chatMode: 'grounded',
          retrievalMode: 'targeted',
          searchedMeetingCount: 1,
          evidenceCount: 1,
          citations: [
            {
              evidenceId: 'E1',
              meetingId: 'meeting_1',
              meetingTitle: 'Security Sync',
              meetingDate: '2026-04-01',
              startSec: 12,
              endSec: 20,
              speaker: 'Alice',
              tag: 'work',
              kind: 'transcript',
              passageKey: 'meeting_1:0012',
              excerpt: '/etc/hosts and the Bearer header were both mentioned.',
              sourceTranscriptHash: `sha256:${'a'.repeat(64)}`,
            },
          ],
        },
      ],
    },
  ];
  writeFileEnsureDir(path.join(userDataDir, 'chat', 'threads.json'), JSON.stringify(threads, null, 2));

  const ipcMain = createFakeIpcMain();
  const service = createStorageExportService({
    app: { getPath: () => userDataDir, getVersion: () => '0.5.0' },
    dialog: { showSaveDialog: async () => ({ canceled: false, filePath: exportTarget }) },
    shell: { openPath: async () => '' },
  });
  service.registerIpcHandlers(ipcMain);

  const res = await ipcMain.invoke('export-user-data-zip', {});
  assert.equal(res.success, true);

  const extractDir = path.join(rootDir, 'extracted');
  const verified = extractAndVerifyZipWithPython(exportTarget, extractDir);
  assert.equal(verified.bad, null);

  const exportedThreads = JSON.parse(fs.readFileSync(path.join(extractDir, 'chat', 'threads.json'), 'utf8'));
  assert.deepEqual(exportedThreads, threads, 'Chat history must round-trip unchanged');

  const readableChatEntry = Object.keys(verified.entries).find((n) => n.startsWith('chat/readable/') && n.endsWith('.md'));
  assert.ok(readableChatEntry, 'Readable Markdown file must be generated for top-level array threads');
  const readableMd = fs.readFileSync(path.join(extractDir, ...readableChatEntry.split('/')), 'utf8');
  assert.ok(readableMd.includes('# /r/foo/bar notes'));
  assert.ok(readableMd.includes('/usr/local/bin is where the tool lives'));
  assert.ok(readableMd.includes('/etc/hosts and the Bearer header were both mentioned.'));
});

test('meetings.json export round-trips realistic records and changes only host paths in path fields', async (t) => {
  const rootDir = makeTempDir();
  t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));

  const userDataDir = path.join(rootDir, 'userData');
  const recordingsDir = path.join(userDataDir, 'recordings');
  const exportTarget = path.join(rootDir, 'out', 'meetings-roundtrip.zip');

  const audioPath = path.join(recordingsDir, 'meeting_1.opus');
  const transcriptPath = path.join(recordingsDir, 'meeting_1.md');
  writeFileEnsureDir(audioPath, Buffer.alloc(256, 2));
  writeFileEnsureDir(transcriptPath, '# Notes\n\n**[00:00 - 00:02]** Hi.\n');

  const meeting = {
    id: 'meeting_1',
    title: '/r/foo/bar notes',
    date: '2026-04-01T10:00:00',
    duration: '0:02',
    durationSeconds: 2,
    tag: 'work',
    tags: ['audit', '/Users/bob/secret.txt', 'hf_1234567890abcdef'],
    language: 'en',
    model: 'small',
    audioPath,
    transcriptPath,
    sourceImportPath: '/Users/bob/Desktop/private-import.wav',
    transcriptionStatus: 'completed',
    transcriptionError: null,
    transcriptionResult: { schemaVersion: 1, engine: 'whisper', language: 'en', device: 'cpu', computeType: 'int8' },
    notes: 'sk-abcdef1234567890abcdef is just a label in this note; see ~/docs and C:\\Tools',
    ai: {
      summary: {
        status: 'completed',
        markdownPath: path.join(recordingsDir, 'meeting_1.summary.md'),
        key_points: ['Ship on Friday', '/usr/local/bin cleanup'],
        key_takeaways: [['nested', 'array'], ['kept']],
        key_findings: [],
        contextTokens: 4096,
        estimatedTokens: 1200,
      },
      diarization: {
        speakerNames: { 'Speaker 1': 'Alice' },
        segmentsPath: path.join(recordingsDir, 'meeting_1.segments.json'),
      },
    },
  };
  const payload = { schemaVersion: 2, meetings: [meeting] };
  writeFileEnsureDir(path.join(recordingsDir, 'meetings.json'), JSON.stringify(payload, null, 2));

  const ipcMain = createFakeIpcMain();
  const service = createStorageExportService({
    app: { getPath: () => userDataDir, getVersion: () => '0.5.0' },
    dialog: { showSaveDialog: async () => ({ canceled: false, filePath: exportTarget }) },
    shell: { openPath: async () => '' },
  });
  service.registerIpcHandlers(ipcMain);

  const res = await ipcMain.invoke('export-user-data-zip', {});
  assert.equal(res.success, true);

  const extractDir = path.join(rootDir, 'extracted');
  const verified = extractAndVerifyZipWithPython(exportTarget, extractDir);
  assert.equal(verified.bad, null);

  const exported = JSON.parse(fs.readFileSync(path.join(extractDir, 'recordings', 'meetings.json'), 'utf8'));
  const expectedMeeting = JSON.parse(JSON.stringify(meeting));
  expectedMeeting.audioPath = 'recordings/meeting_1.opus';
  expectedMeeting.transcriptPath = 'recordings/meeting_1.md';
  delete expectedMeeting.sourceImportPath; // host path outside recordings
  expectedMeeting.ai.summary.markdownPath = 'recordings/meeting_1.summary.md';
  expectedMeeting.ai.diarization.segmentsPath = 'recordings/meeting_1.segments.json';
  assert.deepEqual(exported, { schemaVersion: 2, meetings: [expectedMeeting] });
  assert.ok(!JSON.stringify(exported).includes(userDataDir));
});

test('export-user-data-zip keeps case-variant recording files distinct for case-insensitive extraction', async (t) => {
  const rootDir = makeTempDir();
  t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));

  const userDataDir = path.join(rootDir, 'userData');
  const recordingsDir = path.join(userDataDir, 'recordings');
  const upper = path.join(recordingsDir, 'Clip.opus');
  const lower = path.join(recordingsDir, 'clip.opus');
  writeFileEnsureDir(upper, Buffer.alloc(10, 1));
  try {
    writeFileEnsureDir(lower, Buffer.alloc(20, 2));
  } catch (_) {
    t.skip('Case-insensitive filesystem');
    return;
  }
  if (fs.readdirSync(recordingsDir).length < 2) {
    t.skip('Case-insensitive filesystem');
    return;
  }
  writeFileEnsureDir(path.join(recordingsDir, 'meetings.json'), JSON.stringify({
    meetings: [{ id: 'a', audioPath: upper }, { id: 'b', audioPath: lower }],
  }));
  const exportTarget = path.join(rootDir, 'out', 'case.zip');
  const service = createStorageExportService({
    app: { getPath: () => userDataDir, getVersion: () => '0.5.0' },
    dialog: { showSaveDialog: async () => ({ canceled: false, filePath: exportTarget }) },
    shell: { openPath: async () => '' },
  });
  const res = await service.exportUserDataZip({}, {});
  assert.equal(res.success, true);
  const extractDir = path.join(rootDir, 'extracted');
  const verified = extractAndVerifyZipWithPython(exportTarget, extractDir);
  const names = Object.keys(verified.entries).filter((n) => n.toLowerCase().startsWith('recordings/clip'));
  assert.deepEqual(names.sort(), ['recordings/Clip.opus', 'recordings/clip~2.opus']);
  assert.equal(new Set(names.map((n) => n.toLowerCase())).size, 2);
  const exportedMeetings = JSON.parse(fs.readFileSync(path.join(extractDir, 'recordings', 'meetings.json'), 'utf8'));
  assert.equal(exportedMeetings.meetings[0].audioPath, 'recordings/Clip.opus');
  assert.equal(exportedMeetings.meetings[1].audioPath, 'recordings/clip~2.opus');
  assert.equal(verified.entries['recordings/clip~2.opus'].size, 20);
  const manifest = JSON.parse(fs.readFileSync(path.join(extractDir, 'manifest.json'), 'utf8'));
  const renamed = manifest.files.find((f) => f.path === 'recordings/clip~2.opus');
  assert.equal(renamed.sourcePath, 'recordings/clip.opus');
});

test('cancel during the save dialog skips the scan; quit abort removes the partial archive', async (t) => {
  const rootDir = makeTempDir();
  t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));
  const userDataDir = path.join(rootDir, 'userData');
  writeFileEnsureDir(path.join(userDataDir, 'recordings', 'clip.opus'), Buffer.alloc(64, 1));
  const outDir = path.join(rootDir, 'out');
  const exportTarget = path.join(outDir, 'export.zip');

  // 1. Cancel while the native dialog is open: no scan, cancelled result.
  const phases = [];
  let service;
  service = createStorageExportService({
    app: { getPath: () => userDataDir, getVersion: () => '0.5.0' },
    dialog: {
      showSaveDialog: async () => {
        service.cancelDataExport();
        return { canceled: false, filePath: exportTarget };
      },
    },
    shell: { openPath: async () => '' },
    sendToRenderer: (channel, payload) => phases.push(payload.phase),
  });
  const cancelled = await service.exportUserDataZip({}, {});
  assert.deepEqual(cancelled, { success: false, cancelled: true });
  assert.ok(!phases.includes('scanning'));
  assert.ok(!fs.existsSync(exportTarget));

  // 2. Quit while archiving: the temp archive is removed and nothing is published.
  let quitService;
  let aborted = false;
  quitService = createStorageExportService({
    app: { getPath: () => userDataDir, getVersion: () => '0.5.0' },
    dialog: { showSaveDialog: async () => ({ canceled: false, filePath: exportTarget }) },
    shell: { openPath: async () => '' },
    sendToRenderer: (channel, payload) => {
      if (payload.phase === 'archiving' && !aborted) {
        aborted = true;
        assert.equal(quitService.abortActiveExportForQuit(), true);
      }
    },
  });
  const quitRes = await quitService.exportUserDataZip({}, {});
  assert.equal(quitRes.cancelled, true);
  assert.equal(quitService.abortActiveExportForQuit(), false, 'No active export after it settles');
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(fs.existsSync(outDir) ? fs.readdirSync(outDir) : [], []);
});

test('quit abort while the destination folder is being created never opens a temp archive', async (t) => {
  const rootDir = makeTempDir();
  t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));
  const userDataDir = path.join(rootDir, 'userData');
  writeFileEnsureDir(path.join(userDataDir, 'recordings', 'clip.opus'), Buffer.alloc(64, 1));
  const outDir = path.join(rootDir, 'out');
  const exportTarget = path.join(outDir, 'export.zip');

  let service;
  let createWriteStreamCalls = 0;
  const fakeFs = Object.assign(Object.create(fs), {
    createWriteStream(p) {
      createWriteStreamCalls += 1;
      return fs.createWriteStream(p);
    },
  });
  Object.defineProperty(fakeFs, 'promises', {
    value: Object.assign(Object.create(fs.promises), {
      mkdir: async (dir, opts) => {
        const result = await fs.promises.mkdir(dir, opts);
        assert.equal(service.abortActiveExportForQuit(), true);
        return result;
      },
    }),
  });
  const phases = [];
  service = createStorageExportService({
    app: { getPath: () => userDataDir, getVersion: () => '0.5.0' },
    fs: fakeFs,
    dialog: { showSaveDialog: async () => ({ canceled: false, filePath: exportTarget }) },
    shell: { openPath: async () => '' },
    sendToRenderer: (channel, payload) => phases.push(payload.phase),
  });
  const res = await service.exportUserDataZip({}, {});
  assert.deepEqual(res, { success: false, cancelled: true });
  assert.equal(createWriteStreamCalls, 0, 'No temp archive may be opened after a quit abort');
  assert.equal(phases[phases.length - 1], 'cancelled');
  assert.deepEqual(fs.readdirSync(outDir), []);
});

test('export renames the temp archive only after its file descriptor is closed', async (t) => {
  const rootDir = makeTempDir();
  t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));
  const userDataDir = path.join(rootDir, 'userData');
  writeFileEnsureDir(path.join(userDataDir, 'recordings', 'clip.opus'), Buffer.alloc(64, 1));
  const exportTarget = path.join(rootDir, 'out', 'export.zip');

  let stream = null;
  let closedAtRename = null;
  const fakeFs = Object.assign(Object.create(fs), {
    createWriteStream(p) {
      stream = fs.createWriteStream(p);
      return stream;
    },
  });
  Object.defineProperty(fakeFs, 'promises', {
    value: Object.assign(Object.create(fs.promises), {
      rename: async (from, to) => {
        closedAtRename = stream.closed;
        return fs.promises.rename(from, to);
      },
    }),
  });
  const service = createStorageExportService({
    app: { getPath: () => userDataDir, getVersion: () => '0.5.0' },
    fs: fakeFs,
    dialog: { showSaveDialog: async () => ({ canceled: false, filePath: exportTarget }) },
    shell: { openPath: async () => '' },
  });
  const res = await service.exportUserDataZip({}, {});
  assert.equal(res.success, true);
  assert.equal(closedAtRename, true);
});

test('free-space check walks up to an existing ancestor when the destination folder does not exist yet', async (t) => {
  const rootDir = makeTempDir();
  t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));
  const userDataDir = path.join(rootDir, 'userData');
  writeFileEnsureDir(path.join(userDataDir, 'recordings', 'clip.opus'), Buffer.alloc(1024, 9));
  const exportTarget = path.join(rootDir, 'not', 'yet', 'created', 'export.zip');
  const statted = [];
  const fakeFs = Object.assign(Object.create(fs), {
    statfsSync: (p) => {
      if (!fs.existsSync(p)) {
        const err = new Error('ENOENT');
        err.code = 'ENOENT';
        throw err;
      }
      statted.push(p);
      return { bavail: 100, bsize: 4096 };
    },
  });
  const service = createStorageExportService({
    app: { getPath: () => userDataDir, getVersion: () => '0.5.0' },
    fs: fakeFs,
    dialog: { showSaveDialog: async () => ({ canceled: false, filePath: exportTarget }) },
    shell: { openPath: async () => '' },
  });
  const res = await service.exportUserDataZip({}, {});
  assert.equal(res.success, false);
  assert.equal(res.code, 'INSUFFICIENT_DISK_SPACE');
  assert.deepEqual(statted, [rootDir]);
});

test('export-user-data-zip avoids case-insensitive .TXT + .md collision when generating plain-text transcripts', async (t) => {
  const rootDir = makeTempDir();
  t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));

  const userDataDir = path.join(rootDir, 'userData');
  const recordingsDir = path.join(userDataDir, 'recordings');
  const exportTarget = path.join(rootDir, 'out', 'case-collision.zip');

  const mdPath = path.join(recordingsDir, 'meeting_1.md');
  const upperTxtPath = path.join(recordingsDir, 'meeting_1.TXT');
  writeFileEnsureDir(mdPath, '# Sync\n\n**[00:00 - 00:05]** Hello world.\n');
  writeFileEnsureDir(upperTxtPath, 'Pre-existing uppercase TXT transcript\n');
  writeFileEnsureDir(
    path.join(recordingsDir, 'meetings.json'),
    JSON.stringify({
      meetings: [
        {
          id: 'meeting_1',
          title: 'Sync',
          transcriptPath: mdPath,
        },
      ],
    }, null, 2),
  );

  const ipcMain = createFakeIpcMain();
  const service = createStorageExportService({
    app: { getPath: () => userDataDir, getVersion: () => '0.5.0' },
    dialog: { showSaveDialog: async () => ({ canceled: false, filePath: exportTarget }) },
    shell: { openPath: async () => '' },
  });
  service.registerIpcHandlers(ipcMain);

  const res = await ipcMain.invoke('export-user-data-zip', {});
  assert.equal(res.success, true);

  const extractDir = path.join(rootDir, 'extracted');
  const verified = extractAndVerifyZipWithPython(exportTarget, extractDir);
  assert.equal(verified.bad, null);

  const entryNames = Object.keys(verified.entries);
  const txtMatches = entryNames.filter((n) => n.toLowerCase() === 'recordings/meeting_1.txt');
  assert.deepEqual(txtMatches, ['recordings/meeting_1.TXT'], 'Must not generate colliding lowercase .txt alongside .TXT');
});

test('remove-retired-whisper-cache enforces mutual exclusion with concurrent remove, clearTransientCaches, and quit', async (t) => {
  const rootDir = makeTempDir();
  t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));

  const userDataDir = path.join(rootDir, 'userData');
  const homeDir = path.join(rootDir, 'home');
  const repoDir = path.join(homeDir, '.cache', 'huggingface', 'hub', 'models--Systran--faster-whisper-small');
  writeFileEnsureDir(path.join(repoDir, 'blobs', 'x'), Buffer.alloc(16, 1));
  writeFileEnsureDir(path.join(userDataDir, 'ai-addons', 'partial.download'), Buffer.alloc(8, 2));

  let quitCommitted = false;
  let releaseRm;
  const rmStarted = new Promise((resolve) => {
    releaseRm = resolve;
  });
  let unblockRm;
  const rmGate = new Promise((resolve) => {
    unblockRm = resolve;
  });

  const wrappedFs = {
    ...fs,
    promises: {
      ...fs.promises,
      async rm(target, options) {
        releaseRm();
        await rmGate;
        return fs.promises.rm(target, options);
      },
    },
  };

  const service = createStorageExportService({
    app: { getPath: () => userDataDir, getVersion: () => '0.5.0' },
    fs: wrappedFs,
    homeDir,
    dialog: { showSaveDialog: async () => ({ canceled: true }) },
    shell: { openPath: async () => '' },
    isQuitCommitted: () => quitCommitted,
  });

  const first = service.removeRetiredWhisperCache({ id: 'models--Systran--faster-whisper-small' });
  await rmStarted;
  assert.equal(service.hasActiveCacheMutation(), true);

  // Concurrent remove and clearTransientCaches must both return CACHE_CLEAR_BUSY.
  const concurrentRemove = await service.removeRetiredWhisperCache({ id: 'models--Systran--faster-whisper-small' });
  assert.equal(concurrentRemove.success, false);
  assert.equal(concurrentRemove.code, 'CACHE_CLEAR_BUSY');

  const concurrentClear = await service.clearTransientCaches();
  assert.equal(concurrentClear.success, false);
  assert.equal(concurrentClear.code, 'CACHE_CLEAR_BUSY');

  let drained = false;
  const drainPromise = service.waitForCacheMutationIdle().then(() => { drained = true; });
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(drained, false);

  unblockRm();
  const firstResult = await first;
  await drainPromise;
  assert.equal(firstResult.success, true);
  assert.equal(firstResult.removed, true);
  assert.equal(drained, true);
  assert.equal(service.hasActiveCacheMutation(), false);

  // Once quit is committed, cache removal refuses with CACHE_CLEAR_BUSY.
  quitCommitted = true;
  const duringQuit = await service.removeRetiredWhisperCache({ id: 'models--Systran--faster-whisper-small' });
  assert.equal(duringQuit.success, false);
  assert.equal(duringQuit.code, 'CACHE_CLEAR_BUSY');
});
