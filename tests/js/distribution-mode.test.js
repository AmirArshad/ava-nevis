'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  DISTRIBUTION_MODE_MARKER_FILENAME,
  STORE_RUNTIME_DOWNLOAD_DISABLED,
  STORE_BUNDLED_RUNTIME_MISSING,
  resolveDistributionMode,
  getStoreChannelLabel,
  createStoreRuntimeDownloadDisabledError,
} = require('../../src/main/distribution-mode');
const { createUpdaterService, resolveUpdateMode } = require('../../src/main/updater-service');
const { createGpuRuntimeService } = require('../../src/main/gpu-runtime-service');
const {
  checkAiAddonSetupStatus,
  checkSummaryRuntimeCache,
  getSummaryArtifactPath,
} = require('../../src/ai-addon/manifest-store');
const {
  installSummaryRuntime,
  setupSummaryModel,
  removeSummaryModel,
} = require('../../src/ai-addon/summary-setup');
const { resolveLlamaServerBinary } = require('../../src/main/history-qa-service');
const {
  validateDiarizationSetup,
  removeDiarizationSetup,
} = require('../../src/ai-addon/diarization-setup');
const {
  downloadPlan,
  setupParakeet,
  removeParakeet,
  modelDir: parakeetModelDir,
} = require('../../src/main/parakeet-setup');
const { getSummaryArtifactForPlatform } = require('../../src/ai-addon-state');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function sha256(content) {
  return crypto.createHash('sha256').update(content).digest('hex');
}

function writeFile(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content);
}

test('resolveDistributionMode detects windowsStore, mas, FLATPAK_ID, and default direct with frozen capability shape', () => {
  const winStore = resolveDistributionMode({
    isPackaged: true,
    platform: 'win32',
    env: {},
    processFlags: { windowsStore: true, mas: false },
    resourcesPath: '',
  });
  assert.equal(Object.isFrozen(winStore), true);
  assert.deepEqual(winStore, {
    distributionMode: 'store',
    isStoreBuild: true,
    storeChannel: 'microsoft-store',
    allowsRuntimeCodeDownload: false,
    allowsSelfUpdate: false,
  });

  const macStore = resolveDistributionMode({
    isPackaged: true,
    platform: 'darwin',
    env: {},
    processFlags: { windowsStore: false, mas: true },
    resourcesPath: '',
  });
  assert.deepEqual(macStore, {
    distributionMode: 'store',
    isStoreBuild: true,
    storeChannel: 'mac-app-store',
    allowsRuntimeCodeDownload: false,
    allowsSelfUpdate: false,
  });

  const flathub = resolveDistributionMode({
    isPackaged: true,
    platform: 'linux',
    env: { FLATPAK_ID: '  com.avanevis.AvaNevis  ' },
    processFlags: { windowsStore: false, mas: false },
    resourcesPath: '',
  });
  assert.deepEqual(flathub, {
    distributionMode: 'store',
    isStoreBuild: true,
    storeChannel: 'flathub',
    allowsRuntimeCodeDownload: false,
    allowsSelfUpdate: false,
  });

  // Invalid FLATPAK_ID values are ignored.
  for (const invalidId of ['', '   ', 'bad/id', 'bad\\id', 'bad id', 'bad\0id', '../escape', '.']) {
    const res = resolveDistributionMode({
      isPackaged: true,
      platform: 'linux',
      env: { FLATPAK_ID: invalidId },
      processFlags: { windowsStore: false, mas: false },
      resourcesPath: '',
    });
    assert.equal(res.distributionMode, 'direct', `expected direct for invalid FLATPAK_ID: ${JSON.stringify(invalidId)}`);
    assert.equal(res.allowsRuntimeCodeDownload, true);
    assert.equal(res.allowsSelfUpdate, true);
  }

  assert.equal(getStoreChannelLabel('microsoft-store'), 'Microsoft Store');
  assert.equal(getStoreChannelLabel('flathub'), 'Flathub');
  assert.equal(getStoreChannelLabel('mac-app-store'), 'Mac App Store');
  assert.equal(getStoreChannelLabel('unknown-store'), 'App Store');
  assert.equal(createStoreRuntimeDownloadDisabledError().code, STORE_RUNTIME_DOWNLOAD_DISABLED);
});

