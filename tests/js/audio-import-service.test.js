'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { createAudioImportService } = require('../../src/main/audio-import-service');
const ffmpegPath = process.env.AVANEVIS_TEST_FFMPEG
  ? path.resolve(process.env.AVANEVIS_TEST_FFMPEG) : 'ffmpeg';

test('imports real WAV, MP3 and Opus as playable owned copies and preserves sources', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'avanevis-import-test-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  let source;
  const phases = [];
  const service = createAudioImportService({
    dialog: { showOpenDialog: async () => ({ filePaths: [source] }) },
    getMainWindow: () => null, getRecordingsDir: () => path.join(root, 'recordings'),
    ffmpegPath, isQuitCommitted: () => false, validateImportSelection: async () => {},
    sendToRenderer: (_channel, payload) => phases.push(payload.phase),
    finalizeRecordingTranscription: async ({ audioPath, duration, title }) => {
      assert.ok(duration > 0);
      assert.equal(title, 'sample');
      execFileSync(ffmpegPath, ['-v', 'error', '-i', audioPath, '-f', 'null', '-']);
      return { success: true, meeting: { id: '1' } };
    },
  });
  for (const ext of ['wav', 'mp3', 'opus']) {
    source = path.join(root, `sample.${ext}`);
    execFileSync(ffmpegPath, ['-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=0.2', '-y', source]);
    const original = await fs.readFile(source);
    assert.equal((await service.select()).name, `sample.${ext}`);
    assert.equal((await service.start({})).success, true);
    assert.deepEqual(await fs.readFile(source), original);
    assert.deepEqual(await fs.readdir(path.join(root, 'recordings')), []);
  }
  // How far it is comes with the phase, so 'preparing' comes more than once.
  assert.deepEqual(phases.filter((phase, index) => phase !== phases[index - 1]), ['preparing', 'saving', 'preparing', 'saving', 'preparing', 'saving']);
  source = path.join(root, 'bad.wav');
  await fs.writeFile(source, 'bad');
  await service.select();
  assert.equal((await service.start({})).code, 'IMPORT_INVALID_AUDIO');
  assert.equal(await fs.readFile(source, 'utf8'), 'bad');
  assert.deepEqual(await fs.readdir(path.join(root, 'recordings')), []);
  source = path.join(root, 'empty.wav');
  await fs.writeFile(source, '');
  await service.select();
  assert.equal((await service.start({})).code, 'IMPORT_INVALID_AUDIO');
  assert.equal((await fs.stat(source)).size, 0);
  assert.deepEqual(await fs.readdir(path.join(root, 'recordings')), []);
});

test('busy and cancellation settle before staging and never commit', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'avanevis-import-cancel-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const source = path.join(root, 'sample.wav');
  await fs.writeFile(source, 'source');
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let commits = 0;
  const service = createAudioImportService({
    dialog: { showOpenDialog: async () => ({ filePaths: [source] }) },
    getMainWindow: () => null, getRecordingsDir: () => path.join(root, 'recordings'),
    ffmpegPath, isQuitCommitted: () => false,
    validateImportSelection: () => gate, sendToRenderer: () => {},
    finalizeRecordingTranscription: async () => { commits += 1; },
  });
  await service.select();
  const started = service.start({});
  assert.equal((await service.start({})).code, 'IMPORT_BUSY');
  const cancelled = service.cancel();
  release();
  assert.equal((await started).code, 'IMPORT_CANCELLED');
  assert.equal((await cancelled).success, true);
  assert.equal(commits, 0);
  assert.equal(await fs.readFile(source, 'utf8'), 'source');
});

