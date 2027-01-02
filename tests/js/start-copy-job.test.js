'use strict';

// When the copy for a faster start is made, kept, used and given up. The real queues, real files, a fake Python child.

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createAiComputeQueue, createGpuResourceQueue } = require('../../src/main/ai-compute-queue');
const { createStartCopyJob, computeSavingSeconds, pickSpeechStarts, START_COPY_LIMITS } = require('../../src/main/transcription/start-copy-job');
const startCopy = require('../../src/main/parakeet/start-copy');
const { LINUX, MACHINE, createModel } = require('./start-copy-fixture');

const SEGMENTS = [{ start: 0.4, end: 2, text: 'Hello' }, { start: 30, end: 32, text: 'again' }];
const SLOW = { startCopy: 'none', seconds: 7.5 };
const settle = (ms = 15) => new Promise((resolve) => { setTimeout(resolve, ms); });
async function until(isSo) {
  for (const end = Date.now() + 10_000; !isSo(); await settle(2)) assert.ok(Date.now() < end, `never: ${isSo}`);
}

/**
 * `child(action, args, signal)` may answer for the Python child; else it answers as on a slow computer. With
 * `startProcess(args)` the job starts a process itself, as in the app. `world` changes the computer during a test.
 */
function setUp(t, { child = () => undefined, startProcess = null, freeMemory = 8 * 1024 ** 3, freeDisk = 100e9, limits = {} } = {}) {
  const model = createModel(t);
  const request = {
    adapterId: model.spec.adapterId, modelId: model.spec.modelId, artifactRevision: model.spec.artifactRevision, runtimeLockId: model.lock.lockDigest,
  };
  const world = { machine: MACHINE, version: '1', isFull: false, isLocked: false, mayRun: true, quit: false, freeDisk, statfsCalls: 0, status: { status: 'ready', artifactRevision: request.artifactRevision, runtimeLockId: request.runtimeLockId } };
  const log = [];
  const statusOptions = [];
  const compute = createAiComputeQueue({ createAiAddonCancelError: (message) => new Error(message) });
  const queues = { ...compute, ...createGpuResourceQueue({
    aiComputeQueue: compute, createAiAddonCancelError: (message) => new Error(message), isQuitCommitted: () => world.quit, releaseSummaryModel: async () => {},
  }) };
  const audioFile = path.join(model.userDataDir, 'talk.opus');
  fs.writeFileSync(audioFile, 'sound');
  t.mock.method(console, 'log', () => {});
  t.mock.method(console, 'warn', () => {});
  const promises = Object.assign(Object.create(fs.promises), {
    rm: async (...args) => {
      if (world.isLocked) throw Object.assign(new Error('The file is in use.'), { code: 'EBUSY' });
      return fs.promises.rm(...args);
    },
  });
  const job = createStartCopyJob({
    app: { getPath: () => model.userDataDir, getVersion: () => world.version }, path, os: { ...os, freemem: () => freeMemory },
    fs: Object.assign(Object.create(fs, { promises: { value: promises } }), {
      statfsSync: () => { world.statfsCalls += 1; return { bsize: 1, bavail: world.freeDisk, blocks: 1e12 }; },
      writeFileSync: (...args) => {
        if (world.isFull) throw Object.assign(new Error('The disk is full.'), { code: 'ENOSPC' });
        return fs.writeFileSync(...args);
      },
    }),
    pythonConfig: { ffmpegPath: 'ffmpeg', pythonExe: process.execPath, backendPath: model.userDataDir },
    getBackendModuleArgs: (name, args) => [name, ...args],
    resolveParakeetBundledSitePackages: () => '',
    spawnParakeetWithStoreCache: startProcess,
    transcriptionTargetOptions: () => LINUX,
    getParakeetStatusForJob: async (options) => { statusOptions.push(options); return world.status; },
    isQuitCommitted: () => world.quit,
    assertSafeExistingRecordingAudioPath: (file) => { fs.statSync(file); return file; },
    runBackgroundComputeAction: (action) => { world.background = queues.runBackgroundComputeAction(action); return world.background; },
    mayRunInBackground: () => world.mayRun,
    findAdapterSpec: () => model.spec,
    limits: { ...START_COPY_LIMITS, waitAfterJobMs: 0, waitWhileBusyMs: 5, ...limits },
    runStartCopyChild: startProcess ? undefined : async (args, { signal }) => {
      signal.throwIfAborted();
      const value = (name) => args[args.indexOf(name) + 1];
      const isCopy = args.includes('--copy-dir');
      const action = value('--action') === 'measure' ? (isCopy ? 'copy' : 'pinned') : value('--action');
      log.push(action);
      const answer = await child(action, args, signal);
      if (answer) return answer;
      if (action === 'key') return { ok: true, key: world.machine };
      if (action === 'make') { model.writeCopy(value('--copy-dir')); return { ok: true, key: world.machine }; }
      return { ok: true, startCopy: isCopy ? 'used' : 'none', seconds: isCopy ? 2.2 : 7.4, tokens: 9, digest: 'same' };
    },
  });
  const begin = (modelStart = SLOW, segments = SEGMENTS) => {
    const { audioFile: file = audioFile, ...asked } = request;
    job.considerAfter({ request: asked, runtimePath: 'runtime', audioFile: file, result: { modelStart, segments } });
  };
  /** Ends when what the transcription leads to has ended. */
  const after = async (...what) => {
    world.background = null;
    begin(...what);
    await settle(5); // The timer of the job is shorter, so it runs first.
    await Promise.resolve(world.background).catch(() => {});
    await settle(0);
  };
  const transcribe = (run, options = {}) => job.runWithCopy({ request, parakeetJobState: {}, throwIfBlocked: () => {}, run, ...options });
  return { ...model, ...queues, audioFile, request, world, log, statusOptions, job, begin, after, transcribe, record: () => startCopy.readRecord(model.modelPath) };
}

