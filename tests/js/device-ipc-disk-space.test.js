'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');

const {
  createDeviceIpc,
  buildDiskSpaceResult,
  buildUnknownDiskSpaceResult,
  DISK_WARNING_BYTES,
  DISK_CRITICAL_BYTES,
  DISK_SPACE_WARNING_MESSAGE,
  DISK_SPACE_CRITICAL_MESSAGE,
} = require('../../src/main/device-ipc');

test('buildDiskSpaceResult reports healthy space without warning', () => {
  const result = buildDiskSpaceResult(DISK_WARNING_BYTES);
  assert.equal(result.success, true);
  assert.equal(result.availableBytes, DISK_WARNING_BYTES);
  assert.equal(result.warning, null);
  assert.equal(result.level, null);
  assert.match(result.availableGB, /^\d+\.\d{2}$/);
});

test('buildDiskSpaceResult warns below 10 GB and marks critical below 2 GB', () => {
  const warning = buildDiskSpaceResult(DISK_WARNING_BYTES - 1);
  assert.equal(warning.warning, DISK_SPACE_WARNING_MESSAGE);
  assert.equal(warning.level, 'warning');

  const critical = buildDiskSpaceResult(DISK_CRITICAL_BYTES - 1);
  assert.equal(critical.warning, DISK_SPACE_CRITICAL_MESSAGE);
  assert.equal(critical.level, 'critical');
});

test('the free space and both warnings count in thousands, like every other size in the app', () => {
  assert.deepEqual(
    [10e9, 10e9 - 1, 2e9, 2e9 - 1].map((bytes) => buildDiskSpaceResult(bytes).level),
    [null, 'warning', 'warning', 'critical'],
  );
  assert.equal(buildDiskSpaceResult(9.5e9).availableGB, '9.50');
});

test('buildUnknownDiskSpaceResult is non-blocking', () => {
  assert.deepEqual(buildUnknownDiskSpaceResult(), {
    success: true,
    availableBytes: -1,
    availableGB: null,
    warning: null,
    level: null,
  });
});

function createTempRecordingsRoot() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-disk-'));
  const recordingsDir = path.join(root, 'recordings');
  fs.mkdirSync(recordingsDir, { recursive: true });
  return { root, recordingsDir };
}

function createDiskProbeService({ recordingsDir, statfs, logWarn, files = fs, now }) {
  return createDeviceIpc({
    app: {
      getPath: () => path.dirname(recordingsDir),
    },
    path,
    fs: files,
    spawn: () => {
      throw new Error('spawn should not be used by disk probe tests');
    },
    spawnTrackedPython: () => {
      throw new Error('spawnTrackedPython should not be used by disk probe tests');
    },
    pythonConfig: { backendPath: rootPlaceholder() },
    getBackendModuleArgs: () => [],
    appendSpawnLogBuffer: () => {},
    runProcessWithTimeout: async () => {
      throw new Error('shell disk probes must not be used');
    },
    assertTrustedRendererSender() {},
    buildMacOSPermissionCheckFailureStatus: () => ({}),
    MACOS_PERMISSION_CHECK_TIMEOUT_MS: 1000,
    statfs,
    logWarn,
    now,
  });
}

/** Checks of a volume that answers when the test says so, on a made-up clock. */
function createSlowVolume(t, { isRunning = false } = {}) {
  if (!isRunning) t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const { root, recordingsDir } = createTempRecordingsRoot();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const requests = [];
  const warnings = [];
  const service = createDiskProbeService({
    recordingsDir,
    files: { ...fs, promises: { ...fs.promises, access: async () => {} } },
    logWarn: (...args) => warnings.push(args.join(' ')),
    statfs: () => new Promise((resolve, reject) => { requests.push({ resolve, reject }); }),
  });
  const settle = async () => { for (let turn = 0; turn < 20; turn += 1) await Promise.resolve(); }; // eslint-disable-line no-await-in-loop
  return {
    requests,
    warnings,
    wait: async (seconds) => { t.mock.timers.tick(seconds * 1000); await settle(); },
    answer: async (kilobytes) => { requests.at(-1).resolve({ bavail: kilobytes, bsize: 1024 }); await settle(); },
    fail: async () => { requests.at(-1).reject(new Error('device not ready')); await settle(); },
    /** One check, which must end after at most two seconds. The volume answers it at once with `kilobytes`. */
    check: async (kilobytes) => {
      let result = null;
      service.checkDiskSpace().then((value) => { result = value; });
      await settle();
      if (kilobytes) requests.at(-1).resolve({ bavail: kilobytes, bsize: 1024 });
      await settle();
      t.mock.timers.tick(2000);
      await settle();
      return result && { availableBytes: result.availableBytes, isLate: Boolean(result.isLate) };
    },
  };
}

