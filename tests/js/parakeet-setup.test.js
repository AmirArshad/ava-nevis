'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const { EventEmitter } = require('node:events');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { makeTempDir } = require('./temp-dir');
const { getAcceptedParakeetDownload } = require('../../src/renderer/transcription-engine-helpers');
const { createAsyncActionQueue } = require('../../src/main/ai-compute-queue');

const {
  assertParakeetWheelDownloadAllowed,
  cleanupLegacyV2Models,
  downloadPlan,
  downloadTotalBytes,
  estimateParakeetRequiredDiskBytes,
  getComputeStatus,
  getStatus,
  invalidateStatusCache,
  modelDir,
  removeParakeet,
  resolveEffectiveRuntimeDir,
  runtimeDir,
  setupParakeet,
  stagingDir,
  storeDeviceRecordPath,
  vadDir,
  validateParakeet,
} = require('../../src/main/parakeet-setup');
const {
  launchParakeetBootstrap,
} = require('../../src/main/parakeet-runtime');

function sha256(bytes) {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

function fixtureLock() {
  const modelBytes = Buffer.from('ok');
  const wheelBytes = Buffer.from('wheel-bytes');
  const runtimeBytes = Buffer.from('data');
  return {
    lockDigest: 'ab'.repeat(32),
    model: {
      repository: 'istupakov/parakeet-tdt-0.6b-v2-onnx',
      revision: '0bbb45a3365852604aef28b538a8f066f4ccaa85',
      files: [{ path: 'config.json', sizeBytes: modelBytes.length, sha256: sha256(modelBytes) }],
    },
    vad: null,
    wheels: [{
      fileName: 'demo.whl',
      url: 'https://files.pythonhosted.org/packages/aa/demo.whl',
      sizeBytes: wheelBytes.length,
      sha256: sha256(wheelBytes),
      extractedFiles: [{ path: 'pkg/model.bin', sizeBytes: runtimeBytes.length, sha256: sha256(runtimeBytes) }],
    }],
    bytes: { modelBytes, wheelBytes, runtimeBytes },
  };
}

function userData() {
  return makeTempDir('avanevis-parakeet-setup-');
}

function bytesFor(lock, name) {
  if (lock.bytes.byName && lock.bytes.byName[name]) {
    return lock.bytes.byName[name];
  }
  if (name.endsWith('.whl')) {
    return lock.bytes.wheelBytes;
  }
  if (lock.bytes.vadBytes && name === 'silero_vad.onnx') {
    return lock.bytes.vadBytes;
  }
  return lock.bytes.modelBytes;
}

function downloaderFor(lock, mutate = () => {}) {
  return async ({ url, destinationPath }) => {
    const name = path.basename(destinationPath.replace(/\.partial$/, ''));
    let bytes = bytesFor(lock, name);
    const result = {};
    mutate({ url, destinationPath, name, result, assign(next) { bytes = next; } });
    fs.mkdirSync(path.dirname(destinationPath), { recursive: true });
    fs.writeFileSync(destinationPath, bytes);
    return result;
  };
}

function materializeFor(lock, extraRelative = null) {
  return async ({ runtimeDir }) => {
    const target = path.join(runtimeDir, 'pkg', 'model.bin');
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, lock.bytes.runtimeBytes);
    if (extraRelative) {
      const extra = path.join(runtimeDir, extraRelative);
      fs.mkdirSync(path.dirname(extra), { recursive: true });
      fs.writeFileSync(extra, Buffer.from('extra'));
    }
  };
}

function setupOptions(root, lock, overrides = {}) {
  return {
    userDataDir: root,
    operationId: 'op-1',
    operation: 'install',
    lock,
    adapterId: 'parakeet-onnx-linux-cuda-v1',
    device: 'cuda',
    downloader: downloaderFor(lock),
    materializeRuntime: materializeFor(lock),
    probeDevice: async () => ({ deviceAvailable: true, device: 'cuda' }),
    ...overrides,
  };
}

test('passive status reports not-installed without a download or device probe', async () => {
  const root = userData();
  let probed = false;
  const status = getStatus({
    userDataDir: root,
    lock: fixtureLock(),
    adapterId: 'parakeet-onnx-linux-cuda-v1',
    device: 'cuda',
    probeDevice: () => { probed = true; },
  });
  assert.equal(status.status, 'not-installed');
  assert.equal(probed, false);
  assert.ok(status.downloadBytes > 0);
  // The consent prompt shows the same free-space requirement that setup enforces.
  assert.equal(status.requiredFreeBytes, estimateParakeetRequiredDiskBytes(fixtureLock()));
  assert.ok(status.requiredFreeBytes > status.downloadBytes);
});

test('setup rejects a truncated download and keeps the previous install', async () => {
  const root = userData();
  const lock = fixtureLock();
  const previous = path.join(root, 'recordings', 'meeting.opus');
  fs.mkdirSync(path.dirname(previous), { recursive: true });
  fs.writeFileSync(previous, 'audio');
  await assert.rejects(
    setupParakeet(setupOptions(root, lock, {
      downloader: downloaderFor(lock, ({ name, assign }) => {
        if (name === 'config.json') {
          assign(Buffer.from('x'));
        }
      }),
    })),
    (error) => error.reason === 'truncated',
  );
  assert.equal(fs.readFileSync(previous, 'utf8'), 'audio');
  assert.equal(getStatus({
    userDataDir: root,
    lock,
    adapterId: 'parakeet-onnx-linux-cuda-v1',
  }).status, 'not-installed');
});

test('setup rejects a checksum mismatch and an off-allowlist redirect', async () => {
  const root = userData();
  const lock = fixtureLock();
  await assert.rejects(
    setupParakeet(setupOptions(root, lock, {
      downloader: downloaderFor(lock, ({ name, assign }) => {
        if (name === 'demo.whl') {
          assign(Buffer.alloc(lock.bytes.wheelBytes.length, 1));
        }
      }),
    })),
    (error) => error.reason === 'checksum',
  );
  await assert.rejects(
    setupParakeet(setupOptions(root, lock, {
      downloader: async ({ destinationPath }) => {
        fs.mkdirSync(path.dirname(destinationPath), { recursive: true });
        const name = path.basename(destinationPath.replace(/\.partial$/, ''));
        fs.writeFileSync(destinationPath, name === 'demo.whl' ? lock.bytes.wheelBytes : lock.bytes.modelBytes);
        return { finalUrl: 'https://evil.example/redirect' };
      },
    })),
    (error) => error.reason === 'redirect',
  );
});

test('an extra native library blocks promotion', async () => {
  const root = userData();
  const lock = fixtureLock();
  await assert.rejects(
    setupParakeet(setupOptions(root, lock, {
      materializeRuntime: materializeFor(lock, 'pkg/evil.so'),
    })),
    (error) => error.code === 'PARAKEET_RUNTIME_INVALID',
  );
  assert.equal(fs.existsSync(stagingDir(root, 'op-1')), false);
});

test('cancel during staged device validation preserves the previous Parakeet generation', async () => {
  const root = userData();
  const lock = fixtureLock();
  await setupParakeet(setupOptions(root, lock));
  const runtime = path.join(root, 'ai-addons', 'runtimes', 'parakeet', 'parakeet-onnx-linux-cuda-v1', lock.lockDigest);
  const deviceRecordPath = path.join(runtime, 'device.json');
  const previousDeviceRecord = fs.readFileSync(deviceRecordPath);
  const controller = new AbortController();

  await assert.rejects(
    setupParakeet(setupOptions(root, lock, {
      operation: 'repair',
      operationId: 'op-cancel-validation',
      cancelSignal: controller.signal,
      probeDevice: async ({ cancelSignal }) => {
        assert.equal(cancelSignal, controller.signal);
        controller.abort();
        return { deviceAvailable: true, device: 'cuda' };
      },
    })),
    (error) => error.code === 'AI_ADDON_SETUP_CANCELLED',
  );

  assert.deepEqual(fs.readFileSync(deviceRecordPath), previousDeviceRecord);
  assert.equal(getStatus({ userDataDir: root, lock, adapterId: 'parakeet-onnx-linux-cuda-v1' }).status, 'ready');
  assert.equal(fs.existsSync(stagingDir(root, 'op-cancel-validation')), false);
});

test('repair waits for the active transcription resource slot before probing or promoting', async () => {
  const root = userData();
  const lock = fixtureLock();
  await setupParakeet(setupOptions(root, lock));

  const resourceQueue = createAsyncActionQueue();
  let transcriptionActive = false;
  let releaseTranscription;
  let markTranscriptionStarted;
  const transcriptionStarted = new Promise((resolve) => { markTranscriptionStarted = resolve; });
  const transcriptionHold = new Promise((resolve) => { releaseTranscription = resolve; });
  const activeTranscription = resourceQueue.enqueue(async () => {
    transcriptionActive = true;
    markTranscriptionStarted();
    await transcriptionHold;
    transcriptionActive = false;
  });
  await transcriptionStarted;

  let markAdmissionReached;
  const admissionReached = new Promise((resolve) => { markAdmissionReached = resolve; });
  let probeCalls = 0;
  const repair = setupParakeet(setupOptions(root, lock, {
    operation: 'repair',
    operationId: 'op-resource-admission',
    runValidationAndPromotion: ({ action }) => {
      markAdmissionReached();
      return resourceQueue.enqueue(action);
    },
    probeDevice: async () => {
      probeCalls += 1;
      assert.equal(transcriptionActive, false, 'the Parakeet GPU probe must wait for transcription');
      return { deviceAvailable: true, device: 'cuda' };
    },
  }));

  let admissionWasRequested = false;
  await Promise.race([
    admissionReached.then(() => { admissionWasRequested = true; }),
    new Promise((resolve) => setTimeout(resolve, 50)),
  ]);
  const probesWhileTranscribing = probeCalls;
  const remainedReadyWhileWaiting = getStatus({
    userDataDir: root,
    lock,
    adapterId: 'parakeet-onnx-linux-cuda-v1',
    device: 'cuda',
  }).status === 'ready';

  releaseTranscription();
  await activeTranscription;
  const result = await repair;

  assert.equal(admissionWasRequested, true, 'repair must enter the shared resource admission');
  assert.equal(probesWhileTranscribing, 0);
  assert.equal(remainedReadyWhileWaiting, true);
  assert.equal(result.status, 'ready');
  assert.equal(probeCalls, 1);
});

test('failed staged GPU probe rejects repair and preserves the previous ready generation', async () => {
  const root = userData();
  const lock = fixtureLock();
  await setupParakeet(setupOptions(root, lock));
  const runtime = path.join(root, 'ai-addons', 'runtimes', 'parakeet', 'parakeet-onnx-linux-cuda-v1', lock.lockDigest);
  const deviceRecordPath = path.join(runtime, 'device.json');
  const previousDeviceRecord = fs.readFileSync(deviceRecordPath);

  await assert.rejects(
    setupParakeet(setupOptions(root, lock, {
      operation: 'repair',
      operationId: 'op-failed-probe',
      probeDevice: async () => ({ deviceAvailable: false, device: 'cpu' }),
    })),
    (error) => error.code === 'PARAKEET_GPU_UNAVAILABLE',
  );

  assert.deepEqual(fs.readFileSync(deviceRecordPath), previousDeviceRecord);
  assert.equal(getStatus({
    userDataDir: root,
    lock,
    adapterId: 'parakeet-onnx-linux-cuda-v1',
    device: 'cuda',
  }).status, 'ready');
  assert.equal(fs.existsSync(stagingDir(root, 'op-failed-probe')), false);
});

test('setup rechecks quit authority after probing and before promoting a generation', async () => {
  const root = userData();
  const lock = fixtureLock();
  await setupParakeet(setupOptions(root, lock));
  const runtime = path.join(root, 'ai-addons', 'runtimes', 'parakeet', 'parakeet-onnx-linux-cuda-v1', lock.lockDigest);
  const deviceRecordPath = path.join(runtime, 'device.json');
  const previousDeviceRecord = fs.readFileSync(deviceRecordPath);
  let quitting = false;

  await assert.rejects(
    setupParakeet(setupOptions(root, lock, {
      operation: 'repair',
      operationId: 'op-quit-before-promotion',
      isQuitCommitted: () => quitting,
      probeDevice: async () => {
        quitting = true;
        return { deviceAvailable: true, device: 'cuda' };
      },
    })),
    (error) => error.code === 'QUIT_IN_PROGRESS',
  );

  assert.deepEqual(fs.readFileSync(deviceRecordPath), previousDeviceRecord);
  assert.equal(getStatus({
    userDataDir: root,
    lock,
    adapterId: 'parakeet-onnx-linux-cuda-v1',
    device: 'cuda',
  }).status, 'ready');
  assert.equal(fs.existsSync(stagingDir(root, 'op-quit-before-promotion')), false);
});