test('resolveDistributionMode handles build-time distribution-mode.json marker and fails closed on tampering', () => {
  const resourcesDir = makeTempDir('avanevis-dist-marker-');
  try {
    const markerPath = path.join(resourcesDir, DISTRIBUTION_MODE_MARKER_FILENAME);

    // Valid store markers
    for (const channel of ['microsoft-store', 'mac-app-store', 'flathub']) {
      fs.writeFileSync(markerPath, JSON.stringify({ mode: 'store', channel }), 'utf8');
      const result = resolveDistributionMode({
        isPackaged: true,
        env: {},
        processFlags: { windowsStore: false, mas: false },
        resourcesPath: resourcesDir,
      });
      assert.equal(result.isStoreBuild, true);
      assert.equal(result.storeChannel, channel);
      assert.equal(result.allowsRuntimeCodeDownload, false);
    }

    // Valid explicit direct marker
    fs.writeFileSync(markerPath, JSON.stringify({ mode: 'direct', channel: 'direct' }), 'utf8');
    const directRes = resolveDistributionMode({
      isPackaged: true,
      env: {},
      processFlags: { windowsStore: false, mas: false },
      resourcesPath: resourcesDir,
    });
    assert.equal(directRes.distributionMode, 'direct');
    assert.equal(directRes.allowsRuntimeCodeDownload, true);

    // Process flag always wins over a direct marker
    const flagWins = resolveDistributionMode({
      isPackaged: true,
      env: {},
      processFlags: { windowsStore: true, mas: false },
      resourcesPath: resourcesDir,
    });
    assert.equal(flagWins.storeChannel, 'microsoft-store');

    // Corrupt JSON -> fail closed to store / unknown-store
    fs.writeFileSync(markerPath, '{not valid json', 'utf8');
    const corruptRes = resolveDistributionMode({
      isPackaged: true,
      env: {},
      processFlags: { windowsStore: false, mas: false },
      resourcesPath: resourcesDir,
    });
    assert.equal(corruptRes.isStoreBuild, true);
    assert.equal(corruptRes.storeChannel, 'unknown-store');
    assert.equal(corruptRes.allowsRuntimeCodeDownload, false);

    // Invalid schema/channel -> fail closed
    fs.writeFileSync(markerPath, JSON.stringify({ mode: 'direct', channel: 'microsoft-store' }), 'utf8');
    const badSchemaRes = resolveDistributionMode({
      isPackaged: true,
      env: {},
      processFlags: { windowsStore: false, mas: false },
      resourcesPath: resourcesDir,
    });
    assert.equal(badSchemaRes.isStoreBuild, true);
    assert.equal(badSchemaRes.storeChannel, 'unknown-store');

    // Oversized marker (> 4096 bytes) -> fail closed
    fs.writeFileSync(markerPath, JSON.stringify({ mode: 'direct', channel: 'direct', pad: 'x'.repeat(5000) }), 'utf8');
    const oversizedRes = resolveDistributionMode({
      isPackaged: true,
      env: {},
      processFlags: { windowsStore: false, mas: false },
      resourcesPath: resourcesDir,
    });
    assert.equal(oversizedRes.isStoreBuild, true);
    assert.equal(oversizedRes.storeChannel, 'unknown-store');

    // Symlink marker -> fail closed
    const realTarget = path.join(resourcesDir, 'real-direct.json');
    fs.writeFileSync(realTarget, JSON.stringify({ mode: 'direct', channel: 'direct' }), 'utf8');
    fs.rmSync(markerPath, { force: true });
    fs.symlinkSync(realTarget, markerPath);
    const symlinkRes = resolveDistributionMode({
      isPackaged: true,
      env: {},
      processFlags: { windowsStore: false, mas: false },
      resourcesPath: resourcesDir,
    });
    assert.equal(symlinkRes.isStoreBuild, true);
    assert.equal(symlinkRes.storeChannel, 'unknown-store');
  } finally {
    fs.rmSync(resourcesDir, { recursive: true, force: true });
  }
});

