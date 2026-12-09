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

function makeTempDir(prefix = 'avanevis-storage-export-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function getPythonCommand() {
  for (const candidate of ['python3', 'python']) {
    try {
      execFileSync(candidate, ['--version'], { stdio: 'ignore' });
      return candidate;
    } catch (_) {
      // Try next candidate.
    }
  }
  throw new Error('Python 3 is required for ZIP verification.');
}

function extractAndVerifyZipWithPython(zipPath, extractDir) {
  const python = getPythonCommand();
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
  const stdout = execFileSync(python, ['-c', script, zipPath, extractDir], { encoding: 'utf8' });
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

test('normalizePortableMeetingRecord converts recordings paths to portable relative paths and strips outside host paths', () => {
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
      windowsLeak: 'C:\\Users\\alice\\secret\\clip.wav',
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
    assert.equal(normalized.windowsLeak, undefined);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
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

test('get-storage-usage, open-data-folder, and clear-transient-caches enforce safety and busy refusal', async (t) => {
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
    ['cancel-data-export', 'clear-transient-caches', 'export-user-data-zip', 'get-storage-usage', 'open-data-folder'],
  );

  // 1. get-storage-usage
  const usage = await ipcMain.invoke('get-storage-usage', {});
  assert.equal(usage.recordings.bytes, 1000 + Buffer.byteLength('Hello world'));
  assert.equal(usage.recordings.fileCount, 2);
  assert.equal(usage.chat.fileCount, 1);
  assert.equal(usage.searchIndex.bytes, 2048);
  assert.equal(usage.aiModels.bytes, 4096 + 3000);
  assert.equal(usage.transientCaches.bytes, 512 + 256 + 128);
  assert.equal(usage.transientCaches.fileCount, 3);
  assert.equal(
    usage.totalBytes,
    usage.recordings.bytes + usage.chat.bytes + usage.searchIndex.bytes + usage.aiModels.bytes + usage.transientCaches.bytes,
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
  assert.equal(clearRes.removedCount, 3);
  assert.equal(clearRes.freedBytes, 512 + 256 + 128);

  // Completed models and recordings are untouched
  assert.ok(fs.existsSync(path.join(userDataDir, 'recordings', 'meeting_1.opus')));
  assert.ok(fs.existsSync(path.join(userDataDir, 'ai-addons', 'models', 'qwen.gguf')));
  assert.ok(fs.existsSync(path.join(homeDir, '.cache', 'huggingface', 'hub', 'models--Systran--faster-whisper-small', 'snapshots', '1', 'model.bin')));
  assert.ok(!fs.existsSync(path.join(userDataDir, 'ai-addons', 'models', 'partial.download')));
  assert.ok(!fs.existsSync(path.join(userDataDir, 'ai-addons', 'staging.zip.tmp')));
  assert.ok(senderChecked >= 4);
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

test('export-user-data-zip fails closed on insufficient disk space with actionable GB shortfall', async (t) => {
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
  assert.match(res.error, /GB/);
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

test('export-user-data-zip sanitizes top-level array chat/threads.json for both JSON and readable Markdown', async (t) => {
  const rootDir = makeTempDir();
  t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));

  const userDataDir = path.join(rootDir, 'userData');
  const exportTarget = path.join(rootDir, 'out', 'array-threads.zip');

  writeFileEnsureDir(
    path.join(userDataDir, 'chat', 'threads.json'),
    JSON.stringify([
      {
        id: 'thread_arr_001',
        title: 'Array Format Thread',
        createdAt: '2026-04-03T10:00:00.000Z',
        apiKey: 'sk-1234567890abcdef1234567890',
        localHostPath: '/Users/alice/private/secret.txt',
        genericToken: 'hf_abcdefghijklmnop',
        scope: { type: 'all' },
        messages: [
          {
            id: 'm1',
            role: 'user',
            content: 'Summarize our quarterly goals.',
            createdAt: '2026-04-03T10:01:00.000Z',
            secretHeader: 'Bearer supersecret',
          },
          {
            id: 'm2',
            role: 'assistant',
            content: 'We focused on reliability and local exports.',
            createdAt: '2026-04-03T10:01:05.000Z',
            modelName: 'Qwen3-4B',
            hostFile: '/Users/alice/Documents/notes.md',
          },
        ],
      },
    ], null, 2),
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

  const exportedThreadsRaw = fs.readFileSync(path.join(extractDir, 'chat', 'threads.json'), 'utf8');
  const exportedThreads = JSON.parse(exportedThreadsRaw);
  assert.ok(Array.isArray(exportedThreads), 'Top-level array shape must be preserved in chat/threads.json');
  assert.equal(exportedThreads.length, 1);
  assert.equal(exportedThreads[0].title, 'Array Format Thread');
  assert.equal(exportedThreads[0].messages.length, 2);

  const readableChatEntry = Object.keys(verified.entries).find((n) => n.startsWith('chat/readable/') && n.endsWith('.md'));
  assert.ok(readableChatEntry, 'Readable Markdown file must be generated for top-level array threads');
  const readableMd = fs.readFileSync(path.join(extractDir, ...readableChatEntry.split('/')), 'utf8');
  assert.ok(readableMd.includes('# Array Format Thread'));
  assert.ok(readableMd.includes('Summarize our quarterly goals.'));
  assert.ok(readableMd.includes('We focused on reliability and local exports.'));

  for (const leak of ['sk-1234567890', '/Users/alice', 'hf_abcdefgh', 'Bearer supersecret', 'apiKey', 'secretHeader']) {
    assert.ok(!exportedThreadsRaw.includes(leak), `Leak "${leak}" found in chat/threads.json`);
    assert.ok(!readableMd.includes(leak), `Leak "${leak}" found in ${readableChatEntry}`);
  }
});

test('meetings.json normalization strips top-level secret/path sibling keys and token-shaped values under generic keys', async (t) => {
  const rootDir = makeTempDir();
  t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));

  const userDataDir = path.join(rootDir, 'userData');
  const recordingsDir = path.join(userDataDir, 'recordings');
  const exportTarget = path.join(rootDir, 'out', 'meetings-sanitized.zip');

  const audioPath = path.join(recordingsDir, 'meeting_1.opus');
  writeFileEnsureDir(audioPath, Buffer.alloc(256, 2));
  writeFileEnsureDir(
    path.join(recordingsDir, 'meetings.json'),
    JSON.stringify({
      schemaVersion: 2,
      apiKey: 'sk-1234567890abcdef1234567890',
      hostBackupDir: '/Users/bob/private/backups',
      strayToken: 'hf_abcdefghijklmnop',
      genericNote: 'ghp_1234567890123456789012345',
      meetings: [
        {
          id: 'meeting_1',
          title: 'Security Audit',
          audioPath,
          customField: 'sk-abcdef1234567890abcdef',
          bearerNote: 'Bearer secret-value',
          tags: ['audit', 'hf_1234567890abcdef', '/Users/bob/secret.txt'],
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

  const exportedRaw = fs.readFileSync(path.join(extractDir, 'recordings', 'meetings.json'), 'utf8');
  const exported = JSON.parse(exportedRaw);
  assert.equal(exported.schemaVersion, 2);
  assert.equal(exported.meetings[0].audioPath, 'recordings/meeting_1.opus');
  assert.deepEqual(exported.meetings[0].tags, ['audit']);

  for (const leak of [
    'apiKey',
    'sk-1234567890',
    'sk-abcdef1234567890',
    '/Users/bob',
    'hf_abcdefgh',
    'hf_1234567890',
    'ghp_1234567890',
    'Bearer secret-value',
  ]) {
    assert.ok(!exportedRaw.includes(leak), `Leak "${leak}" found in recordings/meetings.json`);
  }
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

test('export-user-data-zip names sibling temp file with .zip.tmp suffix and handles writeStream errors without crashing', async (t) => {
  const rootDir = makeTempDir();
  t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));

  const userDataDir = path.join(rootDir, 'userData');
  writeFileEnsureDir(path.join(userDataDir, 'recordings', 'clip.opus'), Buffer.alloc(1024, 3));

  const outDir = path.join(rootDir, 'out');
  const exportTarget = path.join(outDir, 'stream-error.zip');
  let capturedTempPath = null;

  const { Writable } = require('node:stream');
  const fakeFs = Object.assign(Object.create(fs), {
    createWriteStream(p) {
      capturedTempPath = p;
      return new Writable({
        write(_chunk, _enc, cb) {
          const err = new Error('Simulated write stream failure');
          err.code = 'EIO';
          setImmediate(() => cb(err));
        },
      });
    },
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
  assert.equal(res.code, 'EXPORT_FAILED');
  assert.ok(capturedTempPath && capturedTempPath.endsWith('.zip.tmp'), `Expected temp path to end in .zip.tmp, got: ${capturedTempPath}`);
  assert.ok(!fs.existsSync(exportTarget));
});