const ALL = ['key', 'make', 'pinned', 'copy', 'pinned', 'copy'];
const left = (app) => (fs.existsSync(app.startCopyDir) ? fs.readdirSync(app.startCopyDir).sort() : []);

test('a slow start leads to a copy that is made, measured, kept and then used', async (t) => {
  const seen = [];
  const app = setUp(t, { child: (action, args) => { seen.push([action, args]); } });
  await app.after();
  assert.deepEqual(app.log, ALL);
  assert.equal(app.record().verdict, 'kept');
  assert.deepEqual(left(app), ['copy', 'record.json']);
  // The usual check comes before any process, and the files are read anew before the copy is made.
  assert.deepEqual(app.statusOptions.map((options) => Boolean(options.isReadAnew)), [false, true]);
  const heard = seen.filter(([action]) => ['pinned', 'copy'].includes(action)).map(([, args]) => args.filter((arg) => arg.startsWith('--start=')));
  assert.deepEqual(heard, [['--start=0.4', '--start=30'], ['--start=0.4', '--start=30'], [], []]);
  const copies = [];
  const result = await app.transcribe(async (copy) => { copies.push(copy); return { text: 'x', modelStart: { startCopy: 'used' } }; });
  assert.deepEqual([copies, result.text], [[{ dir: app.keptDir, key: MACHINE }], 'x']);
  await app.after({ startCopy: 'used', seconds: 2.2 });
  assert.equal(app.log.length, ALL.length);
});

test('a start that is fast already, or a recording without speech, leads to nothing', async (t) => {
  const app = setUp(t);
  await app.after({ startCopy: 'none', seconds: 1.99 });
  await app.after(SLOW, []);
  await app.after(null);
  app.job.considerAfter({ request: { ...app.request, adapterId: 'parakeet-onnx-linux-cuda-v1' }, result: { modelStart: SLOW, segments: SEGMENTS } });
  await settle();
  assert.deepEqual([app.log, left(app)], [[], []]);
});