test('resolveDistributionMode honors AVANEVIS_DISTRIBUTION_MODE in dev and ignores it when packaged', () => {
  const devStore = resolveDistributionMode({
    isPackaged: false,
    platform: 'win32',
    env: { AVANEVIS_DISTRIBUTION_MODE: 'store' },
    processFlags: { windowsStore: false, mas: false },
    resourcesPath: '',
  });
  assert.equal(devStore.isStoreBuild, true);
  assert.equal(devStore.storeChannel, 'microsoft-store');

  const devExplicitChannel = resolveDistributionMode({
    isPackaged: false,
    platform: 'linux',
    env: { AVANEVIS_DISTRIBUTION_MODE: 'mac-app-store' },
    processFlags: { windowsStore: false, mas: false },
    resourcesPath: '',
  });
  assert.equal(devExplicitChannel.isStoreBuild, true);
  assert.equal(devExplicitChannel.storeChannel, 'mac-app-store');

  const packagedIgnored = resolveDistributionMode({
    isPackaged: true,
    platform: 'win32',
    env: { AVANEVIS_DISTRIBUTION_MODE: 'store' },
    processFlags: { windowsStore: false, mas: false },
    resourcesPath: '',
  });
  assert.equal(packagedIgnored.isStoreBuild, false);
  assert.equal(packagedIgnored.distributionMode, 'direct');

  // Packaged store build cannot be downgraded via env override.
  const packagedStoreProtected = resolveDistributionMode({
    isPackaged: true,
    platform: 'win32',
    env: { AVANEVIS_DISTRIBUTION_MODE: 'direct' },
    processFlags: { windowsStore: true, mas: false },
    resourcesPath: '',
  });
  assert.equal(packagedStoreProtected.isStoreBuild, true);
  assert.equal(packagedStoreProtected.storeChannel, 'microsoft-store');
});

test('updater suppression in store-managed mode skips electron-updater, HTTP checks, timers, and release URLs', async () => {
  const userDataPath = makeTempDir('avanevis-dist-updater-');
  try {
    let manualCheckCalls = 0;
    let openPageCalls = 0;
    let autoUpdaterCheckCalls = 0;
    const fakeAutoUpdater = {
      checkForUpdates: async () => { autoUpdaterCheckCalls += 1; return null; },
      downloadUpdate: async () => { throw new Error('must not download'); },
      quitAndInstall: () => { throw new Error('must not install'); },
      on: () => { throw new Error('must not attach listeners in store-managed mode'); },
    };

    const storeDist = resolveDistributionMode({
      isPackaged: true,
      platform: 'win32',
      env: {},
      processFlags: { windowsStore: true },
      resourcesPath: '',
    });

    assert.deepEqual(
      resolveUpdateMode({ isPackaged: true, platform: 'win32', distributionMode: storeDist }),
      { mode: 'store-managed', manualPackageKind: null, storeChannel: 'microsoft-store' },
    );

    const service = createUpdaterService({
      app: { isPackaged: true, getVersion: () => '0.5.0' },
      platform: 'win32',
      env: {},
      userDataPath,
      distributionMode: storeDist,
      autoUpdater: fakeAutoUpdater,
      checkManualRelease: async () => { manualCheckCalls += 1; return { version: '9.9.9' }; },
      openDownloadPage: async () => { openPageCalls += 1; },
      startupDelayMs: 10,
      periodicIntervalMs: 10,
    });

    service.startPeriodicChecks();
    await new Promise((resolve) => setTimeout(resolve, 40));

    const initial = service.getState();
    assert.equal(initial.mode, 'store-managed');
    assert.equal(initial.storeChannel, 'microsoft-store');
    assert.equal(initial.allowsSelfUpdate, false);

    const checkRes = await service.checkForUpdates({ manual: true });
    assert.equal(checkRes.mode, 'store-managed');
    assert.equal(checkRes.status, 'idle');

    const dlRes = await service.downloadUpdate();
    assert.equal(dlRes.ok, false);
    assert.equal(dlRes.blocked, true);
    assert.equal(dlRes.mode, 'store-managed');

    const installRes = await service.installUpdateNow({ confirmAiInterrupt: true });
    assert.equal(installRes.ok, false);
    assert.equal(installRes.blocked, true);

    const autoRes = await service.setAutoDownloadUpdates(true);
    assert.equal(autoRes.ok, false);
    assert.equal(autoRes.blocked, true);
    assert.equal(autoRes.autoDownload, false);

    const openRes = await service.openUpdateReleasePage();
    assert.equal(openRes.ok, false);
    assert.equal(openRes.blocked, true);

    assert.equal(manualCheckCalls, 0);
    assert.equal(openPageCalls, 0);
    assert.equal(autoUpdaterCheckCalls, 0);
    service.dispose();
  } finally {
    fs.rmSync(userDataPath, { recursive: true, force: true });
  }
});