test('failed save can retry the same source; a saved admission failure clears it', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'avanevis-import-retry-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const source = path.join(root, 'private.wav');
  execFileSync(ffmpegPath, ['-v', 'error', '-f', 'lavfi', '-i', 'sine=duration=0.1', '-y', source]);
  const original = await fs.readFile(source);
  let calls = 0;
  const service = createAudioImportService({
    dialog: { showOpenDialog: async () => ({ filePaths: [source] }) }, getMainWindow: () => null,
    getRecordingsDir: () => path.join(root, 'recordings'), ffmpegPath,
    isQuitCommitted: () => false, validateImportSelection: async () => {}, sendToRenderer: () => {},
    finalizeRecordingTranscription: async () => ++calls === 1
      ? { success: false, code: 'ENOSPC', error: `/secret/path ${source}` }
      : { success: false, code: 'TRANSCRIPTION_ADMISSION_FAILED', error: `/secret/path ${source}`, meeting: { id: 'saved' } },
  });
  await service.select();
  const first = await service.start({});
  assert.equal(first.code, 'ENOSPC');
  assert.doesNotMatch(first.error, /secret|private/);
  const second = await service.start({});
  assert.equal(second.meeting.id, 'saved');
  assert.deepEqual([first.audioTracks, second.audioTracks], [1, 1], 'also when it was not saved or not queued');
  assert.deepEqual(await fs.readFile(source), original);
  assert.doesNotMatch(second.error, /secret|private/);
  assert.equal((await service.start({})).success, false);
  assert.equal(calls, 2);
});

test('picker cannot race start, and cancel invalidates a pending picker', async () => {
  let resolvePicker;
  const service = createAudioImportService({
    dialog: { showOpenDialog: () => new Promise((resolve) => { resolvePicker = resolve; }) },
    getMainWindow: () => null, isQuitCommitted: () => false,
  });
  const picking = service.select();
  assert.equal((await service.start({})).code, 'IMPORT_BUSY');
  await service.cancel();
  resolvePicker({ filePaths: ['/private/chosen.wav'] });
  assert.equal((await picking).code, 'IMPORT_CANCELLED');
  assert.equal((await service.start({})).success, false);
});

test('rejects Ogg FLAC renamed Opus without exposing paths', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'avanevis-import-format-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const source = path.join(root, 'private.opus');
  execFileSync(ffmpegPath, ['-v', 'error', '-f', 'lavfi', '-i', 'sine=duration=0.1', '-c:a', 'flac', '-f', 'ogg', '-y', source]);
  const original = await fs.readFile(source);
  let commits = 0;
  const service = createAudioImportService({
    dialog: { showOpenDialog: async () => ({ filePaths: [source] }) }, getMainWindow: () => null,
    getRecordingsDir: () => path.join(root, 'recordings'), ffmpegPath,
    isQuitCommitted: () => false, validateImportSelection: async () => {}, sendToRenderer: () => {},
    finalizeRecordingTranscription: async () => { commits++; },
  });
  await service.select();
  const result = await service.start({});
  assert.equal(result.code, 'IMPORT_INVALID_AUDIO');
  assert.doesNotMatch(result.error, /private|avanevis-import-format/);
  assert.equal(commits, 0);
  assert.deepEqual(await fs.readFile(source), original);
});

test('late cancel cannot interrupt the commit', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'avanevis-import-commit-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const source = path.join(root, 'test.wav');
  execFileSync(ffmpegPath, ['-v', 'error', '-f', 'lavfi', '-i', 'sine=duration=0.1', '-y', source]);
  const original = await fs.readFile(source);
  let release, entered;
  const inCommit = new Promise((resolve) => { entered = resolve; });
  const gate = new Promise((resolve) => { release = resolve; });
  const service = createAudioImportService({
    dialog: { showOpenDialog: async () => ({ filePaths: [source] }) }, getMainWindow: () => null,
    getRecordingsDir: () => path.join(root, 'recordings'), ffmpegPath,
    isQuitCommitted: () => false, validateImportSelection: async () => {}, sendToRenderer: () => {},
    finalizeRecordingTranscription: async () => { entered(); await gate; return { success: true, meeting: { id: 'saved' } }; },
  });
  await service.select();
  assert.equal(service.isSaving(), false);
  const started = service.start({});
  assert.equal(service.isSaving(), false);
  await inCommit;
  assert.equal(service.isSaving(), true, 'a quit gives the save its long time limit');
  assert.equal((await service.cancel()).code, 'IMPORT_COMMITTING');
  release();
  assert.equal((await started).meeting.id, 'saved');
  assert.deepEqual(await fs.readFile(source), original);
});