test('a copy that saves too little or hears something else is deleted and not made again for the same key', async (t) => {
  for (const [name, verdict, answer] of [
    ['little saving', 'no-gain', (action) => (action === 'copy' ? { ok: true, startCopy: 'used', seconds: 5.5, tokens: 9, digest: 'same' } : undefined)],
    ['one slow pinned start', 'no-gain', (() => { let first = true; return (action) => {
      if (action !== 'pinned') return undefined;
      const seconds = first ? 9 : 3;
      first = false;
      return { ok: true, startCopy: 'none', seconds, tokens: 9, digest: 'same' };
    }; })()],
    ['a slow disk', 'no-gain', (action, args) => {
      if (action !== 'make') return undefined;
      const dir = args[args.indexOf('--copy-dir') + 1];
      for (const name of ['encoder-model.int8.onnx', 'decoder_joint-model.int8.onnx']) fs.writeFileSync(path.join(dir, name), 'optimized');
      for (const [name, text] of [['config.json', '{}'], ['vocab.txt', 'words']]) fs.writeFileSync(path.join(dir, name), text);
      return { ok: true, key: MACHINE, diskReadSeconds: 7 };
    }],
    ['another text', 'different', (action) => (action === 'copy' ? { ok: true, startCopy: 'used', seconds: 2, tokens: 9, digest: 'other' } : undefined)],
  ]) {
    const app = setUp(t, { child: answer });
    await app.after();
    assert.deepEqual([app.record().verdict, left(app)], [verdict, ['record.json']], name);
    await app.after();
    assert.deepEqual(app.log, ALL, name);
    // After a restart of the app only the key is asked.
    const again = setUp(t);
    fs.cpSync(app.startCopyDir, again.startCopyDir, { recursive: true });
    await again.after();
    assert.deepEqual(again.log, ['key'], name);
    again.world.machine = 'c'.repeat(64);
    const other = setUp(t);
    fs.cpSync(app.startCopyDir, other.startCopyDir, { recursive: true });
    other.world.machine = 'c'.repeat(64);
    await other.after();
    assert.deepEqual([other.log, other.record().verdict], [ALL, 'kept'], name);
  }
});

test('the saving counts the best start of each way, and the checksum and the disk of the first start', () => {
  assert.equal(computeSavingSeconds({ pinned: [9, 7], copy: [2, 4], hashSeconds: 1.5 }), 3.5);
  assert.equal(computeSavingSeconds({ pinned: [7], copy: [2], hashSeconds: 1.5, diskReadSeconds: 0.4 }), 3.5);
  assert.equal(computeSavingSeconds({ pinned: [7], copy: [2], hashSeconds: 1.5, diskReadSeconds: 7 }), -2);
  assert.deepEqual(pickSpeechStarts([{ start: 1, text: ' ' }, ...SEGMENTS]), [0.4, 30]);
  assert.deepEqual(pickSpeechStarts([{ start: 1, text: 'a' }, { start: 5, text: 'b' }]), [1]);
});

test('no copy is made without room on the disk or in memory, or beside a recording; it comes later', async (t) => {
  for (const [name, options] of [['disk', { freeDisk: 10e9 }], ['memory', { freeMemory: 2 * 1024 ** 3 }]]) {
    const app = setUp(t, options);
    await app.after();
    assert.deepEqual([app.log, left(app)], [[], []], name);
    app.world.quit = true;
  }
  const app = setUp(t);
  app.world.mayRun = false;
  await app.after();
  assert.deepEqual(app.log, []);
  app.world.mayRun = true;
  await until(() => app.record()?.verdict);
  assert.equal(app.record().verdict, 'kept');
});

test('work that is added while the copy is made ends it at once, and it is made later without a count', async (t) => {
  let begun;
  const making = new Promise((resolve) => { begun = resolve; });
  let stopped = 0;
  const app = setUp(t, { child: (action, _args, signal) => {
    if (action !== 'make' || stopped > 0) return undefined;
    begun();
    return new Promise((_resolve, reject) => signal.addEventListener('abort', () => { stopped += 1; reject(new Error('killed')); }));
  } });
  app.begin();
  await making;
  assert.equal(app.record().attempts, 1);
  assert.equal(app.aiComputeActionQueue.hasPendingWork(), false);
  let filesThen;
  await app.enqueueGpuExclusiveComputeAction(async () => { filesThen = left(app); });
  assert.deepEqual([stopped, filesThen, app.record().attempts], [1, ['record.json'], 0]);
  await until(() => app.record().verdict);
  assert.deepEqual([app.record().verdict, app.record().attempts], ['kept', 1]);
});