test('gpu-runtime-service hard-rejects install/ensure/uninstall in store mode while allowing passive check-gpu/check-cuda', async () => {
  const userDataDir = makeTempDir('avanevis-dist-gpu-');
  try {
    const storeDist = resolveDistributionMode({
      isPackaged: true,
      platform: process.platform,
      env: { FLATPAK_ID: 'com.avanevis.AvaNevis' },
      processFlags: { windowsStore: false, mas: false },
      resourcesPath: '',
    });
    let downloadCalls = 0;
    let spawnCalls = 0;
    const handlers = new Map();
    const service = createGpuRuntimeService({
      app: { getPath: () => userDataDir },
      path,
      fs,
      pythonConfig: { pythonExe: 'python3', backendPath: userDataDir },
      spawnTrackedPython: () => { spawnCalls += 1; throw new Error('unexpected spawn'); },
      getBackendModuleArgs: () => [],
      appendSpawnLogBuffer: (buf, chunk) => `${buf}${chunk}`,
      sendRedactedProgress: () => {},
      flushRedactedProgress: () => {},
      getActivePythonVersion: async () => ({ output: 'Python 3.13.18', parsed: { major: 3, minor: 13, patch: 18, version: '3.13.18' } }),
      terminateProcessBestEffort: async () => {},
      assertTrustedRendererSender: () => {},
      distributionMode: storeDist,
      downloadLinuxCudaWheel: async () => { downloadCalls += 1; },
      downloadWindowsCudaWheel: async () => { downloadCalls += 1; },
      execFileSyncFn: () => { throw new Error('no nvidia-smi'); },
    });
    service.registerIpc({ handle: (channel, fn) => handlers.set(channel, fn) });

    for (const channel of ['install-gpu', 'ensure-compatible-gpu-runtime', 'uninstall-gpu']) {
      await assert.rejects(
        () => handlers.get(channel)({}, {}),
        (err) => err && err.code === STORE_RUNTIME_DOWNLOAD_DISABLED,
      );
    }

    await assert.rejects(
      () => service.runGpuPackageInstall({ mode: 'install' }),
      (err) => err && err.code === STORE_RUNTIME_DOWNLOAD_DISABLED,
    );
    await assert.rejects(
      () => service.ensureCompatibleGpuRuntime({}),
      (err) => err && err.code === STORE_RUNTIME_DOWNLOAD_DISABLED,
    );

    const gpuInfo = await handlers.get('check-gpu')({});
    assert.equal(typeof gpuInfo.hasGPU, 'boolean');
    const cudaInfo = await handlers.get('check-cuda')({});
    assert.equal(typeof cudaInfo.installed, 'boolean');

    assert.equal(downloadCalls, 0);
    assert.equal(spawnCalls, 0);
  } finally {
    fs.rmSync(userDataDir, { recursive: true, force: true });
  }
});