const UNKNOWN = { availableBytes: -1, isLate: false };

test('a volume that needs more than two seconds is known from its last answer', async (t) => {
  const volume = createSlowVolume(t);
  assert.deepEqual(await volume.check(), UNKNOWN);
  for (const kilobytes of [5, 4, 3]) {
    await volume.wait(1);
    await volume.answer(kilobytes);
    await volume.wait(27);
    assert.deepEqual(await volume.check(), { availableBytes: kilobytes * 1024, isLate: true }); // eslint-disable-line no-await-in-loop
  }
  assert.equal(volume.requests.length, 4, 'each check asks anew');
  assert.deepEqual(volume.warnings, ['Disk space probe did not answer in time']);
});

test('a kept answer is not used after 90 seconds, and not after a newer request failed', async (t) => {
  const volume = createSlowVolume(t);
  await volume.check();
  await volume.answer(5);
  await volume.wait(88);
  assert.deepEqual(await volume.check(), { availableBytes: 5120, isLate: true });
  await volume.wait(1);
  assert.deepEqual(await volume.check(), UNKNOWN, 'the volume does not answer any more');
  await volume.answer(5);
  await volume.check();
  await volume.fail();
  assert.equal((await volume.check()).availableBytes, -1);
});

test('a slow volume is written to the log once, also when its late answers fail, and again after it was fast', async (t) => {
  const slow = 'Disk space probe did not answer in time';
  const failed = 'Disk space probe failed: device not ready';
  const volume = createSlowVolume(t);
  for (let round = 0; round < 3; round += 1) {
    await volume.check(); // eslint-disable-line no-await-in-loop
    await volume.fail(); // eslint-disable-line no-await-in-loop
  }
  assert.deepEqual(volume.warnings, [slow, failed]);

  const other = createSlowVolume(t, { isRunning: true });
  await other.check();
  await other.answer(5);
  await other.check();
  await other.answer(5);
  assert.deepEqual(other.warnings, [slow]);
  assert.deepEqual(await other.check(6), { availableBytes: 6144, isLate: false });
  await other.check();
  assert.deepEqual(other.warnings, [slow, slow]);
});

function rootPlaceholder() {
  return path.join(os.tmpdir(), 'avanevis-unused-backend');
}