test('a quit ends it at once and gives the try back before anything is awaited', async (t) => {
  let begun;
  const making = new Promise((resolve) => { begun = resolve; });
  const app = setUp(t, { child: (action, _args, signal) => {
    if (action !== 'make') return undefined;
    begun();
    return new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(new Error('killed'))));
  } });
  app.begin();
  await making;
  app.world.quit = true;
  void app.stopBackgroundComputeAction();
  assert.equal(app.record().attempts, 0);
  await settle(40);
  assert.equal(app.log.filter((action) => action === 'make').length, 1);
});

test('a copy whose making fails is given up after three tries', async (t) => {
  for (const broken of ['make', 'copy']) {
    const app = setUp(t, { child: (action) => { if (action === broken) throw new Error('The process died.'); } });
    for (let round = 0; round < 5; round += 1) await app.after();
    assert.equal(app.log.filter((action) => action === 'make').length, 3, broken);
    assert.deepEqual([app.record().verdict, left(app)], [null, ['record.json']], broken);
  }
  const unusable = setUp(t, { child: (action) => (action === 'copy' ? { ok: true, startCopy: 'failed', seconds: 7, tokens: 9, digest: 'same' } : undefined) });
  await unusable.after();
  assert.deepEqual([unusable.record().verdict, left(unusable)], [null, ['record.json']]);
});

test('the copy is made only from files that match the catalog and do not change meanwhile', async (t) => {
  const damaged = setUp(t);
  damaged.world.status = { ...damaged.world.status, status: 'repair-required' };
  await damaged.after();
  assert.deepEqual([damaged.log, left(damaged)], [[], []]);
  const damagedSince = setUp(t, { child: (action) => { if (action === 'key') damagedSince.world.status = { ...damagedSince.world.status, status: 'repair-required' }; } });
  await damagedSince.after();
  assert.deepEqual([damagedSince.log, left(damagedSince)], [['key'], ['record.json']]);
  const changing = setUp(t, { child: (action) => { if (action === 'make') fs.writeFileSync(path.join(changing.modelPath, 'encoder-model.int8.onnx'), 'another!'); } });
  await changing.after();
  assert.deepEqual([changing.log, changing.record().verdict, left(changing)], [['key', 'make'], null, ['record.json']]);
  const vocabulary = setUp(t, { child: (action, args) => {
    if (action !== 'make') return undefined;
    const dir = args[args.indexOf('--copy-dir') + 1];
    vocabulary.writeCopy(dir);
    fs.writeFileSync(path.join(dir, 'vocab.txt'), 'other');
    return { ok: true, key: MACHINE };
  } });
  await vocabulary.after();
  assert.deepEqual([vocabulary.log, vocabulary.record().verdict], [['key', 'make'], null]);
  const runtime = setUp(t, { child: (action, args) => {
    if (action !== 'make') return undefined;
    runtime.writeCopy(args[args.indexOf('--copy-dir') + 1]);
    return { ok: true, key: 'c'.repeat(64) };
  } });
  await runtime.after();
  assert.deepEqual([runtime.log, runtime.record().verdict, left(runtime)], [['key', 'make'], null, ['record.json']], 'another runtime made it');
});

test('a recording that is gone or cannot be read decides nothing', async (t) => {
  const gone = setUp(t);
  fs.rmSync(gone.audioFile);
  await gone.after();
  assert.deepEqual(gone.log, []);
  for (const [name, answer] of [['unreadable', { ok: false, reason: 'audio' }], ['no speech', { ok: true, startCopy: 'none', seconds: 7, tokens: 0, digest: 'same' }]]) {
    let isBad = true;
    const unread = setUp(t, { child: (action) => (action === 'pinned' && isBad ? answer : undefined) });
    for (const file of ['one', 'two', 'three']) {
      unread.request.audioFile = `${unread.audioFile}-${file}`;
      fs.writeFileSync(unread.request.audioFile, 'sound');
      await unread.after();
      assert.deepEqual([unread.record().verdict, unread.record().attempts, left(unread)], [null, 0, ['record.json']], name);
      const asked = unread.log.length;
      await unread.after();
      assert.equal(unread.log.length, asked, `${name}: the same recording is not asked again`);
    }
    isBad = false;
    unread.request.audioFile = unread.audioFile;
    await unread.after();
    assert.deepEqual([unread.record().verdict, unread.record().attempts], ['kept', 1], name);
  }
});