test('M6: deferred startup cleanupStaging skips an active import staging directory while removing abandoned ones', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'avanevis-import-m6-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const recordingsDir = path.join(root, 'recordings');
  await fs.mkdir(recordingsDir, { recursive: true });
  const abandonedDir = path.join(recordingsDir, '.audio-import-abandoned-old');
  await fs.mkdir(abandonedDir, { recursive: true });
  // None of these is a staging folder: they hold recordings, or are not a folder at all.
  const others = ['recording_x.capture', 'my folder', 'audio-import-notes'].map((name) => path.join(recordingsDir, name, 'mic.pcm'));
  for (const file of others) {
    await fs.mkdir(path.dirname(file));
    await fs.writeFile(file, 'audio');
  }
  others.push(path.join(recordingsDir, '.audio-import-note.txt'));
  await fs.writeFile(others.at(-1), 'a file');
  const linked = path.join(root, 'elsewhere');
  await fs.mkdir(linked);
  await fs.writeFile(path.join(linked, 'kept.wav'), 'audio');
  await fs.symlink(linked, path.join(recordingsDir, '.audio-import-link'), 'junction');
  others.push(path.join(recordingsDir, '.audio-import-link', 'kept.wav'));

  const source = path.join(root, 'test.wav');
  execFileSync(ffmpegPath, ['-v', 'error', '-f', 'lavfi', '-i', 'sine=duration=0.1', '-y', source]);

  const original = await fs.readFile(source);
  let enteredCommit;
  let releaseCommit;
  let observedStagingPath = null;
  const inCommit = new Promise((resolve) => { enteredCommit = resolve; });
  const gate = new Promise((resolve) => { releaseCommit = resolve; });

  const service = createAudioImportService({
    dialog: { showOpenDialog: async () => ({ filePaths: [source] }) },
    getMainWindow: () => null,
    getRecordingsDir: () => recordingsDir,
    ffmpegPath,
    isQuitCommitted: () => false,
    validateImportSelection: async () => {},
    sendToRenderer: () => {},
    finalizeRecordingTranscription: async ({ audioPath }) => {
      observedStagingPath = path.dirname(audioPath);
      enteredCommit();
      await gate;
      // Active staging audio must still exist!
      const st = await fs.stat(audioPath);
      assert.ok(st.size > 0);
      return { success: true, meeting: { id: 'm6-saved' } };
    },
  });

  await service.select();
  const importPromise = service.start({});
  await inCommit;
  assert.ok(observedStagingPath);

  // Deferred startup cleanup fires while import is active!
  await service.cleanupStaging();
  assert.equal(require('node:fs').existsSync(abandonedDir), false, 'abandoned staging dir must be removed');
  assert.equal(require('node:fs').existsSync(observedStagingPath), true, 'active import staging dir must NOT be deleted');
  for (const file of others) assert.ok((await fs.stat(file)).size > 0, file);

  releaseCommit();
  const res = await importPromise;
  assert.equal(res.meeting.id, 'm6-saved');
  assert.deepEqual(await fs.readFile(source), original);
  assert.equal(require('node:fs').existsSync(observedStagingPath), false, 'staging dir cleaned after import completes');
});