test('Summaries & Chat in store mode forbids llama.cpp downloads/extraction, verifies bundled runtime, downloads .gguf weights, and protects bundled runtime on remove', async () => {
  const root = makeTempDir('avanevis-dist-summary-');
  const userDataDir = path.join(root, 'userData');
  const resourcesDir = path.join(root, 'resources');
  fs.mkdirSync(userDataDir, { recursive: true });
  fs.mkdirSync(resourcesDir, { recursive: true });

  const platform = 'darwin';
  const arch = 'arm64';
  const modelId = 'inkling-2-mini';
  const baseArtifact = getSummaryArtifactForPlatform(modelId, platform, arch);
  const fakeGgufBytes = Buffer.from('GGUF-store-test-weights-payload');
  const fakeGgufSha = sha256(fakeGgufBytes);

  // Clone catalog with a deterministic test checksum for the GGUF weight file.
  const { AI_MODEL_CATALOG } = require('../../src/ai-addon-state');
  const testCatalog = JSON.parse(JSON.stringify(AI_MODEL_CATALOG));
  const catalogModel = testCatalog.summary.models.find((m) => m.id === modelId);
  catalogModel.artifact.sha256 = fakeGgufSha;
  catalogModel.artifact.estimatedSizeBytes = fakeGgufBytes.length;
  catalogModel.artifact.source.lfsSha256 = fakeGgufSha;
  catalogModel.artifact.source.sizeBytes = fakeGgufBytes.length;
  if (catalogModel.artifact.platformArtifacts?.['darwin-arm64']) {
    catalogModel.artifact.platformArtifacts['darwin-arm64'].sha256 = fakeGgufSha;
    catalogModel.artifact.platformArtifacts['darwin-arm64'].estimatedSizeBytes = fakeGgufBytes.length;
  }

  const storeDist = resolveDistributionMode({
    isPackaged: true,
    platform,
    env: {},
    processFlags: { windowsStore: false, mas: true },
    resourcesPath: resourcesDir,
  });

  try {
    // 1. Direct installSummaryRuntime is hard-blocked in store mode.
    await assert.rejects(
      () => installSummaryRuntime({
        userDataDir,
        platform,
        arch,
        modelId,
        catalog: testCatalog,
        distributionMode: storeDist,
        resourcesPath: resourcesDir,
        downloader: async () => { throw new Error('must not download runtime'); },
        extractor: async () => { throw new Error('must not extract runtime'); },
      }),
      (err) => err && err.code === STORE_RUNTIME_DOWNLOAD_DISABLED,
    );

    // 2. Missing bundled runtime fails closed with STORE_BUNDLED_RUNTIME_MISSING (no download/extract calls).
    let downloadCount = 0;
    let extractCount = 0;
    await assert.rejects(
      () => setupSummaryModel({
        userDataDir,
        platform,
        arch,
        modelId,
        catalog: testCatalog,
        distributionMode: storeDist,
        resourcesPath: resourcesDir,
        downloader: async () => { downloadCount += 1; },
        extractor: async () => { extractCount += 1; },
        deviceMemory: { totalBytes: 32 * 1024 ** 3, availableBytes: 24 * 1024 ** 3, systemTotalBytes: 32 * 1024 ** 3 },
      }),
      (err) => err && err.code === STORE_BUNDLED_RUNTIME_MISSING,
    );
    assert.equal(downloadCount, 0);
    assert.equal(extractCount, 0);

    // 3. Populate bundled trimmed llama.cpp directly under resources/runtimes/llama-cpp/
    const bundledLlamaDir = path.join(resourcesDir, 'runtimes', 'llama-cpp');
    const bundledCli = path.join(bundledLlamaDir, 'llama-cli');
    const bundledServer = path.join(bundledLlamaDir, 'llama-server');
    writeFile(bundledCli, '#!/bin/sh\nexit 0\n');
    writeFile(bundledServer, '#!/bin/sh\nexit 0\n');

    const runtimeCache = await checkSummaryRuntimeCache({
      userDataDir,
      platform,
      arch,
      modelId,
      catalog: testCatalog,
      distributionMode: storeDist,
      resourcesPath: resourcesDir,
      verifyChecksum: true,
    });
    assert.equal(runtimeCache.valid, true);
    assert.equal(runtimeCache.bundledRuntime, true);
    assert.equal(runtimeCache.estimatedDownloadBytes, 0);
    assert.equal(runtimeCache.executablePath, fs.realpathSync(bundledCli));

    // resolveLlamaServerBinary supports direct bundled layout without extract/
    const serverInfo = resolveLlamaServerBinary({
      runtimeDir: runtimeCache.runtimeDir,
      platform,
      fsModule: fs,
      pathModule: path,
      bundledRuntime: true,
    });
    assert.equal(serverInfo.mode, 'server');
    assert.equal(serverInfo.executablePath, fs.realpathSync(bundledServer));

    // 4. Setup downloads ONLY .gguf model weights (zero runtime download/extract calls).
    const downloadedUrls = [];
    const statusAfterSetup = await setupSummaryModel({
      userDataDir,
      platform,
      arch,
      modelId,
      catalog: testCatalog,
      distributionMode: storeDist,
      resourcesPath: resourcesDir,
      downloader: async ({ url, destinationPath }) => {
        downloadedUrls.push(url);
        writeFile(destinationPath, fakeGgufBytes);
      },
      extractor: async () => {
        extractCount += 1;
        throw new Error('extractor must never run in store mode');
      },
      runtimeValidator: async ({ runtimeDir }) => {
        assert.equal(runtimeDir, fs.realpathSync(bundledLlamaDir));
      },
      deviceMemory: { totalBytes: 32 * 1024 ** 3, availableBytes: 24 * 1024 ** 3, systemTotalBytes: 32 * 1024 ** 3 },
    });

    assert.equal(extractCount, 0);
    assert.equal(downloadedUrls.length, 1);
    assert.equal(downloadedUrls[0], baseArtifact.downloadUrl);
    assert.equal(statusAfterSetup.features.summary.setupComplete, true);
    assert.equal(statusAfterSetup.features.summary.runtimeCache.bundledRuntime, true);
    assert.equal(statusAfterSetup.features.summary.storage.bundledRuntime, true);
    assert.equal(statusAfterSetup.features.summary.storage.estimatedRuntimeBytes, 0);
    assert.equal(statusAfterSetup.summaryLibrary.sharedRuntimeBytes, 0);
    const libEntry = statusAfterSetup.summaryLibrary.models.find((m) => m.modelId === modelId);
    assert.equal(libEntry.runtimeDownloadBytes, 0);
    assert.equal(libEntry.runtimeBundled, true);
    assert.equal(libEntry.reclaimableBytes, fakeGgufBytes.length);

    // 5. removeSummaryModel removes ONLY userData .gguf weights and leaves bundled runtime intact!
    const modelPath = getSummaryArtifactPath(userDataDir, getSummaryArtifactForPlatform(modelId, platform, arch, testCatalog));
    assert.equal(fs.existsSync(modelPath), true);
    await removeSummaryModel({
      userDataDir,
      platform,
      arch,
      modelId,
      catalog: testCatalog,
      distributionMode: storeDist,
      resourcesPath: resourcesDir,
    });
    assert.equal(fs.existsSync(modelPath), false);
    assert.equal(fs.existsSync(bundledCli), true);
    assert.equal(fs.existsSync(bundledServer), true);

    // 6. Symlinked bundled executable fails closed.
    fs.rmSync(bundledCli);
    fs.symlinkSync(bundledServer, bundledCli);
    const symlinkCache = await checkSummaryRuntimeCache({
      userDataDir,
      platform,
      arch,
      modelId,
      catalog: testCatalog,
      distributionMode: storeDist,
      resourcesPath: resourcesDir,
      verifyChecksum: true,
    });
    assert.equal(symlinkCache.valid, false);
    assert.equal(symlinkCache.errorCode, STORE_BUNDLED_RUNTIME_MISSING);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Parakeet in store mode downloads zero wheels, uses bundled runtime, and leaves bundled runtime intact on remove', async () => {
  const root = makeTempDir('avanevis-dist-parakeet-');
  const userDataDir = path.join(root, 'userData');
  const resourcesDir = path.join(root, 'resources');
  fs.mkdirSync(userDataDir, { recursive: true });
  fs.mkdirSync(resourcesDir, { recursive: true });

  const modelBytes = Buffer.from('onnx-model-weights');
  const vadBytes = Buffer.from('silero-vad-weights');
  const testLock = {
    lockDigest: 'a'.repeat(64),
    python: '3.13',
    model: {
      repository: 'istupakov/parakeet-tdt-0.6b-v2-onnx',
      revision: 'rev1',
      files: [{ path: 'encoder.onnx', sha256: sha256(modelBytes), sizeBytes: modelBytes.length }],
    },
    vad: {
      repository: 'snakers4/silero-vad',
      revision: 'vad1',
      files: [{ path: 'silero_vad.onnx', sha256: sha256(vadBytes), sizeBytes: vadBytes.length }],
    },
    wheels: [
      {
        fileName: 'onnxruntime_gpu-1.23.2-cp313-cp313-win_amd64.whl',
        url: 'https://files.pythonhosted.org/packages/example/onnxruntime_gpu.whl',
        sha256: 'b'.repeat(64),
        sizeBytes: 1234,
        extractedFiles: [{ path: 'onnxruntime/__init__.py', sha256: 'c'.repeat(64), sizeBytes: 10 }],
      },
    ],
  };

  const storeDist = resolveDistributionMode({
    isPackaged: true,
    platform: 'win32',
    env: {},
    processFlags: { windowsStore: true },
    resourcesPath: resourcesDir,
  });

  try {
    // downloadPlan excludes wheels when allowsRuntimeCodeDownload === false
    const storePlan = downloadPlan(testLock, { allowsRuntimeCodeDownload: false });
    assert.equal(storePlan.some((entry) => entry.kind === 'wheel'), false);
    assert.equal(storePlan.length, 2);

    // Missing bundled runtime fails closed
    await assert.rejects(
      () => setupParakeet({
        userDataDir,
        operationId: 'op-missing',
        adapterId: 'win-onnx-cuda',
        device: 'cuda',
        lock: testLock,
        distributionMode: storeDist,
        resourcesPath: resourcesDir,
        downloader: async () => { throw new Error('must not download when bundled runtime missing'); },
        materializeRuntime: async () => { throw new Error('must not extract wheels in store mode'); },
      }),
      (err) => err && err.code === STORE_BUNDLED_RUNTIME_MISSING,
    );

    // Populate bundled Parakeet runtime
    const bundledParakeetDir = path.join(resourcesDir, 'runtimes', 'parakeet');
    const bundledModule = path.join(bundledParakeetDir, 'onnx_asr', '__init__.py');
    writeFile(bundledModule, '# bundled parakeet module\n');

    const downloadedKinds = [];
    let materializeCalls = 0;
    const status = await setupParakeet({
      userDataDir,
      operationId: 'op-store-ok',
      adapterId: 'win-onnx-cuda',
      device: 'cuda',
      lock: testLock,
      distributionMode: storeDist,
      resourcesPath: resourcesDir,
      downloader: async ({ url, destinationPath }) => {
        downloadedKinds.push(url);
        const bytes = url.includes('silero_vad') ? vadBytes : modelBytes;
        writeFile(destinationPath, bytes);
        return { finalUrl: url };
      },
      materializeRuntime: async () => { materializeCalls += 1; },
      probeDevice: async ({ runtimeDir }) => {
        assert.equal(runtimeDir, fs.realpathSync(bundledParakeetDir));
        return { device: 'cuda', deviceAvailable: true };
      },
    });

    assert.equal(materializeCalls, 0);
    assert.equal(downloadedKinds.length, 2);
    assert.equal(downloadedKinds.every((u) => !u.endsWith('.whl')), true);
    assert.equal(status.status, 'ready');
    assert.equal(status.bundledRuntime, true);
    assert.equal(fs.existsSync(path.join(parakeetModelDir(userDataDir, 'rev1'), 'encoder.onnx')), true);

    // Removing Parakeet removes only userData weights and leaves resources/runtimes/parakeet intact
    await removeParakeet({
      userDataDir,
      adapterId: 'win-onnx-cuda',
      device: 'cuda',
      lock: testLock,
      distributionMode: storeDist,
      resourcesPath: resourcesDir,
    });
    assert.equal(fs.existsSync(parakeetModelDir(userDataDir, 'rev1')), false);
    assert.equal(fs.existsSync(bundledModule), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('store-mode validateDiarizationSetup and removeDiarizationSetup preserve bundled llama.cpp runtime readiness', async () => {
  const root = makeTempDir('ava-dist-diarization-');
  try {
    const userDataDir = path.join(root, 'userData');
    const resourcesDir = path.join(root, 'resources');
    const bundledLlamaDir = path.join(resourcesDir, 'runtimes', 'llama-cpp');
    writeFile(path.join(bundledLlamaDir, 'llama-cli.exe'), 'bundled-cli');
    writeFile(path.join(bundledLlamaDir, 'llama-server.exe'), 'bundled-server');

    const storeDist = resolveDistributionMode({
      isPackaged: true,
      platform: 'win32',
      env: {},
      processFlags: { windowsStore: true, mas: false },
      resourcesPath: resourcesDir,
    });

    const validated = await validateDiarizationSetup({
      userDataDir,
      platform: 'win32',
      arch: 'x64',
      env: {},
      distributionMode: storeDist,
      resourcesPath: resourcesDir,
    });
    assert.equal(validated.features.summary.runtimeCache.valid, true);
    assert.equal(validated.features.summary.runtimeCache.bundledRuntime, true);
    assert.ok(validated.summaryLibrary.models.length > 0);
    assert.equal(validated.summaryLibrary.models.every((model) => model.runtimeDownloadBytes === 0), true);

    const removed = await removeDiarizationSetup({
      userDataDir,
      platform: 'win32',
      arch: 'x64',
      env: {},
      distributionMode: storeDist,
      resourcesPath: resourcesDir,
    });
    assert.equal(removed.features.summary.runtimeCache.valid, true);
    assert.equal(removed.features.summary.runtimeCache.bundledRuntime, true);
    assert.equal(removed.summaryLibrary.models.every((model) => model.runtimeDownloadBytes === 0), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('resolveLlamaServerBinary rejects symlinked extract in bundledRuntime mode and falls back past empty extract', () => {
  const root = makeTempDir('ava-dist-llama-server-');
  try {
    const symlinkRuntimeDir = path.join(root, 'symlink-extract-runtime');
    const outsideTargetDir = path.join(root, 'outside-target');
    writeFile(path.join(outsideTargetDir, 'llama-cli.exe'), 'outside-cli');
    writeFile(path.join(outsideTargetDir, 'llama-server.exe'), 'outside-server');
    fs.mkdirSync(symlinkRuntimeDir, { recursive: true });
    fs.symlinkSync(outsideTargetDir, path.join(symlinkRuntimeDir, 'extract'), 'dir');

    const rejected = resolveLlamaServerBinary({
      runtimeDir: symlinkRuntimeDir,
      platform: 'win32',
      fsModule: fs,
      pathModule: path,
      bundledRuntime: true,
    });
    assert.equal(rejected.mode, 'none');
    assert.equal(rejected.executablePath, null);

    const fallbackRuntimeDir = path.join(root, 'empty-extract-runtime');
    fs.mkdirSync(path.join(fallbackRuntimeDir, 'extract'), { recursive: true });
    const rootCliPath = path.join(fallbackRuntimeDir, 'llama-cli.exe');
    const rootServerPath = path.join(fallbackRuntimeDir, 'llama-server.exe');
    writeFile(rootCliPath, 'bundled-cli');
    writeFile(rootServerPath, 'bundled-server');

    const resolved = resolveLlamaServerBinary({
      runtimeDir: fallbackRuntimeDir,
      platform: 'win32',
      fsModule: fs,
      pathModule: path,
      bundledRuntime: true,
    });
    assert.equal(resolved.mode, 'server');
    assert.equal(resolved.executablePath, fs.realpathSync(rootServerPath));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