async function withCopy(t) {
  const app = setUp(t);
  await app.after();
  assert.equal(app.record().verdict, 'kept');
  return app;
}

test('a process that dies with the copy runs once more with the pinned files, and the copy is gone for good', async (t) => {
  const app = await withCopy(t);
  const runs = [];
  const run = async (copy) => {
    runs.push(Boolean(copy));
    if (copy) throw new Error('signal 11');
    return { text: 'right', modelStart: SLOW };
  };
  assert.equal((await app.transcribe(run)).text, 'right');
  assert.deepEqual([runs, app.record().verdict, left(app)], [[true, false], 'failed', ['record.json']]);
  await app.transcribe(run);
  await app.after();
  assert.deepEqual([runs, app.log], [[true, false, false], [...ALL, 'key']]);
});

test('a recording that fails both ways keeps the copy, and the job does not try the copy again', async (t) => {
  const app = await withCopy(t);
  const runs = [];
  const parakeetJobState = {};
  const run = async (copy) => { runs.push(Boolean(copy)); throw new Error(copy ? 'first' : 'second'); };
  await assert.rejects(app.transcribe(run, { parakeetJobState }), { message: 'second' });
  await assert.rejects(app.transcribe(run, { parakeetJobState }), { message: 'second' });
  assert.deepEqual([runs, app.record().verdict], [[true, false, false], 'kept']);
});

test('a cancel or a quit is not repeated and not held against the copy; running out of time is', async (t) => {
  for (const [name, blocked, verdict] of [['cancel', true, 'kept'], ['out of time', false, 'failed']]) {
    const app = await withCopy(t);
    const controller = new AbortController();
    let isBlocked = false;
    const runs = [];
    await assert.rejects(app.transcribe(async (copy) => {
      runs.push(Boolean(copy));
      isBlocked = blocked;
      controller.abort(new Error('ended'));
      throw new Error('killed');
    }, { signal: controller.signal, throwIfBlocked: () => { if (isBlocked) throw new Error('cancelled'); } }), { message: blocked ? 'cancelled' : 'killed' });
    assert.deepEqual([runs, app.record().verdict], [[true], verdict], name);
  }
});

test('what the process says about the copy decides whether it stays', async (t) => {
  for (const [said, verdict, files] of [['failed', 'failed', ['record.json']], ['other-computer', null, ['record.json']], ['used', 'kept', ['copy', 'record.json']]]) {
    const app = await withCopy(t);
    await app.transcribe(async () => ({ modelStart: { startCopy: said, seconds: 7 } }));
    assert.deepEqual([app.record()?.verdict, left(app)], [verdict, files], said);
  }
});

test('a damaged copy or one for another app version is deleted and the pinned files are used', async (t) => {
  // An error in here would count as one of the copy, so it is looked at afterwards.
  const given = [];
  const pinned = async (copy) => { given.push(copy); return { modelStart: SLOW }; };
  const damaged = await withCopy(t);
  fs.appendFileSync(path.join(damaged.keptDir, 'encoder-model.int8.onnx'), '!');
  await damaged.transcribe(pinned);
  assert.deepEqual([damaged.record().verdict, damaged.record().attempts, left(damaged)], [null, 1, ['record.json']]);
  await damaged.after();
  assert.deepEqual([damaged.record().verdict, damaged.record().attempts], ['kept', 2]);
  const again = [];
  await damaged.transcribe(async (copy) => { again.push(Boolean(copy)); return { modelStart: { startCopy: 'used' } }; });
  assert.deepEqual(again, [true], 'a copy made anew is used again');
  const older = await withCopy(t);
  startCopy.writeRecord(older.modelPath, { ...older.record(), pins: 'b'.repeat(64) });
  await older.transcribe(pinned);
  assert.deepEqual(given, [null, null]);
  assert.deepEqual(left(older), []);
});