test('checkDiskSpace uses injected statfs for known free space', async () => {
  const { root, recordingsDir } = createTempRecordingsRoot();
  const warnings = [];
  try {
    const service = createDiskProbeService({
      recordingsDir,
      logWarn: (...args) => warnings.push(args.join(' ')),
      statfs: async () => ({ bavail: 8n, bsize: 1024n * 1024n * 1024n }), // 8 GiB
    });

    const result = await service.checkDiskSpace();
    assert.equal(result.success, true);
    assert.equal(result.availableBytes, 8 * 1024 * 1024 * 1024);
    assert.equal(result.level, 'warning');
    assert.equal(result.warning, DISK_SPACE_WARNING_MESSAGE);
    assert.equal(warnings.length, 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('checkDiskSpace reports critical free space from statfs', async () => {
  const { root, recordingsDir } = createTempRecordingsRoot();
  try {
    const service = createDiskProbeService({
      recordingsDir,
      logWarn: () => {},
      statfs: async () => ({ bavail: 1, bsize: 1024 * 1024 * 1024 }), // 1 GiB
    });

    const result = await service.checkDiskSpace();
    assert.equal(result.level, 'critical');
    assert.equal(result.warning, DISK_SPACE_CRITICAL_MESSAGE);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('checkDiskSpace returns unknown space when statfs fails', async () => {
  const { root, recordingsDir } = createTempRecordingsRoot();
  const warnings = [];
  try {
    const service = createDiskProbeService({
      recordingsDir,
      logWarn: (...args) => warnings.push(args.join(' ')),
      statfs: async () => {
        throw new Error('statfs unavailable');
      },
    });

    const result = await service.checkDiskSpace();
    assert.deepEqual(result, buildUnknownDiskSpaceResult());
    assert.match(warnings.join('\n'), /statfs unavailable|Disk space probe failed/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('checkDiskSpace returns unknown space for invalid bavail/bsize', async () => {
  const { root, recordingsDir } = createTempRecordingsRoot();
  const warnings = [];
  try {
    const service = createDiskProbeService({
      recordingsDir,
      logWarn: (...args) => warnings.push(args.join(' ')),
      statfs: async () => ({ bavail: Number.NaN, bsize: 0 }),
    });

    const result = await service.checkDiskSpace();
    assert.deepEqual(result, buildUnknownDiskSpaceResult());
    assert.match(warnings.join('\n'), /invalid bavail\/bsize/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('the same disk problem is written to the log once, and again after the disk answered', async () => {
  const { root, recordingsDir } = createTempRecordingsRoot();
  const warnings = [];
  let problem = 'device not ready';
  try {
    const service = createDiskProbeService({
      recordingsDir,
      logWarn: (...args) => warnings.push(args.join(' ')),
      statfs: async () => {
        if (problem) throw new Error(problem);
        return { bavail: 8, bsize: 1024 };
      },
    });

    await service.checkDiskSpace();
    await service.checkDiskSpace();
    assert.deepEqual(warnings, ['Disk space probe failed: device not ready']);
    problem = 'another problem';
    await service.checkDiskSpace();
    assert.equal(warnings.length, 2);
    problem = null;
    assert.equal((await service.checkDiskSpace()).availableBytes, 8192);
    problem = 'another problem';
    await service.checkDiskSpace();
    assert.equal(warnings.length, 3);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('the recordings folder is looked for and made without holding up the app', async () => {
  const { root, recordingsDir } = createTempRecordingsRoot();
  const warnings = [];
  const holdsUp = () => { throw new Error('this waits for the volume'); };
  const files = { ...fs, existsSync: holdsUp, mkdirSync: holdsUp, statSync: holdsUp };
  try {
    fs.rmdirSync(recordingsDir);
    const service = createDiskProbeService({
      recordingsDir, files, logWarn: (...args) => warnings.push(args.join(' ')), statfs: async () => ({ bavail: 1, bsize: 1024 }),
    });
    for (const state of ['missing', 'there']) {
      assert.equal((await service.checkDiskSpace()).availableBytes, 1024, state); // eslint-disable-line no-await-in-loop
      assert.equal(fs.statSync(recordingsDir).isDirectory(), true);
    }
    assert.deepEqual(warnings, []);

    const refused = createDiskProbeService({
      recordingsDir: path.join(root, 'other', 'recordings'),
      files: { ...files, promises: { ...fs.promises, mkdir: async () => { throw new Error('read-only'); } } },
      logWarn: (...args) => warnings.push(args.join(' ')),
      statfs: async () => ({ bavail: 1, bsize: 1024 }),
    });
    assert.deepEqual(await refused.checkDiskSpace(), buildUnknownDiskSpaceResult());
    assert.deepEqual(warnings, ['Could not create recordings directory: read-only']);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a disk that does not answer gets one request, whoever asks', async () => {
  const { root, recordingsDir } = createTempRecordingsRoot();
  const answers = [];
  let asked = null;
  /** The next request to the disk. It comes after the look for the folder. */
  const nextRequest = () => new Promise((resolve) => { asked = resolve; });
  try {
    const service = createDiskProbeService({
      recordingsDir,
      logWarn: () => {},
      statfs: () => new Promise((resolve) => { answers.push(resolve); asked(); }),
    });

    const first = nextRequest();
    const both = [service.checkDiskSpace(), service.checkDiskSpace()];
    await first;
    assert.equal(answers.length, 1);
    answers[0]({ bavail: 1, bsize: 1024 });
    assert.deepEqual((await Promise.all(both)).map((result) => result.availableBytes), [1024, 1024]);
    const second = nextRequest();
    const later = service.checkDiskSpace();
    await second;
    assert.equal(answers.length, 2);
    answers[1]({ bavail: 2, bsize: 1024 });
    assert.equal((await later).availableBytes, 2048);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