test('L7: staging directory is registered before mkdir so concurrent cleanupStaging cannot race its creation', async (t) => {
  const nodeFs = require('node:fs');
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'avanevis-import-l7-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const recordingsDir = path.join(root, 'recordings');
  await fs.mkdir(recordingsDir, { recursive: true });
  const source = path.join(root, 'race.wav');
  execFileSync(ffmpegPath, ['-v', 'error', '-f', 'lavfi', '-i', 'sine=duration=0.1', '-y', source]);

  const original = await fs.readFile(source);
  let racedCleanupPromise = null;
  let createdStagingDir = null;
  const origMkdir = nodeFs.promises.mkdir;
  let service;
  nodeFs.promises.mkdir = async function patchedMkdir(targetPath, opts) {
    const res = await origMkdir.call(this, targetPath, opts);
    if (String(path.basename(String(targetPath))).startsWith('.audio-import-')) {
      createdStagingDir = String(targetPath);
      // Fire cleanupStaging immediately upon directory creation, BEFORE start() resumes!
      racedCleanupPromise = service.cleanupStaging();
      await racedCleanupPromise;
    }
    return res;
  };
  t.after(() => { nodeFs.promises.mkdir = origMkdir; });

  service = createAudioImportService({
    dialog: { showOpenDialog: async () => ({ filePaths: [source] }) },
    getMainWindow: () => null,
    getRecordingsDir: () => recordingsDir,
    ffmpegPath,
    isQuitCommitted: () => false,
    validateImportSelection: async () => {},
    sendToRenderer: () => {},
    finalizeRecordingTranscription: async ({ audioPath }) => {
      assert.equal(nodeFs.existsSync(audioPath), true, 'staging audio must survive concurrent cleanup at mkdir');
      return { success: true, meeting: { id: 'l7-saved' } };
    },
  });

  await service.select();
  const res = await service.start({});
  assert.ok(createdStagingDir);
  assert.ok(racedCleanupPromise);
  assert.equal(res.meeting.id, 'l7-saved');
  assert.deepEqual(await fs.readFile(source), original);
  assert.equal(nodeFs.existsSync(createdStagingDir), false);
});

test('no import starts or is saved after a quit was chosen, and a quit waits for one that is being saved', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'avanevis-import-quit-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const source = path.join(root, 'test.wav');
  execFileSync(ffmpegPath, ['-v', 'error', '-f', 'lavfi', '-i', 'sine=duration=0.1', '-y', source]);
  let quitting = false;
  let quitDuringCheck = false;
  let saves = 0;
  let release;
  let entered;
  const inCommit = new Promise((resolve) => { entered = resolve; });
  const service = createAudioImportService({
    dialog: { showOpenDialog: async () => ({ filePaths: [source] }) }, getMainWindow: () => null,
    getRecordingsDir: () => path.join(root, 'recordings'), ffmpegPath, sendToRenderer: () => {},
    isQuitCommitted: () => quitting, validateImportSelection: async () => { if (quitDuringCheck) quitting = true; },
    finalizeRecordingTranscription: async () => {
      saves += 1;
      entered();
      await new Promise((resolve) => { release = resolve; });
      return { success: true, meeting: { id: 'saved' } };
    },
  });
  await service.drain();

  await service.select();
  quitting = true;
  assert.equal((await service.select()).code, 'IMPORT_BUSY');
  assert.equal((await service.start({})).code, 'IMPORT_BUSY');
  quitting = false;
  quitDuringCheck = true;
  assert.equal((await service.start({})).code, 'IMPORT_CANCELLED');
  assert.equal(saves, 0);
  assert.deepEqual(await fs.readdir(path.join(root, 'recordings')), []);

  quitting = false;
  quitDuringCheck = false;
  await service.select();
  const started = service.start({});
  await inCommit;
  quitting = true;
  let drained = false;
  const drain = service.drain().then(() => { drained = true; });
  await new Promise((resolve) => { setTimeout(resolve, 30); });
  assert.equal(drained, false);
  release();
  assert.equal((await started).meeting.id, 'saved');
  await drain;
});