test('a copy that breaks is not used again, whatever cannot be deleted or written', async (t) => {
  for (const [name, trouble, files] of [
    ['full disk', { isFull: true }, ['record.json']],
    ['files in use', { isLocked: true }, ['copy', 'record.json']],
    ['both', { isFull: true, isLocked: true }, ['copy', 'record.json']],
  ]) {
    const app = await withCopy(t);
    Object.assign(app.world, trouble);
    const runs = [];
    const run = async (copy) => {
      runs.push(Boolean(copy));
      if (copy) throw new Error('signal 11');
      return { modelStart: SLOW };
    };
    for (let job = 0; job < 3; job += 1) await app.transcribe(run);
    assert.deepEqual([runs, left(app)], [[true, false, false, false], files], name);
    // The next start of the app: one trouble alone is enough to know better.
    if (trouble.isFull && trouble.isLocked) continue;
    const next = setUp(t);
    fs.cpSync(app.startCopyDir, next.startCopyDir, { recursive: true });
    const later = [];
    await next.transcribe(async (copy) => { later.push(copy); return { modelStart: SLOW }; });
    assert.deepEqual(later, [null], name);
  }
});

test('a key that never stays the same does not lead to copies without end, but a new version of the app may try again', async (t) => {
  const app = setUp(t);
  const makings = async (rounds) => {
    const before = app.log.filter((action) => action === 'make').length;
    for (let round = 0; round < rounds; round += 1) {
      app.world.machine = String(app.log.length).padStart(64, '0');
      await app.transcribe(async (copy) => ({ modelStart: copy ? { startCopy: 'other-computer', seconds: 7 } : SLOW }));
      await app.after();
    }
    return app.log.filter((action) => action === 'make').length - before;
  };
  assert.equal(await makings(5), 3);
  const updated = setUp(t);
  fs.cpSync(app.startCopyDir, updated.startCopyDir, { recursive: true });
  updated.world.version = '2';
  updated.world.machine = 'd'.repeat(64);
  await updated.transcribe(async () => ({ modelStart: { startCopy: 'other-computer', seconds: 7 } }));
  await updated.after();
  assert.deepEqual([updated.record().verdict, updated.record().attempts], ['kept', 1]);
});

test('a making that takes too long is ended and counts', async (t) => {
  const app = setUp(t, { limits: { timeLimitMs: 30 }, child: (action, _args, signal) => (action === 'make'
    ? new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(new Error('killed')))) : undefined) });
  app.begin();
  await until(() => app.log.includes('make') && left(app).join() === 'record.json');
  assert.deepEqual([app.record().attempts, app.record().verdict], [1, null]);
});

test('upgrading the app resets a null-verdict attempt limit even when pins and machine stay the same', async (t) => {
  const app = setUp(t);
  const pins = startCopy.startCopyPins({ adapterId: app.spec.adapterId, lock: app.lock, ...LINUX });
  startCopy.writeRecord(app.modelPath, { pins, machine: MACHINE, appVersion: '1', attempts: 3, verdict: null });
  app.world.version = '2';
  await app.after();
  assert.deepEqual([app.log.includes('make'), app.record().appVersion, app.record().attempts, app.record().verdict], [true, '2', 1, 'kept']);

  const kept = await withCopy(t);
  const keptRuns = kept.log.length;
  kept.world.version = '2';
  await kept.after();
  assert.deepEqual([kept.log.slice(keptRuns), kept.record().verdict, kept.record().appVersion], [['key'], 'kept', '1'], 'kept');

  const noGain = setUp(t);
  startCopy.writeRecord(noGain.modelPath, { pins, machine: MACHINE, appVersion: '1', attempts: 3, verdict: 'no-gain' });
  noGain.world.version = '2';
  await noGain.after();
  assert.deepEqual([noGain.log, noGain.record().verdict, noGain.record().appVersion], [['key'], 'no-gain', '1'], 'no-gain');
});