test('setup keeps staging and operation pending until a canceled bootstrap child closes', async () => {
  const root = userData();
  const lock = fixtureLock();
  const controller = new AbortController();
  let child;
  let settleChildReady;
  const childReady = new Promise((resolve) => { settleChildReady = resolve; });
  let setupSettled = false;
  const setup = setupParakeet(setupOptions(root, lock, {
    operationId: 'op-cancel-child-settle',
    cancelSignal: controller.signal,
    materializeRuntime: async ({ cancelSignal }) => {
      child = new EventEmitter();
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.signals = [];
      child.kill = (signal) => {
        child.signals.push(signal);
        return true;
      };
      settleChildReady();
      await launchParakeetBootstrap({
        spawnParakeetPython: () => child,
        args: ['--extract-wheel'],
        runtimeDir: '/tmp/parakeet-stage',
        cwd: '/tmp/backend',
        cancelSignal,
        cancelGraceMs: 10,
      });
    },
  }));
  const observedSetup = setup.then(
    () => { setupSettled = true; return null; },
    (error) => { setupSettled = true; return error; },
  );
  await childReady;
  controller.abort();
  await new Promise((resolve) => setTimeout(resolve, 25));

  const remainedPendingUntilClose = !setupSettled;
  const stageRemainedOwned = fs.existsSync(stagingDir(root, 'op-cancel-child-settle'));
  const terminationSignals = [...child.signals];
  child.emit('close', null, 'SIGKILL');
  const error = await observedSetup;

  assert.equal(remainedPendingUntilClose, true);
  assert.equal(stageRemainedOwned, true);
  assert.deepEqual(terminationSignals, ['SIGTERM', 'SIGKILL']);
  assert.equal(error.code, 'AI_ADDON_SETUP_CANCELLED');
  assert.equal(fs.existsSync(stagingDir(root, 'op-cancel-child-settle')), false);
});

test('validate uses the lock hash and a device mismatch does not delete artifacts', async () => {
  const root = userData();
  const lock = fixtureLock();
  await setupParakeet(setupOptions(root, lock));
  const modelFile = path.join(
    root,
    'ai-addons',
    'models',
    'transcription',
    'parakeet',
    lock.model.revision,
    'config.json',
  );
  fs.writeFileSync(modelFile, Buffer.from('no'));
  fs.writeFileSync(path.join(path.dirname(modelFile), 'install.json'), JSON.stringify({
    schemaVersion: 1,
    sha256: 'not-the-authority',
    files: [{ path: 'config.json', sizeBytes: 99, mtimeMs: 1 }],
  }));
  await assert.rejects(
    validateParakeet({
      userDataDir: root,
      lock,
      adapterId: 'parakeet-onnx-linux-cuda-v1',
      device: 'cuda',
    }),
    (error) => error.reason === 'checksum' || error.code === 'PARAKEET_ARTIFACT_INVALID',
  );
  fs.writeFileSync(modelFile, lock.bytes.modelBytes);
  const runtimeRoot = path.join(root, 'ai-addons', 'runtimes', 'parakeet', 'parakeet-onnx-linux-cuda-v1', lock.lockDigest);
  const runtimeFile = path.join(runtimeRoot, 'pkg', 'model.bin');
  const stat = fs.statSync(runtimeFile);
  fs.writeFileSync(path.join(runtimeRoot, 'install.json'), JSON.stringify({
    schemaVersion: 1,
    sha256: 'ignored',
    files: [{ path: 'pkg/model.bin', sizeBytes: stat.size, mtimeMs: Math.round(stat.mtimeMs) }],
  }));
  const modelStat = fs.statSync(modelFile);
  fs.writeFileSync(path.join(path.dirname(modelFile), 'install.json'), JSON.stringify({
    schemaVersion: 1,
    sha256: 'ignored',
    files: [{ path: 'config.json', sizeBytes: modelStat.size, mtimeMs: Math.round(modelStat.mtimeMs) }],
  }));
  await assert.rejects(
    validateParakeet({
      userDataDir: root,
      lock,
      adapterId: 'parakeet-onnx-linux-cuda-v1',
      device: 'cuda',
      probeDevice: async () => ({ deviceAvailable: true, device: 'cpu' }),
    }),
    (error) => error.code === 'PARAKEET_GPU_UNAVAILABLE',
  );
  assert.equal(fs.existsSync(modelFile), true);
  assert.equal(fs.existsSync(runtimeFile), true);
  assert.equal(getStatus({
    userDataDir: root,
    lock,
    adapterId: 'parakeet-onnx-linux-cuda-v1',
  }).status, 'device-unavailable');
});

test('validation cancellation stops before probing and preserves installed artifacts', async () => {
  const root = userData();
  const lock = fixtureLock();
  await setupParakeet(setupOptions(root, lock));
  const controller = new AbortController();
  controller.abort();
  let probed = false;

  await assert.rejects(
    validateParakeet({
      userDataDir: root,
      lock,
      adapterId: 'parakeet-onnx-linux-cuda-v1',
      device: 'cuda',
      cancelSignal: controller.signal,
      probeDevice: async () => {
        probed = true;
        return { deviceAvailable: true, device: 'cuda' };
      },
    }),
    (error) => error.code === 'AI_ADDON_SETUP_CANCELLED',
  );

  assert.equal(probed, false);
  assert.equal(getStatus({
    userDataDir: root,
    lock,
    adapterId: 'parakeet-onnx-linux-cuda-v1',
    device: 'cuda',
  }).status, 'ready');
});

test('a cancelled validation is reported as a cancel, not as an unknown engine', async () => {
  const controller = new AbortController();
  const validate = (cancelSignal) => validateParakeet({
    userDataDir: userData(), adapterId: 'no-such-adapter', cancelSignal, probeDevice: async () => null,
  });
  await assert.rejects(validate(controller.signal), (error) => error.code === 'PARAKEET_SELECTION_UNAVAILABLE');
  controller.abort();
  await assert.rejects(validate(controller.signal), (error) => error.code === 'AI_ADDON_SETUP_CANCELLED');
});

test('a device check that a cancel stops is reported as a cancel, not as a missing GPU', async () => {
  const root = userData();
  const lock = fixtureLock();
  const stoppedBy = (controller) => async () => { controller.abort(); throw new Error('killed'); };
  const setup = new AbortController();
  await assert.rejects(
    setupParakeet(setupOptions(root, lock, { cancelSignal: setup.signal, probeDevice: stoppedBy(setup) })),
    (error) => error.code === 'AI_ADDON_SETUP_CANCELLED',
  );
  await setupParakeet(setupOptions(root, lock));
  const check = new AbortController();
  await assert.rejects(
    validateParakeet({
      userDataDir: root, lock, adapterId: 'parakeet-onnx-linux-cuda-v1', device: 'cuda', cancelSignal: check.signal, probeDevice: stoppedBy(check),
    }),
    (error) => error.code === 'AI_ADDON_SETUP_CANCELLED',
  );
});

test('removal waits for pending work and does not delete recordings', async () => {
  const root = userData();
  const lock = fixtureLock();
  await setupParakeet(setupOptions(root, lock));
  const recording = path.join(root, 'recordings', 'meeting.opus');
  fs.mkdirSync(path.dirname(recording), { recursive: true });
  fs.writeFileSync(recording, 'audio');
  await assert.rejects(
    removeParakeet({
      userDataDir: root,
      lock,
      adapterId: 'parakeet-onnx-linux-cuda-v1',
      hasPendingWork: () => true,
    }),
    (error) => error.code === 'PARAKEET_SETUP_BUSY',
  );
  assert.equal(fs.existsSync(recording), true);
  let held = false;
  const release = () => { held = false; };
  held = true;
  await assert.rejects(
    removeParakeet({
      userDataDir: root,
      lock,
      adapterId: 'parakeet-onnx-linux-cuda-v1',
      reserveMutation: () => {
        if (held) {
          throw Object.assign(new Error('busy'), { code: 'PARAKEET_SETUP_BUSY' });
        }
        held = true;
        return release;
      },
    }),
    (error) => error.code === 'PARAKEET_SETUP_BUSY',
  );
  held = false;
  const removed = await removeParakeet({
    userDataDir: root,
    lock,
    adapterId: 'parakeet-onnx-linux-cuda-v1',
  });
  assert.equal(removed.status, 'not-installed');
  assert.equal(fs.readFileSync(recording, 'utf8'), 'audio');
});

test('a superseded lock digest requires repair, and repair or removal prunes old generations', async () => {
  const root = userData();
  const adapterId = 'parakeet-onnx-linux-cuda-v1';
  const oldLock = fixtureLock();
  await setupParakeet(setupOptions(root, oldLock));
  assert.equal(getStatus({ userDataDir: root, lock: oldLock, adapterId, device: 'cuda' }).status, 'ready');

  const newLock = { ...fixtureLock(), lockDigest: 'cd'.repeat(32) };
  const adapterRoot = path.join(root, 'ai-addons', 'runtimes', 'parakeet', adapterId);
  const unrelated = path.join(adapterRoot, 'notes');
  fs.writeFileSync(unrelated, 'keep');
  assert.equal(getStatus({ userDataDir: root, lock: newLock, adapterId, device: 'cuda' }).status, 'repair-required');

  const repaired = await setupParakeet(setupOptions(root, newLock, { operation: 'repair', operationId: 'op-2' }));
  assert.equal(repaired.status, 'ready');
  assert.equal(repaired.runtimeLockId, newLock.lockDigest);
  assert.equal(fs.existsSync(path.join(adapterRoot, oldLock.lockDigest)), false);
  assert.equal(fs.existsSync(path.join(adapterRoot, newLock.lockDigest)), true);
  assert.equal(fs.readFileSync(unrelated, 'utf8'), 'keep');

  fs.mkdirSync(path.join(adapterRoot, oldLock.lockDigest), { recursive: true });
  const removed = await removeParakeet({ userDataDir: root, lock: newLock, adapterId });
  assert.equal(removed.status, 'not-installed');
  assert.deepEqual(fs.readdirSync(adapterRoot), ['notes']);
});

function linkDirectory(target, linkPath) {
  fs.mkdirSync(path.dirname(linkPath), { recursive: true });
  fs.symlinkSync(target, linkPath, process.platform === 'win32' ? 'junction' : 'dir');
}

test('pruning does not delete through an adapter or ancestor junction', async () => {
  const root = userData();
  const external = makeTempDir('avanevis-parakeet-outside-');
  const adapterId = 'parakeet-onnx-linux-cuda-v1';
  const lock = fixtureLock();
  const foreignDigest = 'cd'.repeat(32);
  const foreignGeneration = path.join(external, 'adapter', foreignDigest);
  fs.mkdirSync(foreignGeneration, { recursive: true });
  const sentinel = path.join(foreignGeneration, 'sentinel.txt');
  fs.writeFileSync(sentinel, 'keep');
  const adapterLink = path.join(root, 'ai-addons', 'runtimes', 'parakeet', adapterId);
  linkDirectory(path.join(external, 'adapter'), adapterLink);

  await removeParakeet({ userDataDir: root, lock, adapterId });
  assert.equal(fs.readFileSync(sentinel, 'utf8'), 'keep');
  assert.equal(fs.existsSync(adapterLink), false);

  const ancestorGeneration = path.join(external, 'tree', 'parakeet', adapterId, foreignDigest);
  fs.mkdirSync(ancestorGeneration, { recursive: true });
  const ancestorSentinel = path.join(ancestorGeneration, 'sentinel.txt');
  fs.writeFileSync(ancestorSentinel, 'keep');
  const parakeetLink = path.join(root, 'ai-addons', 'runtimes', 'parakeet');
  fs.rmSync(parakeetLink, { recursive: true, force: true });
  linkDirectory(path.join(external, 'tree', 'parakeet'), parakeetLink);

  await removeParakeet({ userDataDir: root, lock, adapterId });
  assert.equal(fs.readFileSync(ancestorSentinel, 'utf8'), 'keep');
  assert.equal(fs.lstatSync(parakeetLink).isSymbolicLink(), true);
});

