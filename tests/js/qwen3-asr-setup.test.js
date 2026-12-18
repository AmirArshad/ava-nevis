'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const qwen3Catalog = require('../../src/main/qwen3-asr-catalog');
const qwen3Runtime = require('../../src/main/qwen3-asr-runtime');
const qwen3Setup = require('../../src/main/qwen3-asr-setup');
const { isAllowedDownloadUrl } = require('../../src/ai-addon/download-helpers');

const GIB = 1024 * 1024 * 1024;

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

// Keep real files and atomic renames while simulating large download sizes.
function createVirtualSizeFs(realFs, fileSizeOverrides) {
  const overrideSize = (filePath, stat) => {
    const base = path.basename(String(filePath || ''));
    if (stat && Object.prototype.hasOwnProperty.call(fileSizeOverrides, base)) {
      return new Proxy(stat, {
        get(target, prop) {
          if (prop === 'size') {
            return fileSizeOverrides[base];
          }
          const value = target[prop];
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
    }
    return stat;
  };
  return new Proxy(realFs, {
    get(target, prop) {
      if (prop === 'statSync') {
        return (p, opts) => overrideSize(p, target.statSync(p, opts));
      }
      if (prop === 'lstatSync') {
        return (p, opts) => overrideSize(p, target.lstatSync(p, opts));
      }
      if (prop === 'statfsSync') {
        return () => ({ bsize: 4096, bavail: 100 * 1024 * 1024 });
      }
      const value = target[prop];
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

test('downloadPlan includes mirror-first URLs for 0.6B, valid upstream URL for 1.7B, and all CrispASR runtimes on the allowlist', () => {
  const plan = qwen3Setup.downloadPlan();
  const model06 = plan.find((e) => e.kind === 'model' && e.modelId === 'qwen3-asr-0.6b');
  const model17 = plan.find((e) => e.kind === 'model' && e.modelId === 'qwen3-asr-1.7b');
  const runtimes = plan.filter((e) => e.kind === 'runtime');

  assert.ok(model06);
  assert.equal(model06.urls.length, 2);
  assert.match(model06.urls[0], /^https:\/\/huggingface\.co\/avanevis\/qwen3-asr-0\.6b-gguf\/resolve\//);
  assert.match(model06.urls[1], /^https:\/\/huggingface\.co\/cstr\/qwen3-asr-0\.6b-GGUF\/resolve\//);

  assert.ok(model17);
  assert.ok(model17.urls.length >= 1);
  for (const url of model17.urls) {
    assert.equal(url.includes('/resolve/null/'), false, 'must never emit /resolve/null/ URL');
  }

  assert.equal(runtimes.length, 7);
  for (const entry of plan) {
    for (const url of entry.urls) {
      assert.equal(isAllowedDownloadUrl(url), true, `URL must be on download allowlist: ${url}`);
    }
  }
});

test('setupQwen3Asr uses mirror-first fallback, verifies hashes, extracts runtime, and promotes atomically', async () => {
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-qwen3-setup-'));
  try {
    const modelSpec = qwen3Catalog.getQwen3AsrModelSpec('qwen3-asr-0.6b');
    const rtSpec = qwen3Catalog.resolveQwen3AsrRuntimeSpec({
      platform: 'win32',
      arch: 'x64',
      device: 'cpu',
      cpuSupportsAvx2: false,
    }).runtime;

    // Use a fixture inventory pin for the single synthetic executable.
    const setupPath = require.resolve('../../src/main/qwen3-asr-setup');
    const originalSetup = require.cache[setupPath];
    const admit = qwen3Runtime.resolveQwen3AsrDeviceAdmission;
    const exeBytes = Buffer.from('MZ-fake-crispasr-legacy-binary');
    const extractedSha256 = sha256(JSON.stringify([[rtSpec.executableRelativePath, sha256(exeBytes)]]));
    let fixtureSetup;
    try {
      qwen3Runtime.resolveQwen3AsrDeviceAdmission = (options) => {
        const result = admit(options);
        return { ...result, runtime: { ...result.runtime, extractedSha256 } };
      };
      delete require.cache[setupPath];
      fixtureSetup = require(setupPath);
    } finally {
      require.cache[setupPath] = originalSetup;
      qwen3Runtime.resolveQwen3AsrDeviceAdmission = admit;
    }

    const fsProxy = createVirtualSizeFs(fs, {
      [modelSpec.files[0].path]: modelSpec.files[0].sizeBytes,
      [rtSpec.fileName]: rtSpec.sizeBytes,
    });

    const attemptedUrls = [];
    const downloader = async ({ url, destinationPath, expectedSha256 }) => {
      attemptedUrls.push(url);
      if (url.includes('huggingface.co/avanevis/')) {
        const err = new Error('Mirror temporarily unavailable');
        err.httpStatus = 404;
        throw err;
      }
      fs.mkdirSync(path.dirname(destinationPath), { recursive: true });
      fs.writeFileSync(destinationPath, Buffer.from(`payload-for-${path.basename(destinationPath)}`));
      return { verifiedSha256: expectedSha256 };
    };

    const extractor = async (_archivePath, extractDir) => {
      const exeFull = path.join(extractDir, ...rtSpec.executableRelativePath.split('/'));
      fs.mkdirSync(path.dirname(exeFull), { recursive: true });
      fs.writeFileSync(exeFull, exeBytes);
    };

    const targetModelDir = qwen3Runtime.getQwen3AsrModelDir(userDataDir, modelSpec.id, modelSpec.revision);
    fs.mkdirSync(targetModelDir, { recursive: true });
    // The Q4 and Q8 files share an upstream revision directory.
    const priorWeights = path.join(targetModelDir, 'qwen3-asr-0.6b-q4_k.gguf');
    fs.writeFileSync(priorWeights, 'preserved');
    const beforeRepair = await qwen3Setup.getStatus({
      userDataDir, platform: 'win32', arch: 'x64', cpuSupportsAvx2: false,
      totalRamBytes: 8 * GIB, freeRamBytes: 4 * GIB, fsModule: fsProxy,
    });
    const oldModel = beforeRepair.models.find((model) => model.id === modelSpec.id);
    assert.equal(oldModel.status, 'repair-required');
    assert.equal(oldModel.ready, false);
    assert.equal(oldModel.modelDownloadBytes, modelSpec.files[0].sizeBytes);
    let queued = false;
    await assert.rejects(() => fixtureSetup.setupQwen3Asr({
      userDataDir, modelId: modelSpec.id, platform: 'win32', arch: 'x64',
      totalRamBytes: 8 * GIB, freeRamBytes: 4 * GIB, cpuSupportsAvx2: false,
      downloader, extractor, fsModule: fsProxy, operationId: 'op-smoke-failure',
      runPromotion: async ({ action }) => { queued = true; return action(); },
      runSmokeValidation: async ({ modelDir, executablePath }) => {
        assert.equal(queued, true);
        assert.notEqual(modelDir, targetModelDir);
        assert.ok(fs.existsSync(executablePath));
        throw new Error('smoke failed');
      },
    }), /smoke failed/);
    assert.equal(fs.readFileSync(priorWeights, 'utf8'), 'preserved');
    attemptedUrls.length = 0;

    const result = await fixtureSetup.setupQwen3Asr({
      userDataDir,
      modelId: 'qwen3-asr-0.6b',
      platform: 'win32',
      arch: 'x64',
      totalRamBytes: 8 * GIB,
      freeRamBytes: 4 * GIB,
      cpuSupportsAvx2: false,
      hasCuda13: false,
      downloader,
      extractor,
      fsModule: fsProxy,
      operationId: 'op-test-1',
      runSmokeValidation: async ({ modelDir, executablePath }) => {
        assert.ok(fs.existsSync(path.join(modelDir, modelSpec.files[0].path)));
        assert.ok(fs.existsSync(executablePath));
        assert.equal(fs.readFileSync(priorWeights, 'utf8'), 'preserved');
      },
    });

    assert.equal(result.ok, true);
    assert.equal(fs.existsSync(priorWeights), false);
    assert.ok(fs.existsSync(path.join(targetModelDir, 'qwen3-asr-0.6b-q8_0.gguf')));
    assert.equal(result.modelId, 'qwen3-asr-0.6b');
    assert.equal(result.runtimeId, rtSpec.id);
    assert.equal(fs.existsSync(result.executablePath), true);
    assert.equal(fs.existsSync(path.join(result.modelDir, 'install.json')), true);
    assert.equal(fs.existsSync(path.join(result.runtimeDir, 'install.json')), true);
    // Staging cleaned up
    assert.equal(fs.existsSync(path.join(qwen3Runtime.getQwen3AsrStagingRoot(userDataDir), 'op-test-1')), false);
    // Tried mirror first, fell back to upstream on 404
    assert.match(attemptedUrls[0], /huggingface\.co\/avanevis\/qwen3-asr-0\.6b-gguf/);
    assert.match(attemptedUrls[1], /huggingface\.co\/cstr\/qwen3-asr-0\.6b-GGUF/);

    // Passive getStatus reports ready with canonical Array models shape (C3)
    const status = await qwen3Setup.getStatus({
      userDataDir,
      platform: 'win32',
      arch: 'x64',
      totalRamBytes: 8 * GIB,
      freeRamBytes: 4 * GIB,
      cpuSupportsAvx2: false,
      hasCuda13: false,
      fsModule: fsProxy,
    });
    assert.equal(status.status, 'ready');
    assert.equal(status.installed, true);
    assert.equal(status.ready, true);
    assert.equal(status.supported, true);
    assert.equal(status.activeModelId, 'qwen3-asr-0.6b');
    assert.equal(status.device, 'cpu');
    assert.equal(status.runtimeInstalled, true);
    assert.equal(status.runtimeId, rtSpec.id);
    assert.ok(status.runtimeDownloadBytes > 0);
    assert.deepEqual(status.installedModels, ['qwen3-asr-0.6b']);
    assert.equal(Array.isArray(status.models), true);
    const model06Status = status.models.find((m) => m.id === 'qwen3-asr-0.6b');
    const model17Status = status.models.find((m) => m.id === 'qwen3-asr-1.7b');
    assert.ok(model06Status);
    assert.ok(model17Status);
    assert.equal(model06Status.status, 'ready');
    assert.equal(model06Status.ready, true);
    assert.equal(model06Status.needsRepair, false);
    assert.ok(model06Status.modelBytes > 0);
    assert.equal(model17Status.status, 'not-installed');
    assert.equal(model17Status.ready, false);
    assert.equal(model17Status.fit.hardBlocked, true);
    assert.equal(status.runtime.id, rtSpec.id);
    assert.equal(status.runtime.valid, true);
    assert.ok(status.storageBytes > 0);
  } finally {
    fs.rmSync(userDataDir, { recursive: true, force: true });
  }
});

test('setupQwen3Asr fails closed on checksum mismatch and cancellation while preserving prior valid install', async () => {
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-qwen3-rollback-'));
  try {
    const modelSpec = qwen3Catalog.getQwen3AsrModelSpec('qwen3-asr-0.6b');
    const rtSpec = qwen3Catalog.resolveQwen3AsrRuntimeSpec({
      platform: 'win32',
      arch: 'x64',
      device: 'cpu',
      cpuSupportsAvx2: false,
    }).runtime;

    // Seed a prior install marker inside target model dir
    const targetModelDir = qwen3Runtime.getQwen3AsrModelDir(userDataDir, modelSpec.id, modelSpec.revision);
    fs.mkdirSync(targetModelDir, { recursive: true });
    fs.writeFileSync(path.join(targetModelDir, 'prior-install.marker'), 'keep-me');

    const fsProxy = createVirtualSizeFs(fs, {
      [modelSpec.files[0].path]: modelSpec.files[0].sizeBytes,
      [rtSpec.fileName]: rtSpec.sizeBytes,
    });

    // 1. Checksum mismatch (downloader does not return verifiedSha256, so setup hashes the file and rejects)
    await assert.rejects(
      () => qwen3Setup.setupQwen3Asr({
        userDataDir,
        modelId: 'qwen3-asr-0.6b',
        platform: 'win32',
        arch: 'x64',
        totalRamBytes: 8 * GIB,
        freeRamBytes: 4 * GIB,
        cpuSupportsAvx2: false,
        hasCuda13: false,
        operationId: 'op-bad-hash',
        downloader: async ({ destinationPath }) => {
          fs.mkdirSync(path.dirname(destinationPath), { recursive: true });
          fs.writeFileSync(destinationPath, Buffer.from('corrupt-bytes'));
          return {};
        },
        fsModule: fsProxy,
      }),
      (err) => err && err.code === 'QWEN3_ASR_ARTIFACT_INVALID',
    );

    // Prior install untouched and staging cleaned up
    assert.equal(fs.readFileSync(path.join(targetModelDir, 'prior-install.marker'), 'utf8'), 'keep-me');
    assert.equal(fs.existsSync(path.join(qwen3Runtime.getQwen3AsrStagingRoot(userDataDir), 'op-bad-hash')), false);

    // 2. Cancellation before completion preserves prior install and cleans staging
    const controller = new AbortController();
    await assert.rejects(
      () => qwen3Setup.setupQwen3Asr({
        userDataDir,
        modelId: 'qwen3-asr-0.6b',
        platform: 'win32',
        arch: 'x64',
        totalRamBytes: 8 * GIB,
        freeRamBytes: 4 * GIB,
        cpuSupportsAvx2: false,
        hasCuda13: false,
        operationId: 'op-cancel',
        cancelSignal: controller.signal,
        downloader: async () => {
          controller.abort();
          const err = new Error('cancelled');
          err.code = 'AI_ADDON_SETUP_CANCELLED';
          throw err;
        },
        fsModule: fsProxy,
      }),
      (err) => err && err.code === 'AI_ADDON_SETUP_CANCELLED',
    );
    assert.equal(fs.readFileSync(path.join(targetModelDir, 'prior-install.marker'), 'utf8'), 'keep-me');
    assert.equal(fs.existsSync(path.join(qwen3Runtime.getQwen3AsrStagingRoot(userDataDir), 'op-cancel')), false);
  } finally {
    fs.rmSync(userDataDir, { recursive: true, force: true });
  }
});

test('setupQwen3Asr hard-blocks 1.7B on <=8 GB RAM without CUDA 13 and rejects unavailable CUDA', async () => {
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-qwen3-gates-'));
  try {
    let downloadCalled = false;
    const downloader = async () => { downloadCalled = true; };

    await assert.rejects(
      () => qwen3Setup.setupQwen3Asr({
        userDataDir,
        modelId: 'qwen3-asr-1.7b',
        platform: 'win32',
        arch: 'x64',
        totalRamBytes: 8 * GIB,
        freeRamBytes: 4 * GIB,
        cpuSupportsAvx2: false,
        hasCuda13: false,
        downloader,
      }),
      (err) => err && err.code === 'QWEN3_ASR_INSUFFICIENT_MEMORY',
    );
    assert.equal(downloadCalled, false);

    await assert.rejects(
      () => qwen3Setup.setupQwen3Asr({
        userDataDir,
        modelId: 'qwen3-asr-0.6b',
        device: 'cuda',
        platform: 'win32',
        arch: 'x64',
        totalRamBytes: 16 * GIB,
        freeRamBytes: 8 * GIB,
        cpuSupportsAvx2: true,
        hasCuda13: false,
        downloader,
      }),
      (err) => err && err.code === 'QWEN3_ASR_GPU_UNAVAILABLE',
    );
    assert.equal(downloadCalled, false);
  } finally {
    fs.rmSync(userDataDir, { recursive: true, force: true });
  }
});

test('removeQwen3Asr keeps shared runtime while another model remains, then removes runtime when last model is removed', () => {
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-qwen3-remove-'));
  try {
    const spec06 = qwen3Catalog.getQwen3AsrModelSpec('qwen3-asr-0.6b');
    const spec17 = qwen3Catalog.getQwen3AsrModelSpec('qwen3-asr-1.7b');
    const dir06 = qwen3Runtime.getQwen3AsrModelDir(userDataDir, spec06.id, spec06.revision);
    const dir17 = qwen3Runtime.getQwen3AsrModelDir(userDataDir, spec17.id, spec17.revision);
    const rtDir = qwen3Runtime.getQwen3AsrRuntimeDir(userDataDir, 'crispasr-win-x64-cpu-legacy-v0.8.60');

    fs.mkdirSync(dir06, { recursive: true });
    fs.mkdirSync(dir17, { recursive: true });
    fs.mkdirSync(rtDir, { recursive: true });
    fs.writeFileSync(path.join(dir06, 'file.gguf'), 'a');
    fs.writeFileSync(path.join(dir17, 'file.gguf'), 'b');
    fs.writeFileSync(path.join(rtDir, 'install.json'), '{}');

    // Remove 0.6b only -> 1.7b and runtime remain.
    const first = qwen3Setup.removeQwen3Asr({ userDataDir, modelId: 'qwen3-asr-0.6b' });
    assert.equal(first.ok, true);
    assert.deepEqual(first.removedModels, ['qwen3-asr-0.6b']);
    assert.equal(first.removedRuntimes, false);
    assert.equal(fs.existsSync(dir06), false);
    assert.equal(fs.existsSync(dir17), true);
    assert.equal(fs.existsSync(rtDir), true);

    // Remove 1.7b (last model) -> unreferenced runtime is also removed.
    const second = qwen3Setup.removeQwen3Asr({ userDataDir, modelId: 'qwen3-asr-1.7b' });
    assert.equal(second.ok, true);
    assert.deepEqual(second.removedModels, ['qwen3-asr-1.7b']);
    assert.equal(second.removedRuntimes, true);
    assert.equal(fs.existsSync(dir17), false);
    assert.equal(fs.existsSync(rtDir), false);
  } finally {
    fs.rmSync(userDataDir, { recursive: true, force: true });
  }
});

test('C4: Microsoft Store distributionMode disables Qwen3-ASR status/setup/validate while keeping removal allowed', async () => {
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-qwen3-store-'));
  try {
    const storeMode = { distributionMode: 'store', allowsRuntimeCodeDownload: false };
    const status = await qwen3Setup.getStatus({
      userDataDir,
      platform: 'win32',
      arch: 'x64',
      cpuSupportsAvx2: true,
      hasCuda13: true,
      distributionMode: storeMode,
    });
    assert.equal(status.supported, false);
    assert.equal(status.status, 'unsupported');
    assert.equal(status.ready, false);
    assert.equal(status.reason, 'Qwen3-ASR runtime downloads are not available in Microsoft Store builds.');
    assert.equal(Array.isArray(status.models), true);
    assert.ok(status.models.every((m) => m.status === 'unsupported' && m.ready === false));

    let downloaded = false;
    await assert.rejects(
      () => qwen3Setup.setupQwen3Asr({
        userDataDir,
        modelId: 'qwen3-asr-0.6b',
        platform: 'win32',
        arch: 'x64',
        cpuSupportsAvx2: true,
        distributionMode: storeMode,
        downloader: async () => { downloaded = true; },
      }),
      (err) => err && err.code === 'STORE_RUNTIME_DOWNLOAD_DISABLED',
    );
    assert.equal(downloaded, false);

    const validated = await qwen3Setup.validateQwen3Asr({
      userDataDir,
      modelId: 'qwen3-asr-0.6b',
      platform: 'win32',
      arch: 'x64',
      cpuSupportsAvx2: true,
      distributionMode: storeMode,
    });
    assert.equal(validated.ok, false);
    assert.equal(validated.code, 'STORE_RUNTIME_DOWNLOAD_DISABLED');

    // Removal remains allowed to clean up previously installed assets.
    const spec06 = qwen3Catalog.getQwen3AsrModelSpec('qwen3-asr-0.6b');
    const dir06 = qwen3Runtime.getQwen3AsrModelDir(userDataDir, spec06.id, spec06.revision);
    fs.mkdirSync(dir06, { recursive: true });
    fs.writeFileSync(path.join(dir06, 'file.gguf'), 'a');
    const removed = qwen3Setup.removeQwen3Asr({ userDataDir, modelId: 'qwen3-asr-0.6b' });
    assert.equal(removed.ok, true);
    assert.deepEqual(removed.removedModels, ['qwen3-asr-0.6b']);
  } finally {
    fs.rmSync(userDataDir, { recursive: true, force: true });
  }
});