test('the retry timer stops polling disk space when the model is removed or already settled', async (t) => {
  // Removed while waiting on low disk: stops polling on the next tick.
  const removed = setUp(t, { freeDisk: 1e9, limits: { waitAfterJobMs: 5, waitWhileBusyMs: 10 } });
  removed.begin();
  await until(() => removed.world.statfsCalls >= 1);
  fs.rmSync(removed.modelPath, { recursive: true, force: true });
  await settle(25);
  const stoppedAt = removed.world.statfsCalls;
  await settle(50);
  assert.equal(removed.world.statfsCalls, stoppedAt);

  // Removed before the first scheduled check: never polls disk space.
  const goneFirst = setUp(t, { freeDisk: 1e9, limits: { waitAfterJobMs: 10, waitWhileBusyMs: 10 } });
  goneFirst.begin();
  fs.rmSync(goneFirst.modelPath, { recursive: true, force: true });
  await settle(40);
  assert.equal(goneFirst.world.statfsCalls, 0);

  // Settled by an in-flight attempt while a newer wish is waiting under low disk.
  let releaseMeasure;
  const measuring = new Promise((resolve) => { releaseMeasure = resolve; });
  let enteredMeasure;
  const atMeasure = new Promise((resolve) => { enteredMeasure = resolve; });
  const settling = setUp(t, {
    limits: { waitAfterJobMs: 30, waitWhileBusyMs: 10 },
    child: async (action) => {
      if (action !== 'copy') return undefined;
      enteredMeasure();
      await measuring;
      return { ok: true, startCopy: 'used', seconds: 7.0, tokens: 9, digest: 'same' };
    },
  });
  settling.begin();
  await atMeasure;
  settling.world.freeDisk = 1e9;
  settling.begin(); // replaces wish while attempt 1 is still running
  releaseMeasure();
  await until(() => settling.record()?.verdict === 'no-gain');
  const checksAfterSettled = settling.world.statfsCalls;
  await settle(80);
  assert.equal(settling.world.statfsCalls, checksAfterSettled);

  // Recording deleted before the first scheduled check under low disk: never polls disk space.
  const deletedBefore = setUp(t, { freeDisk: 1e9, limits: { waitAfterJobMs: 10, waitWhileBusyMs: 10 } });
  deletedBefore.begin();
  fs.rmSync(deletedBefore.audioFile, { force: true });
  await settle(40);
  assert.equal(deletedBefore.world.statfsCalls, 0);

  // Recording deleted while waiting on low disk: stops polling on the next tick.
  const deletedWhileWaiting = setUp(t, { freeDisk: 1e9, limits: { waitAfterJobMs: 5, waitWhileBusyMs: 10 } });
  deletedWhileWaiting.begin();
  await until(() => deletedWhileWaiting.world.statfsCalls >= 1);
  fs.rmSync(deletedWhileWaiting.audioFile, { force: true });
  await settle(25);
  const stoppedAfterDelete = deletedWhileWaiting.world.statfsCalls;
  await settle(50);
  assert.equal(deletedWhileWaiting.world.statfsCalls, stoppedAfterDelete);
});

test('the process that makes the copy is ended at once when other work comes, also when it does not listen', async (t) => {
  const processes = [];
  const app = setUp(t, { startProcess: (args, options) => {
    processes.push({ args, options });
    const child = spawn(process.execPath, ['-e', "process.on('SIGTERM', () => {}); process.stderr.write('ready'); setInterval(() => {}, 1000)"]);
    child.stderr.once('data', () => { processes.at(-1).isReady = true; });
    child.once('close', () => { processes.at(-1).hasEnded = true; });
    t.after(() => child.kill('SIGKILL'));
    return child;
  } });
  app.begin();
  await until(() => processes[0]?.isReady);
  const { args } = processes[0];
  assert.deepEqual(args.slice(args.indexOf('--run-module')), ['--run-module', 'transcription.parakeet_start_copy', '--module-args', '--action', 'key', '--model-dir', app.modelPath]);
  assert.equal(processes[0].options.runtimeDir, 'runtime');
  const asked = Date.now();
  await app.enqueueGpuExclusiveComputeAction(async () => assert.equal(processes[0].hasEnded, true, 'never beside it'));
  // A process that is asked nicely first gets 1.5 seconds.
  assert.ok(Date.now() - asked < 1200, `${Date.now() - asked} ms`);
});