test('pruning unlinks a generation junction without deleting its target', async () => {
  const root = userData();
  const external = makeTempDir('avanevis-parakeet-generation-');
  const adapterId = 'parakeet-onnx-linux-cuda-v1';
  const lock = fixtureLock();
  const adapterRoot = path.join(root, 'ai-addons', 'runtimes', 'parakeet', adapterId);
  const foreignDigest = 'cd'.repeat(32);
  const generationTarget = path.join(external, 'generation-target');
  fs.mkdirSync(generationTarget, { recursive: true });
  fs.writeFileSync(path.join(generationTarget, 'sentinel.txt'), 'keep');
  fs.mkdirSync(adapterRoot, { recursive: true });
  linkDirectory(generationTarget, path.join(adapterRoot, foreignDigest));
  const obsolete = path.join(adapterRoot, 'ef'.repeat(32));
  fs.mkdirSync(obsolete);
  fs.writeFileSync(path.join(obsolete, 'old.txt'), 'old');
  fs.writeFileSync(path.join(adapterRoot, 'notes'), 'keep');

  await removeParakeet({ userDataDir: root, lock, adapterId });
  assert.equal(fs.readFileSync(path.join(generationTarget, 'sentinel.txt'), 'utf8'), 'keep');
  assert.equal(fs.existsSync(path.join(adapterRoot, foreignDigest)), false);
  assert.equal(fs.existsSync(obsolete), false);
  assert.equal(fs.readFileSync(path.join(adapterRoot, 'notes'), 'utf8'), 'keep');
});

test('status uses the lock inventory and requires device evidence', async () => {
  const root = userData();
  const lock = fixtureLock();
  const emptyModel = path.join(root, 'ai-addons', 'models', 'transcription', 'parakeet', lock.model.revision);
  const emptyRuntime = path.join(root, 'ai-addons', 'runtimes', 'parakeet', 'parakeet-onnx-linux-cuda-v1', lock.lockDigest);
  fs.mkdirSync(emptyModel, { recursive: true });
  fs.mkdirSync(emptyRuntime, { recursive: true });
  fs.writeFileSync(path.join(emptyModel, 'install.json'), JSON.stringify({ schemaVersion: 1, files: [] }));
  fs.writeFileSync(path.join(emptyRuntime, 'install.json'), JSON.stringify({ schemaVersion: 1, files: [] }));
  assert.equal(getStatus({
    userDataDir: root,
    lock,
    adapterId: 'parakeet-onnx-linux-cuda-v1',
    device: 'cuda',
  }).status, 'repair-required');

  await setupParakeet(setupOptions(root, lock));
  const status = getStatus({
    userDataDir: root,
    lock,
    adapterId: 'parakeet-onnx-linux-cuda-v1',
    device: 'cuda',
  });
  assert.equal(status.status, 'ready');
  const runtimeRoot = path.join(root, 'ai-addons', 'runtimes', 'parakeet', 'parakeet-onnx-linux-cuda-v1', lock.lockDigest);
  fs.rmSync(path.join(runtimeRoot, 'device.json'));
  fs.writeFileSync(path.join(runtimeRoot, 'install.json'), JSON.stringify({
    schemaVersion: 1,
    files: [{ path: 'pkg/model.bin', sizeBytes: lock.bytes.runtimeBytes.length, mtimeMs: 1 }],
  }));
  assert.equal(getStatus({
    userDataDir: root,
    lock,
    adapterId: 'parakeet-onnx-linux-cuda-v1',
    device: 'cuda',
  }).status, 'device-unavailable');
});

test('pinned VAD is promoted and hashed with the generation', async () => {
  const root = userData();
  const lock = fixtureLock();
  const vadBytes = Buffer.from('vad-bytes');
  lock.vad = {
    repository: 'istupakov/silero-vad-onnx',
    revision: 'b3e3ee3cce4c11ceb63b1a0b229d916069c1ddf6',
    files: [{ path: 'silero_vad.onnx', sizeBytes: vadBytes.length, sha256: sha256(vadBytes) }],
  };
  lock.bytes.vadBytes = vadBytes;
  await setupParakeet(setupOptions(root, lock));
  const vadFile = path.join(
    root,
    'ai-addons',
    'models',
    'transcription',
    'parakeet',
    'vad',
    lock.vad.revision,
    'silero_vad.onnx',
  );
  assert.equal(fs.readFileSync(vadFile).equals(vadBytes), true);
  fs.writeFileSync(vadFile, Buffer.from('bad-vad'));
  await assert.rejects(
    validateParakeet({
      userDataDir: root,
      lock,
      adapterId: 'parakeet-onnx-linux-cuda-v1',
      device: 'cuda',
      probeDevice: async () => ({ deviceAvailable: true, device: 'cuda' }),
    }),
    (error) => error.reason === 'checksum',
  );
});

test('repair reuses installed model files that match the pinned hash and downloads damaged ones', async () => {
  const root = userData();
  const lock = fixtureLock();
  await setupParakeet(setupOptions(root, lock));
  const modelFile = path.join(modelDir(root, lock.model.revision), 'config.json');
  const repair = async (operationId, extra = {}) => {
    const downloaded = [];
    const totals = [];
    await setupParakeet(setupOptions(root, lock, {
      operation: 'repair',
      operationId,
      ...extra,
      downloader: downloaderFor(lock, ({ name }) => downloaded.push(name)),
      emitProgress: ({ phase, totalBytes }) => { if (phase === 'downloading') totals.push(totalBytes); },
    }));
    assert.deepEqual(fs.readFileSync(modelFile), lock.bytes.modelBytes);
    return { downloaded, total: totals.at(-1) };
  };
  assert.deepEqual(await repair('op-reuse'), { downloaded: ['demo.whl'], total: lock.bytes.wheelBytes.length });

  // Same size, different bytes: only the full hash can tell; without consent it stops before downloading.
  fs.writeFileSync(modelFile, 'no');
  await assert.rejects(
    repair('op-damaged'),
    (error) => error.code === 'PARAKEET_DOWNLOAD_CONSENT_REQUIRED',
  );
  assert.deepEqual(
    (await repair('op-damaged-confirmed', { acceptedDownload: { model: 1000, vad: 1000 } })).downloaded,
    ['config.json', 'demo.whl'],
  );
});

test('promotion retries a rename that another program briefly blocks', async () => {
  const root = userData();
  const lock = fixtureLock();
  let blocked = 2;
  const busyFs = new Proxy(fs, {
    get(target, prop, receiver) {
      if (prop === 'renameSync') {
        return (from, to) => {
          if (String(to).includes(`${path.sep}runtimes${path.sep}`) && blocked > 0) {
            blocked -= 1;
            throw Object.assign(new Error('EPERM: operation not permitted, rename'), { code: 'EPERM' });
          }
          return fs.renameSync(from, to);
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  const status = await setupParakeet(setupOptions(root, lock, { fsModule: busyFs }));
  assert.equal(blocked, 0);
  assert.equal(status.status, 'ready');
});

test('validation without a device probe does not report ready', async () => {
  const root = userData();
  const lock = fixtureLock();
  await setupParakeet(setupOptions(root, lock));
  await assert.rejects(
    validateParakeet({
      userDataDir: root,
      lock,
      adapterId: 'parakeet-onnx-linux-cuda-v1',
      device: 'cuda',
    }),
    (error) => error.code === 'PARAKEET_GPU_UNAVAILABLE',
  );
});

for (const component of ['runtime', 'model', 'vad']) {
  test(`compute admission rehashes same-size changed ${component} content`, async () => {
    const { getComputeStatus, modelDir, runtimeDir, vadDir } = require('../../src/main/parakeet-setup');
    const root = userData();
    const lock = fixtureLock();
    lock.bytes.vadBytes = Buffer.from('vad!');
    lock.vad = { repository: lock.model.repository, revision: 'vad-revision', files: [
      { path: 'silero_vad.onnx', sizeBytes: 4, sha256: sha256(lock.bytes.vadBytes) },
    ] };
    const options = setupOptions(root, lock);
    try {
      await setupParakeet(options);
      assert.equal((await getComputeStatus(options)).status, 'ready');
      const target = component === 'runtime'
        ? path.join(runtimeDir(root, options.adapterId, lock.lockDigest), 'pkg/model.bin')
        : component === 'model' ? path.join(modelDir(root, lock.model.revision), 'config.json')
          : path.join(vadDir(root, lock.vad.revision), 'silero_vad.onnx');
      const original = fs.readFileSync(target);
      fs.writeFileSync(target, Buffer.alloc(original.length, 120));
      const future = new Date(Date.now() + 2000);
      fs.utimesSync(target, future, future);
      const rejected = await getComputeStatus(options);
      assert.equal(rejected.status, 'repair-required');
      assert.equal(rejected.code, component === 'runtime' ? 'PARAKEET_RUNTIME_INVALID' : 'PARAKEET_ARTIFACT_INVALID');
      fs.writeFileSync(target, original);
      assert.equal((await getComputeStatus(options)).status, 'ready');
      // A job believes what this process has hashed. The copy for a faster start is made only from files read anew.
      const read = [];
      const watched = { ...options, fsModule: Object.assign(Object.create(fs), {
        createReadStream: (file, ...more) => { read.push(path.basename(file)); return fs.createReadStream(file, ...more); },
      }) };
      assert.equal((await getComputeStatus(watched)).status, 'ready');
      assert.equal(read.includes(path.basename(target)), false);
      assert.equal((await getComputeStatus({ ...watched, isReadAnew: true })).status, 'ready');
      assert.equal(read.includes(path.basename(target)), true);
      fs.writeFileSync(path.join(runtimeDir(root, options.adapterId, lock.lockDigest), 'extra.py'), 'exit');
      assert.equal((await getComputeStatus(options)).status, 'repair-required');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
}

test('compute caches only successful catalog hashes while explicit validation always full-hashes', async () => {
  const { getComputeStatus, modelDir } = require('../../src/main/parakeet-setup');
  const root = userData();
  const lock = fixtureLock();
  let hashes = 0;
  const fsModule = { ...fs, createReadStream(...args) { hashes += 1; return fs.createReadStream(...args); } };
  const options = setupOptions(root, lock, { fsModule });
  try {
    await setupParakeet(options);
    hashes = 0;
    assert.equal((await getComputeStatus(options)).status, 'ready');
    assert.equal(hashes, 2);
    assert.equal((await getComputeStatus(options)).status, 'ready');
    assert.equal(hashes, 2);
    fs.writeFileSync(path.join(modelDir(root, lock.model.revision), 'config.json'), 'no');
    assert.equal((await getComputeStatus(options)).status, 'repair-required');
    assert.equal(hashes, 3);
    assert.equal((await getComputeStatus(options)).status, 'repair-required');
    assert.equal(hashes, 4, 'failed hash evidence must never be reused');
    fs.writeFileSync(path.join(modelDir(root, lock.model.revision), 'config.json'), lock.bytes.modelBytes);
    assert.equal((await getComputeStatus(options)).status, 'ready');
    hashes = 0;
    assert.equal((await validateParakeet(options)).status, 'ready');
    assert.equal(hashes, 2);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('setupParakeet stops emitting download progress on cancel', async () => {
  const root = userData();
  const lock = fixtureLock();
  try {
    const canceledEvents = [];
    const cancelController = new AbortController();
    await assert.rejects(
      setupParakeet(setupOptions(root, lock, {
        operationId: 'op-cancel-progress',
        cancelSignal: cancelController.signal,
        emitProgress: (event) => canceledEvents.push(event),
        downloader: async ({ destinationPath, expectedSizeBytes, onProgress }) => {
          cancelController.abort();
          onProgress({ downloaded: 1, total: expectedSizeBytes });
          return {};
        },
      })),
      (error) => error.code === 'AI_ADDON_SETUP_CANCELLED',
    );
    assert.equal(canceledEvents.filter((e) => e.downloadedBytes > 0).length, 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('model downloads try the AvaNevis copy first and the pinned upstream commit second', () => {
  const { ADAPTERS, loadLock } = require('../../src/main/transcription-engine-catalog');
  const { getModelMirror } = require('../../src/ai-addon/model-mirrors');
  for (const adapterId of Object.values(ADAPTERS)) {
    const lock = loadLock(adapterId);
    for (const entry of downloadPlan(lock, { allowsRuntimeCodeDownload: false })) {
      const { repository, revision } = lock[entry.kind];
      const mirror = getModelMirror(repository, revision);
      assert.match(mirror.repository, /^avanevis\//);
      assert.match(mirror.revision, /^[0-9a-f]{40}$/);
      assert.equal(entry.urls.length, 2);
      assert.ok(entry.urls[0].startsWith(`https://huggingface.co/${mirror.repository}/resolve/${mirror.revision}/`));
      assert.ok(entry.urls[1].startsWith(`https://huggingface.co/${repository}/resolve/${revision}/`));
    }
  }
});

test('one set-up asks our copy once when it cannot be reached, and the next set-up asks it again', async () => {
  const { MODEL_MIRRORS } = require('../../src/ai-addon/model-mirrors');
  const { SOURCE_UNREACHABLE } = require('../../src/ai-addon/download-request-failure');
  const root = userData();
  const lock = fixtureLock();
  const [file] = lock.model.files;
  const [model, vad] = MODEL_MIRRORS.map((mirror) => ({
    repository: mirror.upstreamRepository, revision: mirror.upstreamRevision,
  }));
  Object.assign(lock.model, { ...model, files: [file, { ...file, path: 'vocab.txt' }] });
  lock.vad = { ...vad, files: [{ ...file, path: 'silero_vad.onnx' }] };
  const asked = [];
  const downloader = async (options) => {
    const isOurs = options.url.startsWith('https://huggingface.co/avanevis/');
    asked.push(`${isOurs ? 'ours' : 'other'} ${path.basename(new URL(options.url).pathname)}`);
    if (isOurs) throw Object.assign(new Error('could not connect'), { failureCode: SOURCE_UNREACHABLE });
    return downloaderFor(lock)(options);
  };
  try {
    for (const operationId of ['first', 'second']) {
      asked.length = 0;
      // The probe refuses, so nothing is installed and the next set-up downloads everything again.
      await assert.rejects(setupParakeet(setupOptions(root, lock, {
        operationId, downloader, probeDevice: async () => ({ deviceAvailable: false, device: 'cuda' }),
      })));
      assert.deepEqual(asked, ['ours config.json', 'other config.json', 'other vocab.txt', 'other silero_vad.onnx', 'other demo.whl']);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('updating from the v0.5.0 CPU model asks for Repair and removes only that precision afterwards', async () => {
  const catalog = require('../../src/main/transcription-engine-catalog');
  const root = userData();
  const previousCpu = modelDir(root, catalog.PREVIOUS_ONNX_MODEL_REVISION, catalog.EXECUTION_PRECISION_INT8);
  const previousGpu = modelDir(root, catalog.PREVIOUS_ONNX_MODEL_REVISION, catalog.EXECUTION_PRECISION);
  const resourcesRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-cpu-resources-'));
  const bundledCapi = path.join(resourcesRoot, 'runtimes', 'parakeet', 'onnxruntime', 'capi');
  fs.mkdirSync(bundledCapi, { recursive: true });
  fs.writeFileSync(path.join(bundledCapi, 'ort.cpython-314-x86_64-linux-gnu.so'), 'bundled-ort');
  const target = {
    userDataDir: root,
    platform: 'linux',
    arch: 'x64',
    adapterId: catalog.ADAPTERS.LINUX_CPU,
    device: 'cpu',
    distributionMode: { distributionMode: 'store', isStoreBuild: true, allowsRuntimeCodeDownload: false },
    resourcesPath: resourcesRoot,
  };
  const lock = fixtureLock();
  lock.device = 'cpu';
  lock.executionPrecision = catalog.EXECUTION_PRECISION_INT8;
  lock.model.revision = catalog.ONNX_MODEL_REVISION;
  try {
    assert.equal(getStatus({ ...target, lock }).status, 'not-installed');
    for (const dir of [previousCpu, previousGpu]) {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'config.json'), '{}');
    }
    invalidateStatusCache();
    const outdated = getStatus({ ...target, lock });
    assert.equal(outdated.status, 'repair-required');
    assert.equal(outdated.modelOutdated, true);
    assert.match(outdated.message, /Use Repair/);

    const repaired = await setupParakeet({
      ...target,
      lock,
      operation: 'repair',
      operationId: 'replace-previous-model',
      acceptedDownload: { model: 1000, vad: 1000 },
      downloader: downloaderFor(lock),
      materializeRuntime: materializeFor(lock),
      probeDevice: async () => ({ device: 'cpu', deviceAvailable: true }),
    });
    assert.equal(repaired.status, 'ready');
    assert.equal(fs.existsSync(previousCpu), false);
    assert.equal(fs.existsSync(previousGpu), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(resourcesRoot, { recursive: true, force: true });
  }
});

test('downloadPlan and helpers enforce store-mode wheel exclusion and runtime path resolution', () => {
  const lock = fixtureLock();
  const vadBytes = Buffer.from('vad-store-bytes');
  lock.vad = {
    repository: 'istupakov/silero-vad-onnx',
    revision: 'b3e3ee3cce4c11ceb63b1a0b229d916069c1ddf6',
    files: [{ path: 'silero_vad.onnx', sizeBytes: vadBytes.length, sha256: sha256(vadBytes) }],
  };

  const directPlan = downloadPlan(lock);
  assert.equal(directPlan.some((entry) => entry.kind === 'wheel'), true);
  assert.equal(directPlan.filter((entry) => entry.kind === 'model' || entry.kind === 'vad').length, 2);

  const storePlan = downloadPlan(lock, { allowsRuntimeCodeDownload: false });
  assert.equal(storePlan.some((entry) => entry.kind === 'wheel'), false);
  assert.deepEqual(storePlan.map((entry) => entry.kind), ['model', 'vad']);
  assert.equal(
    downloadTotalBytes(lock, { allowsRuntimeCodeDownload: false }),
    lock.bytes.modelBytes.length + vadBytes.length,
  );

  const storeCaps = { distributionMode: 'store', isStoreBuild: true, allowsRuntimeCodeDownload: false };
  assert.doesNotThrow(() => assertParakeetWheelDownloadAllowed(null));
  assert.throws(
    () => assertParakeetWheelDownloadAllowed(storeCaps),
    (error) => error.code === 'STORE_RUNTIME_DOWNLOAD_DISABLED',
  );

  assert.equal(
    resolveEffectiveRuntimeDir({
      userDataDir: '/tmp/user-data',
      adapterId: 'parakeet-onnx-win32-cuda-v1',
      lockDigest: lock.lockDigest,
      distributionMode: storeCaps,
      resourcesPath: '/opt/app/resources',
    }),
    path.join('/opt/app/resources', 'runtimes', 'parakeet'),
  );
  assert.equal(
    resolveEffectiveRuntimeDir({
      userDataDir: '/tmp/user-data',
      adapterId: 'parakeet-onnx-win32-cuda-v1',
      lockDigest: lock.lockDigest,
      distributionMode: null,
      resourcesPath: '/opt/app/resources',
    }),
    runtimeDir('/tmp/user-data', 'parakeet-onnx-win32-cuda-v1', lock.lockDigest),
  );
});

test('store mode fails closed when bundled Parakeet runtime is missing and never calls downloader', async () => {
  const root = userData();
  const resourcesRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-store-resources-missing-'));
  const lock = fixtureLock();
  const storeCaps = { distributionMode: 'store', isStoreBuild: true, allowsRuntimeCodeDownload: false };
  let downloadCalls = 0;

  try {
    const status = getStatus({
      userDataDir: root,
      lock,
      adapterId: 'parakeet-onnx-win32-cuda-v1',
      device: 'cuda',
      distributionMode: storeCaps,
      resourcesPath: resourcesRoot,
    });
    assert.equal(status.status, 'repair-required');
    assert.equal(status.code, 'STORE_BUNDLED_RUNTIME_MISSING');
    assert.equal(status.bundledRuntime, true);
    assert.equal(status.installed, false);

    await assert.rejects(
      setupParakeet(setupOptions(root, lock, {
        adapterId: 'parakeet-onnx-win32-cuda-v1',
        distributionMode: storeCaps,
        resourcesPath: resourcesRoot,
        downloader: async () => {
          downloadCalls += 1;
          return {};
        },
      })),
      (error) => error.code === 'STORE_BUNDLED_RUNTIME_MISSING',
    );
    assert.equal(downloadCalls, 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(resourcesRoot, { recursive: true, force: true });
  }
});

test('store mode Parakeet setup, compute admission, validation, and removal use bundled runtime without writing to resourcesPath', async () => {
  const root = userData();
  const resourcesRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-store-resources-'));
  const bundledDir = path.join(resourcesRoot, 'runtimes', 'parakeet');
  fs.mkdirSync(path.join(bundledDir, 'onnxruntime', 'capi'), { recursive: true });
  const bundledFile = path.join(bundledDir, 'onnxruntime', 'capi', 'ort.cpython-314-x86_64-linux-gnu.so');
  fs.writeFileSync(bundledFile, 'bundled-ort');
  const bundledRealDir = fs.realpathSync(bundledDir);

  const lock = fixtureLock();
  const vadBytes = Buffer.from('vad-store-bytes');
  lock.vad = {
    repository: 'istupakov/silero-vad-onnx',
    revision: 'b3e3ee3cce4c11ceb63b1a0b229d916069c1ddf6',
    files: [{ path: 'silero_vad.onnx', sizeBytes: vadBytes.length, sha256: sha256(vadBytes) }],
  };
  lock.bytes.vadBytes = vadBytes;

  const storeCaps = { distributionMode: 'store', isStoreBuild: true, allowsRuntimeCodeDownload: false };
  const adapterId = 'parakeet-onnx-win32-cuda-v1';
  const downloadedUrls = [];
  let materializeCalls = 0;
  const probedRuntimeDirs = [];

  const guardNoResourceWritesFs = new Proxy(fs, {
    get(target, prop, receiver) {
      if (['writeFileSync', 'mkdirSync', 'renameSync', 'rmSync', 'rmdirSync', 'unlinkSync'].includes(prop)) {
        return (...args) => {
          for (const arg of args) {
            if (typeof arg === 'string' && path.resolve(arg).startsWith(path.resolve(resourcesRoot))) {
              throw new Error(`Unexpected write inside resourcesPath during ${prop}: ${arg}`);
            }
          }
          return target[prop](...args);
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });

  try {
    const initialStatus = getStatus({
      userDataDir: root,
      lock,
      adapterId,
      device: 'cuda',
      fsModule: guardNoResourceWritesFs,
      distributionMode: storeCaps,
      resourcesPath: resourcesRoot,
    });
    assert.equal(initialStatus.status, 'not-installed');
    assert.equal(initialStatus.bundledRuntime, true);
    assert.equal(initialStatus.runtimeDir, bundledRealDir);
    assert.equal(initialStatus.downloadBytes, lock.bytes.modelBytes.length + vadBytes.length);

    const setupResult = await setupParakeet(setupOptions(root, lock, {
      adapterId,
      fsModule: guardNoResourceWritesFs,
      distributionMode: storeCaps,
      resourcesPath: resourcesRoot,
      downloader: async (req) => {
        downloadedUrls.push(req.url);
        return downloaderFor(lock)(req);
      },
      materializeRuntime: async () => {
        materializeCalls += 1;
      },
      probeDevice: async ({ runtimeDir: probedDir }) => {
        probedRuntimeDirs.push(probedDir);
        return { deviceAvailable: true, device: 'cuda' };
      },
    }));

    assert.equal(setupResult.status, 'ready');
    assert.equal(setupResult.bundledRuntime, true);
    assert.equal(setupResult.runtimeDir, bundledRealDir);
    assert.equal(materializeCalls, 0);
    assert.equal(downloadedUrls.some((url) => url.endsWith('.whl')), false);
    assert.equal(downloadedUrls.length, 2);
    assert.deepEqual(probedRuntimeDirs, [bundledRealDir]);

    // Never creates userData/ai-addons/runtimes/parakeet or writes inside bundledDir
    assert.equal(fs.existsSync(path.join(root, 'ai-addons', 'runtimes', 'parakeet')), false);
    assert.equal(fs.existsSync(path.join(bundledDir, 'device.json')), false);
    assert.equal(fs.existsSync(path.join(bundledDir, 'install.json')), false);

    // Writes device.json inside userData
    const deviceFile = storeDeviceRecordPath(root, adapterId);
    assert.equal(fs.existsSync(deviceFile), true);
    assert.deepEqual(JSON.parse(fs.readFileSync(deviceFile, 'utf8')), {
      device: 'cuda',
      deviceAvailable: true,
    });

    // Compute admission passes without wheel tree verification
    const computeStatus = await getComputeStatus({
      userDataDir: root,
      lock,
      adapterId,
      device: 'cuda',
      fsModule: guardNoResourceWritesFs,
      distributionMode: storeCaps,
      resourcesPath: resourcesRoot,
    });
    assert.equal(computeStatus.status, 'ready');

    // Tampering model content fails compute admission
    const modelFile = path.join(modelDir(root, lock.model.revision), 'config.json');
    const originalModel = fs.readFileSync(modelFile);
    fs.writeFileSync(modelFile, Buffer.alloc(originalModel.length, 99));
    const future = new Date(Date.now() + 2000);
    fs.utimesSync(modelFile, future, future);
    const tamperedCompute = await getComputeStatus({
      userDataDir: root,
      lock,
      adapterId,
      device: 'cuda',
      fsModule: guardNoResourceWritesFs,
      distributionMode: storeCaps,
      resourcesPath: resourcesRoot,
    });
    assert.equal(tamperedCompute.status, 'repair-required');
    fs.writeFileSync(modelFile, originalModel);

    // Explicit validation passes and probes bundled runtime
    const validated = await validateParakeet({
      userDataDir: root,
      lock,
      adapterId,
      device: 'cuda',
      fsModule: guardNoResourceWritesFs,
      distributionMode: storeCaps,
      resourcesPath: resourcesRoot,
      probeDevice: async ({ runtimeDir: probedDir }) => {
        probedRuntimeDirs.push(probedDir);
        return { deviceAvailable: true, device: 'cuda' };
      },
    });
    assert.equal(validated.status, 'ready');
    assert.deepEqual(probedRuntimeDirs, [bundledRealDir, bundledRealDir]);

    // Validation reporting CPU flips status to device-unavailable without deleting model/VAD
    await assert.rejects(
      validateParakeet({
        userDataDir: root,
        lock,
        adapterId,
        device: 'cuda',
        fsModule: guardNoResourceWritesFs,
        distributionMode: storeCaps,
        resourcesPath: resourcesRoot,
        probeDevice: async () => ({ deviceAvailable: false, device: 'cpu' }),
      }),
      (error) => error.code === 'PARAKEET_GPU_UNAVAILABLE',
    );
    assert.equal(
      getStatus({
        userDataDir: root,
        lock,
        adapterId,
        device: 'cuda',
        fsModule: guardNoResourceWritesFs,
        distributionMode: storeCaps,
        resourcesPath: resourcesRoot,
      }).status,
      'device-unavailable',
    );

    // Removal cleans only userData weights + device record and leaves bundled runtime intact
    const removed = await removeParakeet({
      userDataDir: root,
      lock,
      adapterId,
      device: 'cuda',
      fsModule: guardNoResourceWritesFs,
      distributionMode: storeCaps,
    });
    assert.equal(removed.status, 'not-installed');
    assert.equal(removed.bundledRuntime, true);
    assert.equal(fs.existsSync(modelDir(root, lock.model.revision)), false);
    assert.equal(fs.existsSync(vadDir(root, lock.vad.revision)), false);
    assert.equal(fs.existsSync(deviceFile), false);
    assert.equal(fs.existsSync(bundledFile), true);
    assert.equal(fs.readFileSync(bundledFile, 'utf8'), 'bundled-ort');

    // Unsupported platform status in Store mode still carries bundledRuntime: true
    const unsupportedStore = getStatus({
      userDataDir: root,
      platform: 'freebsd',
      arch: 'x64',
      distributionMode: storeCaps,
      resourcesPath: resourcesRoot,
    });
    assert.equal(unsupportedStore.status, 'unsupported');
    assert.equal(unsupportedStore.bundledRuntime, true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(resourcesRoot, { recursive: true, force: true });
  }
});


test('modelDir separates float32 and int8 directories and CPU int8 adapter setup/status/legacy-v2 cleanup work end-to-end', async () => {
  const { ADAPTERS, EXECUTION_PRECISION, EXECUTION_PRECISION_INT8, LEGACY_PARAKEET_MODEL_REVISIONS } = require('../../src/main/transcription-engine-catalog');
  const root = userData();
  const v3Rev = '8f23f0c03c8761650bdb5b40aaf3e40d2c15f1ce';
  assert.notEqual(
    modelDir(root, v3Rev, EXECUTION_PRECISION),
    modelDir(root, v3Rev, EXECUTION_PRECISION_INT8),
  );
  assert.equal(modelDir(root, v3Rev, EXECUTION_PRECISION_INT8).endsWith(`${v3Rev}-int8`), true);

  const cpuLock = fixtureLock();
  cpuLock.device = 'cpu';
  cpuLock.executionPrecision = EXECUTION_PRECISION_INT8;
  cpuLock.model.revision = v3Rev;

  // Seed legacy v2 model directory
  const legacyDir = path.join(root, 'ai-addons', 'models', 'transcription', 'parakeet', LEGACY_PARAKEET_MODEL_REVISIONS[0]);
  fs.mkdirSync(legacyDir, { recursive: true });
  fs.writeFileSync(path.join(legacyDir, 'encoder-model.onnx'), Buffer.alloc(128, 7));

  try {
    const initialStatus = getStatus({
      userDataDir: root,
      platform: 'linux',
      arch: 'x64',
      gpuAvailable: false,
    });
    assert.equal(initialStatus.status, 'not-installed');
    assert.equal(initialStatus.adapterId, ADAPTERS.LINUX_CPU);
    assert.equal(initialStatus.device, 'cpu');
    assert.equal(initialStatus.executionPrecision, EXECUTION_PRECISION_INT8);
    assert.equal(initialStatus.legacyV2Installed, true);
    assert.equal(initialStatus.legacyV2Bytes, 128);
    assert.equal(Array.isArray(initialStatus.availableAdapters), true);
    assert.equal(initialStatus.availableAdapters.length, 2);
    const cpuChoice = initialStatus.availableAdapters.find((item) => item.device === 'cpu');
    const cudaChoice = initialStatus.availableAdapters.find((item) => item.device === 'cuda');
    assert.equal(cpuChoice.requiredFreeBytes, initialStatus.requiredFreeBytes);
    assert.ok(cudaChoice.requiredFreeBytes > cudaChoice.downloadBytes);

    const setupResult = await setupParakeet({
      userDataDir: root,
      operationId: 'cpu-int8-setup',
      platform: 'linux',
      arch: 'x64',
      lock: cpuLock,
      adapterId: ADAPTERS.LINUX_CPU,
      device: 'cpu',
      downloader: downloaderFor(cpuLock),
      materializeRuntime: materializeFor(cpuLock),
      probeDevice: async ({ expectedDevice }) => {
        assert.equal(expectedDevice, 'cpu');
        return { device: 'cpu', deviceAvailable: true };
      },
    });
    assert.equal(setupResult.status, 'ready');
    assert.equal(setupResult.device, 'cpu');
    assert.equal(setupResult.executionPrecision, EXECUTION_PRECISION_INT8);
    assert.equal(setupResult.legacyV2Installed, false);
    assert.equal(setupResult.legacyV2Bytes, 0);
    assert.equal(fs.existsSync(legacyDir), false);
    assert.equal(fs.existsSync(modelDir(root, v3Rev, EXECUTION_PRECISION_INT8)), true);

    const validated = await validateParakeet({
      userDataDir: root,
      platform: 'linux',
      arch: 'x64',
      lock: cpuLock,
      adapterId: ADAPTERS.LINUX_CPU,
      device: 'cpu',
      probeDevice: async () => ({ device: 'cpu', deviceAvailable: true }),
    });
    assert.equal(validated.status, 'ready');
    assert.equal(validated.device, 'cpu');

    // Re-seed legacy v2 and verify removeParakeet also cleans it up
    fs.mkdirSync(legacyDir, { recursive: true });
    fs.writeFileSync(path.join(legacyDir, 'encoder-model.onnx'), Buffer.alloc(64, 9));
    const removed = await removeParakeet({
      userDataDir: root,
      platform: 'linux',
      arch: 'x64',
      lock: cpuLock,
      adapterId: ADAPTERS.LINUX_CPU,
      device: 'cpu',
    });
    assert.equal(removed.status, 'not-installed');
    assert.equal(fs.existsSync(legacyDir), false);
    assert.equal(fs.existsSync(modelDir(root, v3Rev, EXECUTION_PRECISION_INT8)), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});


test('shared vadDir does not mark uninstalled sibling adapter repair-required and survives single-adapter removal', async () => {
  const catalog = require('../../src/main/transcription-engine-catalog');
  const setup = require('../../src/main/parakeet-setup');
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-parakeet-vad-'));
  try {
    const cudaLock = catalog.loadLock(catalog.ADAPTERS.WINDOWS_CUDA);
    const cpuLock = catalog.loadLock(catalog.ADAPTERS.WINDOWS_CPU);
    const vadPath = setup.vadDir(userDataDir, cudaLock.vad.revision);
    fs.mkdirSync(vadPath, { recursive: true });
    fs.writeFileSync(path.join(vadPath, 'silero_vad.onnx'), Buffer.alloc(16, 1));

    // Only shared VAD exists; uninstalled CPU adapter must still report not-installed.
    const cpuStatus = await setup.getStatus({
      userDataDir,
      platform: 'win32',
      arch: 'x64',
      adapterId: catalog.ADAPTERS.WINDOWS_CPU,
      distributionMode: { distributionMode: 'store', isStoreBuild: true, allowsRuntimeCodeDownload: false },
      resourcesPath: userDataDir,
    });
    // Bundled runtime missing returns repair-required; test direct mode with shared VAD only:
    const directCpuStatus = await setup.getStatus({
      userDataDir,
      platform: 'win32',
      arch: 'x64',
      adapterId: catalog.ADAPTERS.WINDOWS_CPU,
    });
    assert.equal(directCpuStatus.status, 'not-installed');
    assert.equal(directCpuStatus.adapterId, catalog.ADAPTERS.WINDOWS_CPU);
    assert.ok(cpuStatus);

    // When CUDA model dir exists alongside CPU model dir, removing CPU preserves shared VAD.
    const cudaModelDir = setup.modelDir(userDataDir, cudaLock.model.revision, cudaLock.executionPrecision);
    const cpuModelDir = setup.modelDir(userDataDir, cpuLock.model.revision, cpuLock.executionPrecision);
    fs.mkdirSync(cudaModelDir, { recursive: true });
    fs.mkdirSync(cpuModelDir, { recursive: true });
    fs.writeFileSync(path.join(cudaModelDir, 'config.json'), '{}');
    fs.writeFileSync(path.join(cpuModelDir, 'config.json'), '{}');

    await setup.removeParakeet({
      userDataDir,
      platform: 'win32',
      arch: 'x64',
      adapterId: catalog.ADAPTERS.WINDOWS_CPU,
    });
    assert.equal(fs.existsSync(cpuModelDir), false);
    assert.equal(fs.existsSync(cudaModelDir), true);
    assert.equal(fs.existsSync(vadPath), true);
  } finally {
    fs.rmSync(userDataDir, { recursive: true, force: true });
  }
});

test('status and remove resolve the same adapter for the same gpuAvailable/preferCpu options', async () => {
  const { ADAPTERS } = require('../../src/main/transcription-engine-catalog');
  const root = userData();
  try {
    for (const options of [{ gpuAvailable: false }, { preferCpu: true }, {}]) {
      const base = { userDataDir: root, platform: 'linux', arch: 'x64', ...options };
      const status = getStatus(base);
      const removed = await removeParakeet({ ...base, hasPendingWork: () => false });
      assert.equal(removed.adapterId, status.adapterId, `remove must match status for ${JSON.stringify(options)}`);
      const expected = options.gpuAvailable === false || options.preferCpu === true
        ? ADAPTERS.LINUX_CPU
        : status.adapterId;
      assert.equal(removed.adapterId, expected);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('setup still full-hashes a download whose reported verified hash does not equal the pin', async () => {
  const root = userData();
  const lock = fixtureLock();
  try {
    await assert.rejects(
      setupParakeet(setupOptions(root, lock, {
        downloader: downloaderFor(lock, ({ name, assign, result }) => {
          if (name === 'demo.whl') {
            assign(Buffer.alloc(lock.bytes.wheelBytes.length, 1));
            // A different (non-pinned) hash claim must never skip the caller's check.
            result.verifiedSha256 = 'f'.repeat(64);
          }
        }),
      })),
      (error) => error.reason === 'checksum',
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// H-5: the Parakeet CUDA runtime moved from CUDA 12 to CUDA 13. The adapter id
// is persisted with recordings, so the runtime identity that changes is the
// lock digest. An installed CUDA 12 generation must never be admitted and is
// replaced only by an explicit Repair.
const CUDA12_LINUX_LOCK_DIGEST = 'aba035b1e6ac0e6af1c6230cbdef787bc20cb787799e06e96235f3a1fc8efddf';
const CUDA12_WINDOWS_LOCK_DIGEST = '3d25ba6c733d8d76bbef7b5556d80f19afba49b7be4afc808c6cd470ffee57e8';

function seedCuda12Generation(root, adapterId, digest) {
  const generation = path.join(root, 'ai-addons', 'runtimes', 'parakeet', adapterId, digest);
  fs.mkdirSync(path.join(generation, 'nvidia', 'cublas', 'lib'), { recursive: true });
  fs.writeFileSync(path.join(generation, 'nvidia', 'cublas', 'lib', 'libcublas.so.12'), 'cuda12');
  fs.mkdirSync(path.join(generation, 'nvidia_cublas_cu12-12.9.2.10.dist-info'));
  fs.writeFileSync(path.join(generation, 'install.json'), JSON.stringify({ schemaVersion: 1, files: [] }));
  fs.writeFileSync(path.join(generation, 'device.json'), JSON.stringify({ deviceAvailable: true, device: 'cuda' }));
  return generation;
}

test('H-5: committed CUDA locks have a new digest, so a seeded CUDA 12 generation is repair-required, never ready', () => {
  const linuxLock = require('../../build/parakeet/linux-cuda.lock.json');
  const windowsLock = require('../../build/parakeet/windows-cuda.lock.json');
  assert.equal(linuxLock.cudaMajor, 13);
  assert.equal(windowsLock.cudaMajor, 13);
  assert.notEqual(linuxLock.lockDigest, CUDA12_LINUX_LOCK_DIGEST);
  assert.notEqual(windowsLock.lockDigest, CUDA12_WINDOWS_LOCK_DIGEST);

  const root = userData();
  const adapterId = 'parakeet-onnx-linux-cuda-v1';
  seedCuda12Generation(root, adapterId, CUDA12_LINUX_LOCK_DIGEST);
  const status = getStatus({ userDataDir: root, platform: 'linux', arch: 'x64', adapterId, includeStorage: false });
  assert.equal(status.status, 'repair-required');
  assert.equal(status.installed, true);
  assert.equal(status.runtimeOutdated, true);
  assert.equal(status.legacyCudaMajor, 12);
  assert.match(status.message, /Repair/);
  assert.notEqual(status.runtimeLockId, CUDA12_LINUX_LOCK_DIGEST);

  // New work defaults to the CPU base adapter instead of the stale GPU runtime.
  const { resolveDefaultParakeetAdapterId } = require('../../src/main/parakeet-setup');
  const { getBaseAdapterId } = require('../../src/main/transcription-engine-catalog');
  const defaultAdapter = resolveDefaultParakeetAdapterId({
    userDataDir: root, platform: 'linux', arch: 'x64', osRelease: '6.0.0',
  });
  assert.equal(defaultAdapter, getBaseAdapterId({ platform: 'linux', arch: 'x64' }));
  assert.notEqual(defaultAdapter, adapterId);
});

test('a v0.5.0 CUDA 13 generation built for Python 3.13 is outdated, but is not reported as CUDA 12', () => {
  const V0_5_0_DIGESTS = {
    'parakeet-onnx-linux-cuda-v1': '14752bae',
    'parakeet-onnx-win-cuda-v1': 'df6b1976',
  };
  for (const [adapterId, digest] of Object.entries(V0_5_0_DIGESTS)) {
    const windows = adapterId.includes('win');
    const root = userData();
    const generation = path.join(root, 'ai-addons', 'runtimes', 'parakeet', adapterId, digest.repeat(8));
    fs.mkdirSync(path.join(generation, 'nvidia_cudnn_cu13-9.28.1.4.dist-info'), { recursive: true });
    fs.mkdirSync(path.join(generation, 'numpy'));
    fs.writeFileSync(path.join(generation, 'numpy', windows
      ? '_multiarray_umath.cp313-win_amd64.pyd'
      : '_multiarray_umath.cpython-313-x86_64-linux-gnu.so'), 'cp313');
    const status = getStatus({
      userDataDir: root,
      platform: windows ? 'win32' : 'linux',
      arch: 'x64',
      osRelease: windows ? '10.0.22631' : '6.0.0',
      adapterId,
      includeStorage: false,
    });
    assert.equal(status.status, 'repair-required', adapterId);
    assert.equal(status.installed, true, adapterId);
    assert.equal(status.runtimeOutdated, true, adapterId);
    assert.equal(status.legacyCudaMajor, undefined, adapterId);
    assert.deepEqual(status.foundPythonAbis, ['cp313'], adapterId);
    assert.match(status.message, /earlier Parakeet runtime is installed\. Use Repair/, adapterId);
  }
});

test('H-5: cancel mid-Repair keeps the CUDA 12 generation unadmitted and leaves no partial CUDA 13 generation', async () => {
  const root = userData();
  const adapterId = 'parakeet-onnx-linux-cuda-v1';
  const oldGeneration = seedCuda12Generation(root, adapterId, CUDA12_LINUX_LOCK_DIGEST);
  const newLock = { ...fixtureLock(), cudaMajor: 13, lockDigest: '13'.repeat(32) };
  const controller = new AbortController();
  await assert.rejects(
    setupParakeet(setupOptions(root, newLock, {
      operation: 'repair',
      operationId: 'op-h5-cancel',
      acceptedDownload: { model: 1000, vad: 1000 },
      cancelSignal: controller.signal,
      downloader: async (options) => {
        const result = await downloaderFor(newLock)(options);
        controller.abort();
        return result;
      },
    })),
    (error) => error.code === 'AI_ADDON_SETUP_CANCELLED',
  );
  assert.equal(fs.existsSync(stagingDir(root, 'op-h5-cancel')), false);
  assert.equal(fs.existsSync(runtimeDir(root, adapterId, newLock.lockDigest)), false);
  assert.equal(fs.readFileSync(path.join(oldGeneration, 'nvidia', 'cublas', 'lib', 'libcublas.so.12'), 'utf8'), 'cuda12');
  const status = getStatus({ userDataDir: root, lock: newLock, adapterId, device: 'cuda' });
  assert.equal(status.status, 'repair-required');
  assert.equal(status.runtimeOutdated, true);

  // A later Repair still completes from the consistent state.
  const repaired = await setupParakeet(setupOptions(root, newLock, {
    operation: 'repair', operationId: 'op-h5-retry', acceptedDownload: { model: 1000, vad: 1000 },
  }));
  assert.equal(repaired.status, 'ready');
  assert.equal(fs.existsSync(oldGeneration), false);
});

test('setupParakeet fails closed before creating staging files or downloading when CUDA eligibility check rejects', async () => {
  const root = userData();
  const lock = fixtureLock();
  let downloads = 0;
  let materializeCalls = 0;
  let probeCalls = 0;
  const progressEvents = [];

  await assert.rejects(
    setupParakeet(setupOptions(root, lock, {
      operationId: 'op-no-gpu',
      checkDeviceEligibility: async () => {
        const error = new Error('No NVIDIA GPU was found.');
        error.code = 'PARAKEET_GPU_UNAVAILABLE';
        throw error;
      },
      downloader: async () => {
        downloads += 1;
        throw new Error('downloader must not be called when CUDA is unavailable');
      },
      materializeRuntime: async () => {
        materializeCalls += 1;
      },
      probeDevice: async () => {
        probeCalls += 1;
        return { deviceAvailable: false, device: 'cpu' };
      },
      emitProgress: (event) => progressEvents.push(event),
    })),
    (error) => error && error.code === 'PARAKEET_GPU_UNAVAILABLE' && /No NVIDIA GPU/.test(error.message),
  );

  assert.equal(downloads, 0);
  assert.equal(materializeCalls, 0);
  assert.equal(probeCalls, 0);
  assert.deepEqual(progressEvents.map((e) => e.phase), ['checking-device']);
  assert.equal(fs.existsSync(stagingDir(root, 'op-no-gpu')), false);
  assert.equal(fs.existsSync(path.join(root, 'ai-addons', 'staging')), false);
});

test('setupParakeet emits checking-device with operationId and aborts cleanly when canceled during deferred eligibility probe', async () => {
  const root = userData();
  const lock = fixtureLock();
  const controller = new AbortController();
  let downloads = 0;
  let seenOperationId = null;
  let releaseProbe;
  const probeEntered = new Promise((resolve) => { releaseProbe = resolve; });

  const pending = setupParakeet(setupOptions(root, lock, {
    operationId: 'op-cancel-probe',
    cancelSignal: controller.signal,
    emitProgress: (event) => {
      if (event.phase === 'checking-device') {
        seenOperationId = event.operationId;
      }
    },
    checkDeviceEligibility: async ({ cancelSignal }) => {
      releaseProbe();
      await new Promise((resolve) => {
        if (cancelSignal.aborted) resolve();
        else cancelSignal.addEventListener('abort', resolve, { once: true });
      });
    },
    downloader: async () => {
      downloads += 1;
      throw new Error('downloader must not run after cancel during eligibility');
    },
  }));

  await probeEntered;
  assert.equal(seenOperationId, 'op-cancel-probe');
  controller.abort();

  await assert.rejects(pending, (error) => error && error.code === 'AI_ADDON_SETUP_CANCELLED');
  assert.equal(downloads, 0);
  assert.equal(fs.existsSync(stagingDir(root, 'op-cancel-probe')), false);
  assert.equal(fs.existsSync(path.join(root, 'ai-addons', 'staging')), false);
});

test('setupParakeet rejects conflicting adapterId/device and explicit cuda on darwin/arm64 before staging or downloading', async () => {
  const root = userData();
  let downloads = 0;

  await assert.rejects(
    setupParakeet({
      userDataDir: root,
      operationId: 'op-conflict',
      platform: 'linux',
      arch: 'x64',
      adapterId: 'parakeet-onnx-linux-cpu-v1',
      device: 'cuda',
      downloader: async () => {
        downloads += 1;
        throw new Error('must not download on conflicting selection');
      },
    }),
    (error) => error && error.code === 'PARAKEET_SELECTION_UNAVAILABLE',
  );

  await assert.rejects(
    setupParakeet({
      userDataDir: root,
      operationId: 'op-darwin-cuda',
      platform: 'darwin',
      arch: 'arm64',
      osRelease: '24.0.0',
      device: 'cuda',
      downloader: async () => {
        downloads += 1;
        throw new Error('must not download cuda on darwin');
      },
    }),
    (error) => error && error.code === 'PARAKEET_SELECTION_UNAVAILABLE',
  );

  assert.equal(downloads, 0);
  assert.equal(fs.existsSync(path.join(root, 'ai-addons', 'staging')), false);
});

test('setupParakeet fails closed before staging or downloading when gpuAvailable is false for CUDA', async () => {
  const root = userData();
  const lock = fixtureLock();
  let downloads = 0;

  await assert.rejects(
    setupParakeet(setupOptions(root, lock, {
      operationId: 'op-gpu-false',
      gpuAvailable: false,
      downloader: async () => {
        downloads += 1;
        throw new Error('downloader must not be called when gpuAvailable is false');
      },
    })),
    (error) => error && error.code === 'PARAKEET_GPU_UNAVAILABLE',
  );

  assert.equal(downloads, 0);
  assert.equal(fs.existsSync(stagingDir(root, 'op-gpu-false')), false);
  assert.equal(fs.existsSync(path.join(root, 'ai-addons', 'staging')), false);
});

test('setupParakeet skips CUDA eligibility check for CPU adapters', async () => {
  const root = userData();
  const lock = { ...fixtureLock(), device: 'cpu', executionPrecision: 'int8' };
  let eligibilityCalls = 0;

  const status = await setupParakeet(setupOptions(root, lock, {
    operationId: 'op-cpu-skip-check',
    adapterId: 'parakeet-onnx-linux-cpu-v1',
    device: 'cpu',
    checkDeviceEligibility: async () => {
      eligibilityCalls += 1;
      throw new Error('must not be called for CPU');
    },
    probeDevice: async () => ({ deviceAvailable: true, device: 'cpu' }),
  }));

  assert.equal(eligibilityCalls, 0);
  assert.equal(status.status, 'ready');
});

test('setupParakeet fails before download on Windows when final cuDNN DLL path exceeds MAX_PATH budget', async () => {
  const longUserData = path.win32.join(
    'C:\\Users\\example-very-long-profile-name-for-path-budget-test\\AppData\\Roaming\\AvaNevis',
    'nested-qa-profile-directory',
  );
  const lock = {
    ...fixtureLock(),
    adapterId: 'parakeet-onnx-win-cuda-v1',
    platform: 'win32',
    arch: 'x64',
    device: 'cuda',
    wheels: [
      {
        ...fixtureLock().wheels[0],
        extractedFiles: [
          {
            relativePath: 'nvidia/cudnn/bin/cudnn_engines_runtime_compiled64_9.dll',
            sizeBytes: 12,
            sha256: 'a'.repeat(64),
          },
        ],
      },
    ],
  };
  let downloads = 0;

  await assert.rejects(
    setupParakeet({
      userDataDir: longUserData,
      operationId: 'op-win-path-too-long',
      platform: 'win32',
      arch: 'x64',
      adapterId: 'parakeet-onnx-win-cuda-v1',
      device: 'cuda',
      lock,
      downloader: async () => {
        downloads += 1;
        throw new Error('must not download when Windows runtime path exceeds MAX_PATH');
      },
      probeDevice: async () => ({ deviceAvailable: true, device: 'cuda' }),
    }),
    (error) => error && error.code === 'PARAKEET_PATH_TOO_LONG',
  );
  assert.equal(downloads, 0);
});

test('getComputeStatus propagates cancelSignal abort instead of reporting repair-required', async () => {
  const root = userData();
  const lock = fixtureLock();
  await setupParakeet(setupOptions(root, lock));

  const controller = new AbortController();
  controller.abort(new Error('cancelled-before-hash'));
  await assert.rejects(
    getComputeStatus({
      userDataDir: root,
      platform: 'linux',
      arch: 'x64',
      lock,
      cancelSignal: controller.signal,
    }),
    (error) => error && error.message === 'cancelled-before-hash',
  );
});

test('getStatus with useCache memoizes passive reads, returns defensive clones, and invalidates on mutations', async () => {
  const root = userData();
  const lock = fixtureLock();
  const adapterId = 'parakeet-onnx-linux-cuda-v1';
  await setupParakeet(setupOptions(root, lock));

  let lstatCalls = 0;
  let readdirCalls = 0;
  const spyFs = {
    ...fs,
    lstatSync(...args) {
      lstatCalls += 1;
      return fs.lstatSync(...args);
    },
    readdirSync(...args) {
      readdirCalls += 1;
      return fs.readdirSync(...args);
    },
  };

  const query = {
    userDataDir: root,
    platform: 'linux',
    arch: 'x64',
    lock,
    adapterId,
    device: 'cuda',
    includeStorage: false,
    fsModule: spyFs,
    useCache: true,
  };

  const first = getStatus(query);
  assert.equal(first.status, 'ready');
  assert.equal('storageBytes' in first, false);
  const firstLstatCalls = lstatCalls;
  const firstReaddirCalls = readdirCalls;
  assert.ok(firstLstatCalls > 0, 'first cold call should inspect filesystem');

  // Mutating the returned object must not corrupt the cached copy.
  first.status = 'mutated';
  if (Array.isArray(first.availableAdapters) && first.availableAdapters.length > 0) {
    first.availableAdapters[0].adapterId = 'tampered';
  }

  const second = getStatus(query);
  assert.equal(second.status, 'ready');
  assert.notEqual(second.availableAdapters[0]?.adapterId, 'tampered');
  assert.equal(lstatCalls, firstLstatCalls, 'cached read should not run lstatSync again');
  assert.equal(readdirCalls, firstReaddirCalls, 'cached read should not run readdirSync again');

  // Distinct includeStorage option uses its own cache key and returns storageBytes.
  const withStorage = getStatus({ ...query, includeStorage: true });
  assert.equal(withStorage.status, 'ready');
  assert.equal(typeof withStorage.storageBytes, 'number');
  assert.ok(lstatCalls > firstLstatCalls, 'different includeStorage key should miss cache');

  // Explicit invalidation forces a fresh filesystem check.
  const beforeInvalidateLstat = lstatCalls;
  invalidateStatusCache();
  const afterInvalidate = getStatus(query);
  assert.equal(afterInvalidate.status, 'ready');
  assert.ok(lstatCalls > beforeInvalidateLstat, 'invalidated cache should re-read filesystem');

  // validateParakeet invalidates the passive status cache.
  const beforeValidateLstat = lstatCalls;
  await validateParakeet({
    userDataDir: root,
    platform: 'linux',
    arch: 'x64',
    lock,
    adapterId,
    device: 'cuda',
    probeDevice: async () => ({ deviceAvailable: true, device: 'cuda' }),
  });
  const afterValidate = getStatus(query);
  assert.equal(afterValidate.status, 'ready');
  assert.ok(lstatCalls > beforeValidateLstat, 'validateParakeet should invalidate passive status cache');

  // cleanupLegacyV2Models invalidates the passive status cache when it removes a legacy dir.
  const legacyDir = path.join(root, 'ai-addons', 'models', 'transcription', 'parakeet', '8ae155301e23d820d82aa60d24817c900e69e487');
  fs.mkdirSync(legacyDir, { recursive: true });
  fs.writeFileSync(path.join(legacyDir, 'old.bin'), 'legacy');
  const beforeCleanupLstat = lstatCalls;
  // The fixture's own model uses the other legacy revision, so keep it.
  const cleaned = cleanupLegacyV2Models(root, fs, { preserveModelDir: modelDir(root, lock.model.revision) });
  assert.equal(cleaned.removedCount, 1);
  assert.equal(fs.existsSync(legacyDir), false);
  const afterCleanup = getStatus(query);
  assert.equal(afterCleanup.status, 'ready');
  assert.ok(lstatCalls > beforeCleanupLstat, 'cleanupLegacyV2Models should invalidate passive status cache');

  // removeParakeet invalidates the passive status cache so subsequent reads see not-installed.
  await removeParakeet({
    userDataDir: root,
    platform: 'linux',
    arch: 'x64',
    lock,
    adapterId,
    device: 'cuda',
  });
  const afterRemove = getStatus(query);
  assert.equal(afterRemove.status, 'not-installed');
});

test('getComputeStatus stays live and detects tampering even after useCache populates passive status', async () => {
  const root = userData();
  const lock = fixtureLock();
  const adapterId = 'parakeet-onnx-linux-cuda-v1';
  await setupParakeet(setupOptions(root, lock));

  const cached = getStatus({
    userDataDir: root,
    platform: 'linux',
    arch: 'x64',
    lock,
    adapterId,
    device: 'cuda',
    includeStorage: false,
    useCache: true,
  });
  assert.equal(cached.status, 'ready');

  // Tamper with model file on disk without calling any mutation helper.
  const modelFile = path.join(modelDir(root, lock.model.revision), lock.model.files[0].path);
  fs.writeFileSync(modelFile, Buffer.alloc(lock.bytes.modelBytes.length, 0xff));

  const computeStatus = await getComputeStatus({
    userDataDir: root,
    platform: 'linux',
    arch: 'x64',
    lock,
    adapterId,
    device: 'cuda',
  });
  assert.equal(computeStatus.status, 'repair-required');
  assert.equal(computeStatus.code, 'PARAKEET_ARTIFACT_INVALID');
});

function bundledStoreFixture(t) {
  const root = userData();
  const resourcesRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-store-repair-consent-'));
  const bundledDir = path.join(resourcesRoot, 'runtimes', 'parakeet');
  fs.mkdirSync(path.join(bundledDir, 'onnxruntime', 'capi'), { recursive: true });
  fs.writeFileSync(path.join(bundledDir, 'onnxruntime', 'capi', 'ort.cpython-314-x86_64-linux-gnu.so'), 'bundled-ort');

  const lock = fixtureLock();
  lock.model.license = 'CC-BY-4.0';
  const vadBytes = Buffer.from('vad-store-bytes');
  lock.vad = {
    repository: 'istupakov/silero-vad-onnx',
    revision: 'b3e3ee3cce4c11ceb63b1a0b229d916069c1ddf6',
    license: 'MIT',
    files: [{ path: 'silero_vad.onnx', sizeBytes: vadBytes.length, sha256: sha256(vadBytes) }],
  };
  lock.bytes.vadBytes = vadBytes;
  const storeCaps = { distributionMode: 'store', isStoreBuild: true, allowsRuntimeCodeDownload: false };
  const adapterId = 'parakeet-onnx-win32-cuda-v1';

  t.after(() => {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(resourcesRoot, { recursive: true, force: true });
  });

  return { root, resourcesRoot, lock, storeCaps, adapterId };
}

test('repair on a ready bundled Store install with same-size damage stops before downloading and discloses exact facts', async (t) => {
  const { root, resourcesRoot, lock, storeCaps, adapterId } = bundledStoreFixture(t);
  await setupParakeet(setupOptions(root, lock, {
    adapterId,
    distributionMode: storeCaps,
    resourcesPath: resourcesRoot,
    downloader: downloaderFor(lock),
    probeDevice: async () => ({ deviceAvailable: true, device: 'cuda' }),
  }));

  const modelFile = path.join(modelDir(root, lock.model.revision), 'config.json');
  fs.writeFileSync(modelFile, Buffer.alloc(lock.bytes.modelBytes.length, 99));

  const status = getStatus({
    userDataDir: root,
    lock,
    adapterId,
    device: 'cuda',
    distributionMode: storeCaps,
    resourcesPath: resourcesRoot,
  });
  assert.equal(status.status, 'ready');

  const downloadedUrls = [];
  let consentError = null;
  await assert.rejects(
    setupParakeet(setupOptions(root, lock, {
      operation: 'repair',
      operationId: 'op-store-same-size',
      adapterId,
      distributionMode: storeCaps,
      resourcesPath: resourcesRoot,
      downloader: async (req) => {
        downloadedUrls.push(req.url);
        return downloaderFor(lock)(req);
      },
      probeDevice: async () => ({ deviceAvailable: true, device: 'cuda' }),
    })),
    (error) => {
      consentError = error;
      return error.code === 'PARAKEET_DOWNLOAD_CONSENT_REQUIRED';
    },
  );
  assert.equal(downloadedUrls.length, 0);
  assert.equal(consentError.downloadFacts.totalBytes, lock.bytes.modelBytes.length);
  assert.equal(consentError.downloadFacts.upperBound, false);
  assert.deepEqual(consentError.downloadFacts.parts.map((part) => part.kind), ['model']);
  assert.deepEqual(consentError.downloadFacts.parts[0].licenses, ['CC-BY-4.0']);
  assert.equal(consentError.downloadFacts.parts[0].sources[0].host, 'huggingface.co');
  assert.equal(consentError.downloadFacts.parts[0].sources[0].repository, lock.model.repository);
  assert.equal(consentError.downloadFacts.parts[0].sources[0].revision, lock.model.revision);

  const retried = await setupParakeet(setupOptions(root, lock, {
    operation: 'repair',
    operationId: 'op-store-same-size-confirmed',
    acceptedDownload: { model: 1000, vad: 1000 },
    adapterId,
    distributionMode: storeCaps,
    resourcesPath: resourcesRoot,
    downloader: async (req) => {
      downloadedUrls.push(req.url);
      return downloaderFor(lock)(req);
    },
    probeDevice: async () => ({ deviceAvailable: true, device: 'cuda' }),
  }));
  assert.equal(retried.status, 'ready');
  assert.equal(downloadedUrls.length, 1);
  assert.equal(downloadedUrls[0].endsWith('/config.json'), true);
});

test('repair on a ready bundled Store install with failed hard-linking stops before downloading', async (t) => {
  const { root, resourcesRoot, lock, storeCaps, adapterId } = bundledStoreFixture(t);
  await setupParakeet(setupOptions(root, lock, {
    adapterId,
    distributionMode: storeCaps,
    resourcesPath: resourcesRoot,
    downloader: downloaderFor(lock),
    probeDevice: async () => ({ deviceAvailable: true, device: 'cuda' }),
  }));

  const failingLinkFs = new Proxy(fs, {
    get(target, prop, receiver) {
      if (prop === 'linkSync') {
        return () => {
          const err = new Error('EXDEV: cross-device link not permitted');
          err.code = 'EXDEV';
          throw err;
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });

  const downloadedUrls = [];
  let consentError = null;
  await assert.rejects(
    setupParakeet(setupOptions(root, lock, {
      operation: 'repair',
      operationId: 'op-store-link-fail',
      adapterId,
      fsModule: failingLinkFs,
      distributionMode: storeCaps,
      resourcesPath: resourcesRoot,
      downloader: async (req) => {
        downloadedUrls.push(req.url);
        return downloaderFor(lock)(req);
      },
      probeDevice: async () => ({ deviceAvailable: true, device: 'cuda' }),
    })),
    (error) => {
      consentError = error;
      return error.code === 'PARAKEET_DOWNLOAD_CONSENT_REQUIRED';
    },
  );
  assert.equal(downloadedUrls.length, 0);
  assert.equal(consentError.downloadFacts.totalBytes, lock.bytes.modelBytes.length + lock.bytes.vadBytes.length);
  assert.deepEqual(consentError.downloadFacts.parts.map((part) => part.kind), ['model', 'vad']);
  assert.deepEqual(consentError.downloadFacts.parts[0].licenses, ['CC-BY-4.0']);
  assert.deepEqual(consentError.downloadFacts.parts[1].licenses, ['MIT']);
});

test('healthy bundled Store repair stays local with zero downloader calls', async (t) => {
  const { root, resourcesRoot, lock, storeCaps, adapterId } = bundledStoreFixture(t);
  await setupParakeet(setupOptions(root, lock, {
    adapterId,
    distributionMode: storeCaps,
    resourcesPath: resourcesRoot,
    downloader: downloaderFor(lock),
    probeDevice: async () => ({ deviceAvailable: true, device: 'cuda' }),
  }));

  const downloadedUrls = [];
  const repaired = await setupParakeet(setupOptions(root, lock, {
    operation: 'repair',
    operationId: 'op-store-healthy-repair',
    adapterId,
    distributionMode: storeCaps,
    resourcesPath: resourcesRoot,
    downloader: async (req) => {
      downloadedUrls.push(req.url);
      return downloaderFor(lock)(req);
    },
    probeDevice: async () => ({ deviceAvailable: true, device: 'cuda' }),
  }));
  assert.equal(repaired.status, 'ready');
  assert.equal(downloadedUrls.length, 0);
});

test('repair on a ready direct GPU install with same-size model damage stops before downloading wheels or model and discloses both', async () => {
  const root = userData();
  const lock = fixtureLock();
  lock.model.license = 'CC-BY-4.0';
  lock.wheels[0].license = 'MIT';
  await setupParakeet(setupOptions(root, lock));

  const modelFile = path.join(modelDir(root, lock.model.revision), 'config.json');
  fs.writeFileSync(modelFile, Buffer.alloc(lock.bytes.modelBytes.length, 99));

  const status = getStatus({
    userDataDir: root,
    lock,
    adapterId: 'parakeet-onnx-linux-cuda-v1',
  });
  assert.equal(status.status, 'ready');
  assert.equal(status.repairFacts.totalBytes, lock.bytes.wheelBytes.length);

  const downloadedUrls = [];
  let consentError = null;
  await assert.rejects(
    setupParakeet(setupOptions(root, lock, {
      operation: 'repair',
      operationId: 'op-gpu-same-size',
      downloader: async (req) => {
        downloadedUrls.push(req.url);
        return downloaderFor(lock)(req);
      },
    })),
    (error) => {
      consentError = error;
      return error.code === 'PARAKEET_DOWNLOAD_CONSENT_REQUIRED';
    },
  );
  assert.equal(downloadedUrls.length, 0);
  assert.equal(consentError.downloadFacts.totalBytes, lock.bytes.modelBytes.length + lock.bytes.wheelBytes.length);
  assert.deepEqual(consentError.downloadFacts.parts.map((part) => part.kind), ['model', 'runtime']);
  assert.deepEqual(consentError.downloadFacts.parts[0].licenses, ['CC-BY-4.0']);
  assert.deepEqual(consentError.downloadFacts.parts[1].licenses, ['MIT']);

  const retried = await setupParakeet(setupOptions(root, lock, {
    operation: 'repair',
    operationId: 'op-gpu-same-size-confirmed',
    acceptedDownload: { model: 1000, vad: 1000 },
    downloader: async (req) => {
      downloadedUrls.push(req.url);
      return downloaderFor(lock)(req);
    },
  }));
  assert.equal(retried.status, 'ready');
  assert.equal(downloadedUrls.length, 2);
});

const LINUX_CUDA = 'parakeet-onnx-linux-cuda-v1';
/** A ready install, Store or Direct, with one repair per call. Its downloader is fake and lists what it was asked for. */
async function readyInstall(t, build) {
  const store = build === 'Store' ? bundledStoreFixture(t) : null;
  const lock = store ? store.lock : fixtureLock();
  if (!store) {
    lock.bytes.vadBytes = Buffer.from('vad-bytes');
    lock.vad = { repository: 'istupakov/silero-vad-onnx', revision: 'b3e3ee3cce4c11ceb63b1a0b229d916069c1ddf6',
      files: [{ path: 'silero_vad.onnx', sizeBytes: lock.bytes.vadBytes.length, sha256: sha256(lock.bytes.vadBytes) }] };
  }
  const root = store ? store.root : userData();
  const where = store
    ? { adapterId: store.adapterId, distributionMode: store.storeCaps, resourcesPath: store.resourcesRoot }
    : { adapterId: LINUX_CUDA };
  await setupParakeet(setupOptions(root, lock, where));
  const status = () => getStatus({ userDataDir: root, lock, device: 'cuda', ...where });
  let run = 0;
  return {
    status,
    model: path.join(modelDir(root, lock.model.revision), 'config.json'),
    vad: path.join(root, 'ai-addons', 'models', 'transcription', 'parakeet', 'vad', lock.vad.revision, 'silero_vad.onnx'),
    /** `shownFacts` is what the page had on the screen at the click. */
    async repair(shownFacts, extra = {}) {
      const requested = [];
      const outcome = await setupParakeet(setupOptions(root, lock, {
        ...where, operation: 'repair', operationId: `op-repair-${run += 1}`, acceptedDownload: getAcceptedParakeetDownload(shownFacts),
        downloader: downloaderFor(lock, ({ name }) => requested.push(name)), ...extra,
      })).catch((error) => error);
      return { requested, outcome };
    },
  };
}

test('a repair asks before model or voice detection files, however old the status on the page is', async (t) => {
  const HARM = { 'cut short': (file) => fs.truncateSync(file, 1), deleted: (file) => fs.rmSync(file) };
  for (const build of ['Store', 'Direct']) {
    for (const [harm, damage] of Object.entries(HARM)) {
      for (const [kind, name] of [['model', 'config.json'], ['vad', 'silero_vad.onnx']]) {
        const label = `${build} ${kind} ${harm}`;
        const install = await readyInstall(t, build);
        const onThePage = install.status();
        assert.equal(onThePage.status, 'ready', label);
        damage(install[kind]);
        assert.equal(install.status().status, 'repair-required', label);

        const first = await install.repair(onThePage.downloadFacts);
        assert.deepEqual([first.outcome.code, first.requested], ['PARAKEET_DOWNLOAD_CONSENT_REQUIRED', []], label);
        const wheels = build === 'Store' ? [] : ['demo.whl'];
        assert.deepEqual(first.outcome.downloadFacts.parts.map((part) => part.kind), [kind, ...wheels.map(() => 'runtime')], label);
        const second = await install.repair(first.outcome.downloadFacts);
        assert.deepEqual([second.outcome.status, second.requested], ['ready', [name, ...wheels]], label);
      }
    }
  }
});

test('a repair starts at once when the page had shown its download', async (t) => {
  for (const build of ['Store', 'Direct']) {
    const install = await readyInstall(t, build);
    fs.rmSync(install.model);
    const { outcome, requested } = await install.repair(install.status().downloadFacts);
    assert.deepEqual([outcome.status, requested[0]], ['ready', 'config.json'], build);
  }
});

test('a yes covers only the files it was asked for', async (t) => {
  const noLinks = { ...fs, linkSync() { throw Object.assign(new Error('EXDEV'), { code: 'EXDEV' }); } };
  for (const build of ['Store', 'Direct']) {
    const install = await readyInstall(t, build);
    fs.writeFileSync(install.model, 'no');
    const first = await install.repair(null);
    // Now the voice detection file cannot be taken over either.
    const second = await install.repair(first.outcome.downloadFacts, { fsModule: noLinks });
    assert.deepEqual([second.outcome.code, second.requested], ['PARAKEET_DOWNLOAD_CONSENT_REQUIRED', []], build);
    assert.deepEqual(second.outcome.downloadFacts.parts.map((part) => part.kind).slice(0, 2), ['model', 'vad']);
    const third = await install.repair(second.outcome.downloadFacts, { fsModule: noLinks });
    assert.deepEqual([third.outcome.status, third.requested.slice(0, 2)], ['ready', ['config.json', 'silero_vad.onnx']], build);
  }
});

test('only byte counts are a yes', async (t) => {
  const install = await readyInstall(t, 'Direct');
  fs.rmSync(install.model);
  for (const acceptedDownload of [null, true, {}, { model: '1000' }, { model: 1 }, { model: NaN }, { model: Infinity }, { vad: 1000 }]) {
    const { outcome, requested } = await install.repair(null, { acceptedDownload });
    assert.deepEqual([outcome.code, requested], ['PARAKEET_DOWNLOAD_CONSENT_REQUIRED', []], JSON.stringify(acceptedDownload));
  }
});

test('Remove ends the making of a copy first, and deletes the copy with the model', async (t) => {
  const { createTinyAsrApp } = require('./tinyasr-app-harness');
  const { modelDir } = require('../../src/main/parakeet-setup');
  const catalog = require('../../src/main/transcription-engine-catalog');
  const adapterId = catalog.getBaseAdapterId({ platform: process.platform, arch: process.arch });
  if (!adapterId) return t.skip('Parakeet does not run here');
  const root = userData();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const { artifactRevision, executionPrecision } = catalog.getAdapterSpec(adapterId);
  const model = modelDir(root, artifactRevision, executionPrecision);
  fs.mkdirSync(path.join(model, 'start-copy', 'copy'), { recursive: true });
  const seen = [];
  let isBusy = false;
  const app = createTinyAsrApp({ userDataDir: root, resourcesPath: path.join(root, 'resources') }, {
    hasPendingAiComputeWork: () => isBusy,
    stopBackgroundComputeAction: async () => {
      seen.push(fs.existsSync(model));
      await new Promise((resolve) => { setTimeout(resolve, 5); });
      seen.push(fs.existsSync(model));
    },
  });
  isBusy = true;
  assert.equal((await app.invoke('remove-transcription-engine', { engine: 'parakeet', adapterId })).code, 'PARAKEET_SETUP_BUSY');
  isBusy = false;
  seen.length = 0;
  assert.equal((await app.invoke('remove-transcription-engine', { engine: 'parakeet', adapterId })).status, 'not-installed');
  assert.deepEqual([seen, fs.existsSync(model)], [[true, true], false]);
});
