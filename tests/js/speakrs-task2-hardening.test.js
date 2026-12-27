const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');

const { makeTempDir } = require('./temp-dir');
const {
  AI_MODEL_CATALOG,
  SPEAKRS_DIARIZATION_MODEL_ID,
  getSpeakrsSetupArtifactsForPlatform,
} = require('../../src/ai-addon-state');
const {
  checkSpeakrsRuntimeCache,
  checkSpeakrsModelCache,
  checkAiAddonSetupStatus,
  getLegacyDiarizationUninstallPaths,
  getSpeakrsModelRevisionDir,
  getSpeakrsOrtRuntimeDir,
  resolveSpeakrsCliPath,
  resolveSpeakrsCliPathForSpawn,
  buildSpeakrsSpawnEnv,
  canStartGuidedDiarization,
  assertSpeakrsOnlyEngine,
  resolveSpawnDiarizationEngine,
  getPackagedSpeakrsCliPreflightError,
  SPEAKRS_PACKAGED_CLI_MISSING_MESSAGE,
} = require('../../src/ai-addon/manifest-store');
const { createPythonRuntime } = require('../../src/main/python-runtime');
const {
  cleanupLegacyDiarizationArtifacts,
  setupDiarizationAddon,
  uninstallSpeakrsLocalState,
} = require('../../src/ai-addon/diarization-setup');
const {
  SPEAKRS_MODEL_PACK_REVISION,
} = require('../../src/ai-addon/speakrs-pack-spec');
const { stageLegalBundle } = require('../../build/prepare-resources');

const MODEL_BYTES = Buffer.from('model-pack-file');
const MODEL_SHA256 = crypto.createHash('sha256').update(MODEL_BYTES).digest('hex');
// The private runtime that versions before driver-only Speakrs left on disk.
const LEGACY_RUNTIME_DLL_NAMES = [
  'onnxruntime.dll',
  'onnxruntime_providers_shared.dll',
  'onnxruntime_providers_cuda.dll',
  'cudart64_12.dll',
  'cufft64_11.dll',
];
// H-7: Linux Speaker ID reads the nvidia-smi driver/GPU reading (the H-6
// Summaries & Chat probe), never the managed CUDA 12 status.
const READY_LINUX_DRIVER = Object.freeze({
  feature: 'summary',
  profile: 'cuda13',
  statusCode: 'ready',
  installed: true,
  deviceAvailable: true,
  runtimeLoadable: true,
  missingLibraries: [],
  matchedProfile: 'cuda13',
  gpuName: 'NVIDIA GeForce RTX 4070',
  driverVersion: '620.85.02',
  computeCapability: '8.9',
  error: null,
});

function createPinnedTestCatalog(modelPath = 'model.bin') {
  const file = {
    path: modelPath,
    fileName: path.posix.basename(modelPath),
    sha256: MODEL_SHA256,
    sizeBytes: MODEL_BYTES.length,
  };
  return {
    version: 1,
    diarization: {
      defaultModelId: SPEAKRS_DIARIZATION_MODEL_ID,
      dependencyArtifacts: AI_MODEL_CATALOG.diarization.dependencyArtifacts,
      models: [
        {
          id: SPEAKRS_DIARIZATION_MODEL_ID,
          engine: 'speakrs',
          tokenRequired: false,
          runtime: {
            type: 'native-cli',
            executableName: 'speakrs-cli',
            modeByPlatform: { 'win32-x64': 'cuda' },
          },
          packRevision: SPEAKRS_MODEL_PACK_REVISION,
          packArtifacts: {
            'win32-x64': [{
              id: 'speakrs-model-pack-test',
              kind: 'model-pack',
              transport: 'files',
              sizeBytes: MODEL_BYTES.length,
              requiredFiles: [file],
              files: [{ ...file, downloadUrl: 'https://huggingface.co/example/models/resolve/pinned/model.bin' }],
            }],
          },
        },
      ],
    },
    summary: AI_MODEL_CATALOG.summary,
  };
}

function setupTestSpeakrs({ userDataDir, catalog, ...options }) {
  const cliPath = getTestCliPath(userDataDir);
  fs.mkdirSync(path.dirname(cliPath), { recursive: true });
  fs.writeFileSync(cliPath, 'cli');
  return setupDiarizationAddon({
    userDataDir,
    platform: 'win32',
    arch: 'x64',
    engine: 'speakrs',
    catalog,
    env: { SPEAKRS_CLI_PATH: cliPath },
    downloader: async ({ destinationPath }) => fs.writeFileSync(destinationPath, MODEL_BYTES),
    runtimeValidator: async ({ requiredDevice }) => ({ status: 'ready', device: requiredDevice }),
    ...options,
  });
}

function getTestCliPath(userDataDir) {
  return path.join(userDataDir, 'dev-bin', 'speakrs-cli.exe');
}

function getInstalledModelPath(userDataDir, modelPath = 'model.bin') {
  const manifest = JSON.parse(fs.readFileSync(path.join(userDataDir, 'ai-addons', 'manifest.json'), 'utf8'));
  const { speakrsInstallId } = manifest.features.diarization;
  assert.match(speakrsInstallId, /^[a-f0-9]{32}$/);
  return path.join(
    getSpeakrsModelRevisionDir(userDataDir, SPEAKRS_MODEL_PACK_REVISION),
    speakrsInstallId,
    ...modelPath.split('/'),
  );
}

async function installValidTestSetup(userDataDir, catalog, emitProgress) {
  const status = await setupTestSpeakrs({ userDataDir, catalog, emitProgress });
  assert.equal(
    status.features.diarization.status,
    'ready',
    `diarization status was '${status.features.diarization.status}'`
    + ` (error: ${status.features.diarization.error || 'none reported'})`,
  );
}

test('a set-up that fails keeps the recorded speaker files, also when they are damaged, and deletes what stopped tries left', async (t) => {
  const userDataDir = fs.realpathSync(makeTempDir('speakrs-keep-'));
  t.after(() => fs.rmSync(userDataDir, { recursive: true, force: true }));
  const catalog = createPinnedTestCatalog();
  await installValidTestSetup(userDataDir, catalog);
  const installed = getInstalledModelPath(userDataDir);
  fs.writeFileSync(installed, 'damaged');
  const revisionDir = path.dirname(path.dirname(installed));
  const leftovers = [path.join(revisionDir, 'a'.repeat(32)), path.join(revisionDir, `${'b'.repeat(32)}.install`)];
  for (const dir of leftovers) fs.mkdirSync(dir);
  await assert.rejects(
    setupTestSpeakrs({ userDataDir, catalog, downloader: async () => { throw new Error('no connection'); } }), /no connection/,
  );
  assert.equal(fs.readFileSync(installed, 'utf8'), 'damaged');
  assert.deepEqual(fs.readdirSync(revisionDir), [path.basename(path.dirname(installed))]);
});

test('packaged Speakrs CLI resolution accepts only Resources/bin', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'speakrs-cli-'));
  try {
    const resourcesPath = path.join(root, 'Resources');
    const bundled = path.join(resourcesPath, 'bin', 'speakrs-cli.exe');
    const override = path.join(root, 'override', 'speakrs-cli.exe');
    const development = path.join(root, 'native', 'speakrs-cli', 'target', 'release', 'speakrs-cli.exe');
    const pathCandidate = path.join(root, 'path-bin', 'speakrs-cli.exe');
    for (const candidate of [bundled, override, development, pathCandidate]) {
      fs.mkdirSync(path.dirname(candidate), { recursive: true });
      fs.writeFileSync(candidate, 'cli');
    }

    assert.equal(resolveSpeakrsCliPath({
      platform: 'win32',
      env: {
        AVANEVIS_PACKAGED: '1',
        SPEAKRS_CLI_PATH: override,
        PATH: path.dirname(pathCandidate),
      },
      resourcesPath,
      projectRoot: root,
    }), bundled);
    fs.rmSync(bundled);
    assert.equal(resolveSpeakrsCliPath({
      platform: 'win32',
      env: {
        AVANEVIS_PACKAGED: '1',
        SPEAKRS_CLI_PATH: override,
        PATH: path.dirname(pathCandidate),
      },
      resourcesPath,
      projectRoot: root,
    }), null);
    assert.equal(resolveSpeakrsCliPath({
      platform: 'win32',
      env: { SPEAKRS_CLI_PATH: override, PATH: path.dirname(pathCandidate) },
      resourcesPath: null,
      projectRoot: root,
    }), override);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('packaged buildSpeakrsSpawnEnv pins Resources/bin and ignores decoys', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'speakrs-spawn-cli-'));
  try {
    const resourcesPath = path.join(root, 'Resources');
    const bundled = path.join(resourcesPath, 'bin', 'speakrs-cli.exe');
    const offBundleNative = path.join(root, 'override', 'speakrs-cli.exe');
    const pythonWrapper = path.join(root, 'override', 'speakrs-cli.py');
    const pathCandidate = path.join(root, 'path-bin', 'speakrs-cli.exe');
    const userDataDir = path.join(root, 'userData');
    for (const candidate of [bundled, offBundleNative, pythonWrapper, pathCandidate]) {
      fs.mkdirSync(path.dirname(candidate), { recursive: true });
      fs.writeFileSync(candidate, 'decoy');
    }

    const packagedEnv = {
      AVANEVIS_PACKAGED: '1',
      SPEAKRS_CLI_PATH: offBundleNative,
      SPEAKRS_EXCLUSIVE: '0',
      PATH: path.dirname(pathCandidate),
    };
    const spawned = buildSpeakrsSpawnEnv({
      userDataDir,
      requiredDevice: 'cuda',
      platform: 'win32',
      arch: 'x64',
      env: packagedEnv,
      resourcesPath,
      projectRoot: root,
      cliPath: offBundleNative,
      extra: {
        PATH: packagedEnv.PATH,
        SPEAKRS_CLI_PATH: pythonWrapper,
      },
    });

    assert.equal(spawned.SPEAKRS_CLI_PATH, bundled);
    assert.equal(path.basename(spawned.SPEAKRS_CLI_PATH), 'speakrs-cli.exe');
    assert.equal(spawned.SPEAKRS_CLI_PATH.toLowerCase().endsWith('.py'), false);
    assert.notEqual(spawned.SPEAKRS_CLI_PATH, offBundleNative);
    assert.notEqual(spawned.SPEAKRS_CLI_PATH, pythonWrapper);
    assert.notEqual(spawned.SPEAKRS_CLI_PATH, pathCandidate);
    assert.equal(resolveSpeakrsCliPathForSpawn({
      platform: 'win32',
      env: packagedEnv,
      resourcesPath,
      projectRoot: root,
    }), bundled);
    assert.equal(spawned.SPEAKRS_EXCLUSIVE, '1');
    assert.equal(spawned.AVANEVIS_PACKAGED, '1');
    assert.equal(spawned.SPEAKRS_MODE, 'cuda');
    assert.equal(spawned.ORT_DYLIB_PATH, undefined);
    assert.equal(spawned.PATH, path.dirname(pathCandidate));

    const pyDecoyEnv = buildSpeakrsSpawnEnv({
      userDataDir,
      requiredDevice: 'cuda',
      platform: 'win32',
      env: {
        AVANEVIS_PACKAGED: '1',
        SPEAKRS_CLI_PATH: pythonWrapper,
        PATH: path.dirname(pathCandidate),
      },
      resourcesPath,
      projectRoot: root,
      cliPath: pythonWrapper,
    });
    assert.equal(pyDecoyEnv.SPEAKRS_CLI_PATH, bundled);

    fs.rmSync(bundled);
    const missingBundled = buildSpeakrsSpawnEnv({
      userDataDir,
      requiredDevice: 'cuda',
      platform: 'win32',
      env: packagedEnv,
      resourcesPath,
      projectRoot: root,
      cliPath: offBundleNative,
      extra: { SPEAKRS_CLI_PATH: offBundleNative, PATH: packagedEnv.PATH },
    });
    assert.equal(missingBundled.SPEAKRS_CLI_PATH, bundled);
    assert.notEqual(missingBundled.SPEAKRS_CLI_PATH, offBundleNative);
    assert.equal(resolveSpeakrsCliPath({
      platform: 'win32',
      env: packagedEnv,
      resourcesPath,
      projectRoot: root,
    }), null);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Windows native Speakrs leaves the legacy private runtime off the loader path', () => {
  const userDataDir = path.join(os.tmpdir(), 'avanevis-speakrs-windows');
  const currentPath = 'C:\\Windows\\System32';
  const spawned = buildSpeakrsSpawnEnv({
    userDataDir, platform: 'win32', arch: 'x64', requiredDevice: 'cuda',
    extra: { PATH: currentPath },
    env: { ORT_DYLIB_PATH: 'untrusted-onnxruntime.dll' },
  });
  assert.equal(spawned.PATH, currentPath);
  assert.equal(spawned.ORT_DYLIB_PATH, undefined);
});

test('packaged buildPythonEnv enforces packaged isolation after caller overrides', () => {
  const previousDescriptor = Object.getOwnPropertyDescriptor(process, 'resourcesPath');
  Object.defineProperty(process, 'resourcesPath', {
    value: path.join(os.tmpdir(), 'avanevis-resources'),
    configurable: true,
    enumerable: true,
    writable: true,
  });
  const previousPackaged = process.env.AVANEVIS_PACKAGED;
  delete process.env.AVANEVIS_PACKAGED;
  try {
    const packagedRuntime = createPythonRuntime({
      app: { isPackaged: true },
      spawn: () => new EventEmitter(),
      path,
      fs,
      dirname: path.join(__dirname, '..', '..', 'src'),
    });
    const packagedEnv = packagedRuntime.buildPythonEnv({
      AVANEVIS_PACKAGED: '0',
      PYTHONDONTWRITEBYTECODE: '0',
      FOO: 'bar',
    });
    assert.equal(packagedEnv.AVANEVIS_PACKAGED, '1');
    assert.equal(packagedEnv.PYTHONDONTWRITEBYTECODE, '1');
    assert.equal(packagedEnv.FOO, 'bar');
    assert.equal(packagedEnv.PYTHONNOUSERSITE, '1');

    const devRuntime = createPythonRuntime({
      app: { isPackaged: false },
      spawn: () => new EventEmitter(),
      path,
      fs,
      dirname: path.join(__dirname, '..', '..', 'src'),
    });
    const callerOverride = devRuntime.buildPythonEnv({ AVANEVIS_PACKAGED: '0' });
    assert.equal(callerOverride.AVANEVIS_PACKAGED, '0');
    const inheritedDev = devRuntime.buildPythonEnv({});
    assert.equal(inheritedDev.AVANEVIS_PACKAGED, undefined);
  } finally {
    if (previousDescriptor) {
      Object.defineProperty(process, 'resourcesPath', previousDescriptor);
    } else {
      delete process.resourcesPath;
    }
    if (previousPackaged === undefined) {
      delete process.env.AVANEVIS_PACKAGED;
    } else {
      process.env.AVANEVIS_PACKAGED = previousPackaged;
    }
  }
});

test('buildPythonEnv unsets explicit undefined keys after merging process.env', () => {
  const previousHome = process.env.HF_HOME;
  const previousHub = process.env.HF_HUB_CACHE;
  process.env.HF_HOME = path.join(os.tmpdir(), 'hostile-hf-home');
  process.env.HF_HUB_CACHE = path.join(os.tmpdir(), 'hostile-hf-hub');
  try {
    const runtime = createPythonRuntime({
      app: { isPackaged: false },
      spawn: () => new EventEmitter(),
      path,
      fs,
      dirname: path.join(__dirname, '..', '..', 'src'),
    });
    const merged = runtime.buildPythonEnv({
      HF_HOME: undefined,
      HF_HUB_CACHE: undefined,
      SPEAKRS_MODE: 'cuda',
    });
    assert.equal(Object.prototype.hasOwnProperty.call(merged, 'HF_HOME'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(merged, 'HF_HUB_CACHE'), false);
    assert.equal(merged.SPEAKRS_MODE, 'cuda');
  } finally {
    if (previousHome === undefined) {
      delete process.env.HF_HOME;
    } else {
      process.env.HF_HOME = previousHome;
    }
    if (previousHub === undefined) {
      delete process.env.HF_HUB_CACHE;
    } else {
      process.env.HF_HUB_CACHE = previousHub;
    }
  }
});

test('Speakrs-only spawn dispatch rejects non-speakrs engines', () => {
  assert.equal(resolveSpawnDiarizationEngine('pyannote', { AVANEVIS_DIARIZATION_ENGINE: 'speakrs' }), 'speakrs');
  assert.equal(resolveSpawnDiarizationEngine('speakrs', { AVANEVIS_DIARIZATION_ENGINE: 'pyannote' }), 'speakrs');
  assert.equal(resolveSpawnDiarizationEngine('pyannote', {}), null);
  assert.throws(
    () => assertSpeakrsOnlyEngine('pyannote'),
    (error) => error && error.code === 'UNKNOWN_DIARIZATION_ENGINE',
  );
  assert.equal(assertSpeakrsOnlyEngine('speakrs'), 'speakrs');
  assert.equal(resolveSpawnDiarizationEngine('speakrs', {}), 'speakrs');
  assert.equal(canStartGuidedDiarization({
    status: 'ready',
    setupComplete: true,
    engine: 'speakrs',
  }), true);
});

test('Speakrs setup progress never exposes URLs tokens or filesystem paths', async () => {
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'speakrs-progress-'));
  const events = [];
  try {
    await installValidTestSetup(userDataDir, createPinnedTestCatalog(), (event) => events.push(event));
    const serialized = JSON.stringify(events);
    assert.equal(serialized.includes('https://'), false);
    assert.equal(serialized.includes(userDataDir), false);
    assert.equal(serialized.includes('hf_secret'), false);
    assert.equal(serialized.includes('model.bin'), false);
  } finally {
    fs.rmSync(userDataDir, { recursive: true, force: true });
  }
});

test('prepared legal resources include nested Speakrs model-pack notices', () => {
  const destinationDir = fs.mkdtempSync(path.join(os.tmpdir(), 'speakrs-legal-stage-'));
  try {
    stageLegalBundle(destinationDir);
    assert.equal(
      fs.existsSync(path.join(destinationDir, 'speakrs-model-pack', 'ATTRIBUTION.md')),
      true,
    );
    assert.equal(
      fs.existsSync(path.join(destinationDir, 'speakrs-model-pack', 'LICENSES', 'CC-BY-4.0.txt')),
      true,
    );
  } finally {
    fs.rmSync(destinationDir, { recursive: true, force: true });
  }
});

test('Speakrs install and validation preserve nested CoreML-style bundle paths', async () => {
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'speakrs-nested-model-'));
  const modelPath = 'speaker.mlmodelc/weights/weight.bin';
  const catalog = createPinnedTestCatalog(modelPath);
  try {
    await installValidTestSetup(userDataDir, catalog);
    assert.deepEqual(fs.readFileSync(getInstalledModelPath(userDataDir, modelPath)), MODEL_BYTES);
    assert.equal((await checkSpeakrsModelCache({
      userDataDir,
      platform: 'win32',
      arch: 'x64',
      catalog,
      verifyChecksum: true,
    })).valid, true);
  } finally {
    fs.rmSync(userDataDir, { recursive: true, force: true });
  }
});

test('Speakrs install rejects unsafe required-file paths before downloading', async () => {
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'speakrs-unsafe-model-'));
  let downloads = 0;
  try {
    await assert.rejects(setupTestSpeakrs({
      userDataDir,
      catalog: createPinnedTestCatalog('../escape.bin'),
      downloader: async () => {
        downloads += 1;
      },
    }), /Unsafe Speakrs model-pack path/);
    assert.equal(downloads, 0);
    assert.equal(fs.existsSync(path.join(userDataDir, 'escape.bin')), false);
  } finally {
    fs.rmSync(userDataDir, { recursive: true, force: true });
  }
});

test('Windows native runtime ignores the legacy private DLL tree', async () => {
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'speakrs-runtime-'));
  const artifact = getSpeakrsSetupArtifactsForPlatform('win32', 'x64');
  const runtimeDir = getSpeakrsOrtRuntimeDir(userDataDir);
  try {
    fs.mkdirSync(runtimeDir, { recursive: true });
    const files = {};
    for (const fileName of LEGACY_RUNTIME_DLL_NAMES) {
      const contents = Buffer.from(`MZ-production-${fileName}`);
      fs.writeFileSync(path.join(runtimeDir, fileName), contents);
      files[fileName] = {
        sizeBytes: contents.length,
        sha256: crypto.createHash('sha256').update(contents).digest('hex'),
      };
    }
    fs.writeFileSync(path.join(runtimeDir, 'install.json'), JSON.stringify({
      artifacts: artifact.runtimeArtifacts.map((entry) => ({ id: entry.id, sha256: entry.sha256 })),
      files,
    }));

    const fullHash = await checkSpeakrsRuntimeCache({
      userDataDir,
      platform: 'win32',
      arch: 'x64',
      verifyChecksum: true,
    });
    assert.equal(fullHash.valid, true);
    assert.equal(fullHash.skipped, true);

    const passive = await checkSpeakrsRuntimeCache({
      userDataDir,
      platform: 'win32',
      arch: 'x64',
      verifyChecksum: false,
    });
    assert.equal(passive.valid, true);
    assert.equal(passive.skipped, true);
  } finally {
    fs.rmSync(userDataDir, { recursive: true, force: true });
  }
});

test('native Speakrs storage estimates exclude unused legacy runtime artifacts', async () => {
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'speakrs-native-footprint-'));
  try {
    for (const [platform, arch] of [['win32', 'x64'], ['linux', 'x64'], ['darwin', 'arm64']]) {
      const artifact = getSpeakrsSetupArtifactsForPlatform(platform, arch);
      const expected = artifact.modelFiles.reduce((total, file) => total + file.sizeBytes, 0);
      const status = await checkAiAddonSetupStatus({ userDataDir, platform, arch });
      const storage = status.features.diarization.storage;
      assert.equal(storage.estimatedInstalledBytes, expected, platform);
      assert.equal(storage.estimatedDownloadBytes, expected, platform);
      assert.deepEqual(storage.runtimeFamilies, [], platform);
    }

    const legacyCatalog = createPinnedTestCatalog();
    const [legacyPack] = legacyCatalog.diarization.models[0].packArtifacts['win32-x64'];
    legacyPack.transport = 'archive';
    legacyCatalog.diarization.models[0].packArtifacts['win32-x64'].push({
      id: 'speakrs-runtime-test', kind: 'ort-archive', fileName: 'speakrs-runtime-test.zip', sizeBytes: 18,
    });
    const legacy = getSpeakrsSetupArtifactsForPlatform('win32', 'x64', legacyCatalog);
    const status = await checkAiAddonSetupStatus({ userDataDir, platform: 'win32', arch: 'x64', catalog: legacyCatalog });
    const expected = [...legacy.modelFiles, ...legacy.runtimeArtifacts]
      .reduce((total, file) => total + file.sizeBytes, 0);
    assert.equal(status.features.diarization.storage.estimatedInstalledBytes, expected);
    assert.equal(status.features.diarization.storage.estimatedDownloadBytes, expected);
    assert.deepEqual(status.features.diarization.storage.runtimeFamilies, ['speakrs-ort']);
  } finally {
    fs.rmSync(userDataDir, { recursive: true, force: true });
  }
});

test('forged model-pack metadata cannot pass Speakrs compute admission', async () => {
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'speakrs-forged-model-pack-'));
  const catalog = createPinnedTestCatalog();
  const cliPath = getTestCliPath(userDataDir);
  try {
    await installValidTestSetup(userDataDir, catalog);
    const target = getInstalledModelPath(userDataDir);
    const original = fs.readFileSync(target);
    const forged = Buffer.alloc(original.length, 0x41);
    fs.writeFileSync(target, forged);
    fs.writeFileSync(path.join(path.dirname(target), 'install.json'), `${JSON.stringify({
      files: {
        'model.bin': {
          sizeBytes: forged.length,
          sha256: crypto.createHash('sha256').update(forged).digest('hex'),
        },
      },
    }, null, 2)}\n`);

    const passive = await checkAiAddonSetupStatus({
      userDataDir,
      platform: 'win32',
      arch: 'x64',
      catalog,
      env: { SPEAKRS_CLI_PATH: cliPath },
    });
    assert.equal(passive.features.diarization.status, 'ready');

    const admission = await checkAiAddonSetupStatus({
      userDataDir,
      platform: 'win32',
      arch: 'x64',
      catalog,
      env: { SPEAKRS_CLI_PATH: cliPath },
      computeAdmission: true,
    });
    assert.equal(admission.features.diarization.status, 'error');
    assert.equal(admission.features.diarization.setupComplete, false);
    assert.equal(admission.features.diarization.packCache.checksumStatus, 'mismatch');
    assert.match(admission.features.diarization.packCache.reason, /pinned checksum/);
    assert.match(admission.features.diarization.error, /checksum does not match the pinned checksum/i);
  } finally {
    fs.rmSync(userDataDir, { recursive: true, force: true });
  }
});

test('Speakrs model checksum is rechecked when content changes with the same size and mtime', async () => {
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'speakrs-model-ctime-'));
  const catalog = createPinnedTestCatalog();
  try {
    await installValidTestSetup(userDataDir, catalog);
    const target = getInstalledModelPath(userDataDir);
    let ctime = 1;
    const fsModule = Object.create(fs);
    fsModule.statSync = (filePath, ...args) => {
      const stat = fs.statSync(filePath, ...args);
      if (filePath === target) {
        Object.defineProperty(stat, 'mtimeMs', { value: 1234 });
        Object.defineProperty(stat, 'ctimeMs', { value: ctime });
      }
      return stat;
    };
    const options = { userDataDir, platform: 'win32', arch: 'x64', catalog, fsModule, verifyChecksum: true, verifyChecksumIfChanged: true };
    assert.equal((await checkSpeakrsModelCache(options)).valid, true);
    fs.writeFileSync(target, Buffer.alloc(MODEL_BYTES.length, 0x41));
    ctime += 1;
    const changed = await checkSpeakrsModelCache(options);
    assert.equal(changed.valid, false);
    assert.equal(changed.checksumStatus, 'mismatch');
  } finally {
    fs.rmSync(userDataDir, { recursive: true, force: true });
  }
});

test('Speakrs compute admission needs a new setup when a legacy manifest listed Pyannote', async () => {
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-speakrs-legacy-engine-'));
  const catalog = createPinnedTestCatalog();
  try {
    await installValidTestSetup(userDataDir, catalog);
    const manifestPath = path.join(userDataDir, 'ai-addons', 'manifest.json');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    manifest.features.diarization = {
      ...manifest.features.diarization,
      engine: 'pyannote',
      modelId: 'pyannote/speaker-diarization-community-1',
    };
    fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);

    const status = await checkAiAddonSetupStatus({
      userDataDir,
      platform: 'win32',
      arch: 'x64',
      catalog,
      computeAdmission: true,
    });
    assert.equal(status.features.diarization.engine, 'speakrs');
    assert.equal(status.features.diarization.status, 'notConfigured');
  } finally {
    fs.rmSync(userDataDir, { recursive: true, force: true });
  }
});

test('Windows native direct-file setup does not require a legacy private runtime', async () => {
  const catalog = JSON.parse(JSON.stringify(AI_MODEL_CATALOG));
  const speakrs = catalog.diarization.models.find((model) => model.id === SPEAKRS_DIARIZATION_MODEL_ID);
  speakrs.packArtifacts['win32-x64'] = speakrs.packArtifacts['win32-x64']
    .filter((entry) => entry.kind === 'model-pack');
  const result = await checkSpeakrsRuntimeCache({
    userDataDir: makeTempDir('speakrs-no-runtime-'),
    platform: 'win32',
    arch: 'x64',
    catalog,
  });
  assert.equal(result.supported, true);
  assert.equal(result.valid, true);
  assert.equal(result.skipped, true);
  fs.rmSync(path.dirname(result.runtimeDir), { recursive: true, force: true });
});

test('cancellation before the Speakrs models are in place does not mark ready', async () => {
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'speakrs-before-commit-cancel-'));
  try {
    const status = await setupTestSpeakrs({
      userDataDir,
      catalog: createPinnedTestCatalog(),
      downloader: async ({ destinationPath }) => {
        fs.writeFileSync(destinationPath, MODEL_BYTES);
        const error = new Error('Speaker Identification setup was cancelled.');
        error.name = 'AbortError';
        error.code = 'AI_ADDON_SETUP_CANCELLED';
        throw error;
      },
    });

    assert.equal(status.features.diarization.status, 'notConfigured');
    assert.equal(status.features.diarization.setupComplete, false);
    assert.deepEqual(fs.readdirSync(getSpeakrsModelRevisionDir(userDataDir, SPEAKRS_MODEL_PACK_REVISION)), []);
  } finally {
    fs.rmSync(userDataDir, { recursive: true, force: true });
  }
});

test('legacy diarization cleanup roots are exact and exclude Speakrs and recordings paths', () => {
  const userDataDir = path.join('C:', 'Users', 'tester', 'AvaNevis');
  assert.deepEqual(getLegacyDiarizationUninstallPaths(userDataDir), [
    path.join(userDataDir, 'ai-addons', 'dependencies', 'diarization'),
    path.join(userDataDir, 'ai-addons', 'models', 'diarization', 'hub'),
    path.join(userDataDir, 'ai-addons', 'models', 'diarization', 'xet'),
    path.join(userDataDir, 'ai-addons', 'models', 'diarization', '.locks'),
    path.join(userDataDir, 'ai-addons', 'tokens', 'diarization-huggingface-token.bin'),
  ]);
  assert.equal(
    getLegacyDiarizationUninstallPaths(userDataDir).some((entry) => entry.includes('speakrs')),
    false,
  );
});

test('legacy diarization cleanup removes obsolete dependency, cache, and token files safely without touching Speakrs or recordings', async () => {
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'legacy-diarization-cleanup-'));
  const speakrsFile = path.join(userDataDir, 'ai-addons', 'models', 'diarization', 'speakrs', 'keep.bin');
  const recordingFile = path.join(userDataDir, 'recordings', 'meeting_1.md');
  const tokenPath = path.join(userDataDir, 'ai-addons', 'tokens', 'diarization-huggingface-token.bin');
  const depDir = path.join(userDataDir, 'ai-addons', 'dependencies', 'diarization', 'legacy');
  const hubDir = path.join(userDataDir, 'ai-addons', 'models', 'diarization', 'hub');
  try {
    fs.mkdirSync(path.dirname(speakrsFile), { recursive: true });
    fs.writeFileSync(speakrsFile, 'keep');
    fs.mkdirSync(path.dirname(recordingFile), { recursive: true });
    fs.writeFileSync(recordingFile, '# transcript');
    fs.mkdirSync(path.dirname(tokenPath), { recursive: true });
    fs.writeFileSync(tokenPath, Buffer.from('encrypted:legacy'));
    fs.mkdirSync(depDir, { recursive: true });
    fs.writeFileSync(path.join(depDir, 'old.pyd'), 'legacy');
    fs.mkdirSync(hubDir, { recursive: true });

    const result = await cleanupLegacyDiarizationArtifacts({ userDataDir });
    assert.equal(result.errors.length, 0);
    assert.equal(fs.existsSync(tokenPath), false);
    assert.equal(fs.existsSync(path.join(userDataDir, 'ai-addons', 'dependencies', 'diarization')), false);
    assert.equal(fs.existsSync(hubDir), false);
    assert.equal(fs.existsSync(speakrsFile), true);
    assert.equal(fs.existsSync(recordingFile), true);
  } finally {
    fs.rmSync(userDataDir, { recursive: true, force: true });
  }
});

test('uninstalling Speakrs never reaches shared CUDA, Whisper, or bundled CLI roots', async () => {
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'speakrs-exact-delete-'));
  const sharedFiles = [
    path.join(userDataDir, 'Python', 'site-packages', 'nvidia', 'cublas', 'bin', 'cublas64_12.dll'),
    path.join(userDataDir, '.cache', 'huggingface', 'hub', 'models--Systran--faster-whisper-small', 'model.bin'),
    path.join(userDataDir, 'Resources', 'bin', 'speakrs-cli.exe'),
  ];
  try {
    for (const filePath of sharedFiles) {
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      fs.writeFileSync(filePath, 'keep');
    }
    fs.mkdirSync(getSpeakrsOrtRuntimeDir(userDataDir), { recursive: true });
    fs.mkdirSync(path.dirname(getSpeakrsModelRevisionDir(userDataDir)), { recursive: true });
    await uninstallSpeakrsLocalState({ userDataDir });
    assert.ok(sharedFiles.every((filePath) => fs.existsSync(filePath)));
  } finally {
    fs.rmSync(userDataDir, { recursive: true, force: true });
  }
});

test('legacy diarization cleanup records real-filesystem deletion errors without throwing', async () => {
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'legacy-cleanup-error-'));
  const depRoot = path.join(userDataDir, 'ai-addons', 'dependencies', 'diarization');
  const failingFs = {
    ...fs,
    promises: {
      ...fs.promises,
      rm(targetPath, options) {
        if (path.resolve(targetPath) === path.resolve(depRoot)) {
          return Promise.reject(new Error('simulated locked directory'));
        }
        return fs.promises.rm(targetPath, options);
      },
    },
  };
  try {
    fs.mkdirSync(depRoot, { recursive: true });
    const result = await cleanupLegacyDiarizationArtifacts({ userDataDir, fsModule: failingFs });
    assert.equal(result.errors.length, 1);
    assert.match(result.errors[0].message, /simulated locked directory/);
    assert.equal(fs.existsSync(depRoot), true);
  } finally {
    fs.rmSync(userDataDir, { recursive: true, force: true });
  }
});

test('legacy diarization cleanup refuses symlinked intermediate ancestor directories without deleting outside files', async (t) => {
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'legacy-cleanup-ancestor-symlink-'));
  const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'legacy-cleanup-outside-'));
  const outsideTarget = path.join(outsideDir, 'diarization', 'keep.txt');
  const dependenciesLink = path.join(userDataDir, 'ai-addons', 'dependencies');
  try {
    fs.mkdirSync(path.dirname(outsideTarget), { recursive: true });
    fs.writeFileSync(outsideTarget, 'keep');
    fs.mkdirSync(path.dirname(dependenciesLink), { recursive: true });
    try {
      fs.symlinkSync(outsideDir, dependenciesLink, 'dir');
    } catch (_error) {
      t.skip('Symlink ancestor hardening test requires directory symlink support.');
      return;
    }
    const result = await cleanupLegacyDiarizationArtifacts({ userDataDir });
    assert.equal(result.errors.length, 1);
    assert.match(result.errors[0].message, /symlinked/i);
    assert.equal(fs.existsSync(outsideTarget), true);
  } finally {
    fs.rmSync(userDataDir, { recursive: true, force: true });
    fs.rmSync(outsideDir, { recursive: true, force: true });
  }
});

test('Speakrs uninstall unlinks a replaced root without following the symlink', async (t) => {
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'speakrs-symlink-delete-'));
  const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'speakrs-outside-target-'));
  const speakrsRoot = path.join(userDataDir, 'ai-addons', 'models', 'diarization', 'speakrs');
  const outsideFile = path.join(outsideDir, 'keep.bin');
  try {
    fs.mkdirSync(path.dirname(speakrsRoot), { recursive: true });
    fs.writeFileSync(outsideFile, 'keep');
    try {
      fs.symlinkSync(outsideDir, speakrsRoot, 'dir');
    } catch (_error) {
      t.skip('Symlink path hardening test requires directory symlink support.');
      return;
    }
    await uninstallSpeakrsLocalState({ userDataDir });
    assert.equal(fs.existsSync(speakrsRoot), false);
    assert.equal(fs.existsSync(outsideFile), true);
  } finally {
    fs.rmSync(userDataDir, { recursive: true, force: true });
    fs.rmSync(outsideDir, { recursive: true, force: true });
  }
});

test('engine uninstall uses awaited fs.promises.rm on real trees', async () => {
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'speakrs-async-rm-'));
  const speakrsRoot = path.join(userDataDir, 'ai-addons', 'models', 'diarization', 'speakrs');
  const nested = path.join(speakrsRoot, 'rev', 'weights.bin');
  const originalRm = fs.promises.rm;
  const rmCalls = [];
  fs.promises.rm = async (targetPath, options) => {
    rmCalls.push({ targetPath, options });
    return originalRm.call(fs.promises, targetPath, options);
  };
  try {
    fs.mkdirSync(path.dirname(nested), { recursive: true });
    fs.writeFileSync(nested, Buffer.alloc(64 * 1024, 7));
    await uninstallSpeakrsLocalState({ userDataDir });
    assert.equal(fs.existsSync(speakrsRoot), false);
    assert.ok(rmCalls.some((call) => path.resolve(call.targetPath) === path.resolve(speakrsRoot)));
    assert.equal(rmCalls[0].options.recursive, true);
  } finally {
    fs.promises.rm = originalRm;
    fs.rmSync(userDataDir, { recursive: true, force: true });
  }
});

test('packaged missing Speakrs CLI preflight is a reinstall error, not a Python traceback', () => {
  const error = getPackagedSpeakrsCliPreflightError({
    engine: 'speakrs',
    env: { AVANEVIS_PACKAGED: '1' },
    platform: 'win32',
    resourcesPath: path.join(os.tmpdir(), 'avanevis-empty-resources'),
    fsModule: { existsSync: () => false },
  });
  assert.ok(error);
  assert.equal(error.code, 'SPEAKRS_PACKAGED_CLI_MISSING');
  assert.equal(error.message, SPEAKRS_PACKAGED_CLI_MISSING_MESSAGE);
  assert.doesNotMatch(error.message, /FileNotFoundError|traceback|re-run speaker setup/i);
  assert.equal(getPackagedSpeakrsCliPreflightError({
    engine: 'pyannote',
    env: { AVANEVIS_PACKAGED: '1' },
    platform: 'win32',
    resourcesPath: path.join(os.tmpdir(), 'avanevis-empty-resources'),
    fsModule: { existsSync: () => false },
  }), null);
  assert.equal(getPackagedSpeakrsCliPreflightError({
    engine: 'speakrs',
    env: {},
    platform: 'win32',
    resourcesPath: path.join(os.tmpdir(), 'avanevis-empty-resources'),
    fsModule: { existsSync: () => false },
  }), null);
});

test('Linux Speakrs spawn env is CUDA-only, driver-only and clears LD_LIBRARY_PATH', () => {
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-linux-speakrs-env-'));
  try {
    // A leftover managed CUDA 12 tree and legacy ORT directory must not reach
    // speakrs-cli: it dlopens only the driver's libcuda.so.1 (H-7).
    const runtimeDir = getSpeakrsOrtRuntimeDir(userDataDir);
    const cublasDir = path.join(userDataDir, 'ai-addons', 'cuda', 'python', 'nvidia', 'cublas', 'lib');
    fs.mkdirSync(runtimeDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(cublasDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(runtimeDir, 'libonnxruntime.so.1.27.1'), 'so');
    fs.writeFileSync(path.join(cublasDir, 'libcublas.so.12'), 'so');

    const env = buildSpeakrsSpawnEnv({
      userDataDir,
      extra: {
        LD_LIBRARY_PATH: '/tmp/hostile-libs',
        SPEAKRS_MODE: 'cpu',
        HF_TOKEN: 'should-clear',
        HUGGINGFACE_HUB_TOKEN: 'should-clear',
      },
      env: {
        PATH: '/usr/bin',
        HOME: '/home/test',
        SPEAKRS_MODE: 'cpu',
        LD_LIBRARY_PATH: '/tmp/ambient',
        LD_PRELOAD: '/tmp/ambient-injection.so',
        SPEAKRS_CUDA_FORCE_PTX_JIT: '1',
        SPEAKRS_CUDA_TUNE_FILE: '/tmp/ambient-tuning',
        HF_HUB_CACHE: '/tmp/hf',
      },
      platform: 'linux',
      arch: 'x64',
    });

    assert.equal(env.SPEAKRS_MODE, 'cuda');
    assert.equal(env.HF_TOKEN, undefined);
    assert.equal(env.HUGGINGFACE_HUB_TOKEN, undefined);
    assert.equal(env.HF_HUB_CACHE, undefined);
    // Present with an undefined value so the merge over process.env unsets it.
    assert.ok(Object.prototype.hasOwnProperty.call(env, 'LD_LIBRARY_PATH'));
    assert.equal(env.LD_LIBRARY_PATH, undefined);
    assert.equal(env.LD_PRELOAD, undefined);
    assert.equal(env.SPEAKRS_CUDA_FORCE_PTX_JIT, undefined);
    assert.equal(env.SPEAKRS_CUDA_TUNE_FILE, os.devNull);
    assert.equal(env.ORT_DYLIB_PATH, undefined);
  } finally {
    fs.rmSync(userDataDir, { recursive: true, force: true });
  }
});

test('Linux Speakrs setup stays unsupported without a ready NVIDIA driver reading', async () => {
  for (const { summaryCudaStatus, reason } of [
    { summaryCudaStatus: null, reason: /NVIDIA GPU \(x86_64, Turing or newer\) and the NVIDIA driver/ },
    { summaryCudaStatus: { statusCode: 'noDevice', error: 'No NVIDIA GPU was found.' }, reason: /No NVIDIA GPU was found/ },
    { summaryCudaStatus: { ...READY_LINUX_DRIVER, driverVersion: '470.256.02', statusCode: 'driverTooOld' }, reason: /too old for Speaker Identification/ },
    { summaryCudaStatus: { ...READY_LINUX_DRIVER, computeCapability: '6.1', statusCode: 'unsupportedGpu' }, reason: /older than Speaker Identification supports/ },
  ]) {
    const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-linux-speakrs-nocuda-'));
    try {
      const cliPath = path.join(userDataDir, 'dev-bin', 'speakrs-cli');
      fs.mkdirSync(path.dirname(cliPath), { recursive: true });
      fs.writeFileSync(cliPath, 'cli');
      // A ready managed CUDA 12 status must not admit Speaker ID any more.
      const status = await setupDiarizationAddon({
        userDataDir,
        platform: 'linux',
        arch: 'x64',
        engine: 'speakrs',
          env: { SPEAKRS_CLI_PATH: cliPath },
        cudaStatus: { statusCode: 'ready', installed: true, deviceAvailable: true, runtimeLoadable: true, missingLibraries: [], matchedProfile: 'cuda12' },
        summaryCudaStatus,
        downloader: async () => {
          throw new Error('Linux Speakrs must not download without a ready NVIDIA driver');
        },
      });
      assert.equal(status.features.diarization.status, 'unsupported');
      assert.equal(status.features.diarization.availability.supported, false);
      assert.match(status.features.diarization.availability.reason, reason);
      assert.match(status.features.diarization.availability.reason, /CPU mode is not supported/);
      assert.doesNotMatch(status.features.diarization.availability.reason, /CUDA 12/);
      assert.equal(status.features.diarization.setupComplete, false);
    } finally {
      fs.rmSync(userDataDir, { recursive: true, force: true });
    }
  }
});

test('Pyannote setup is rejected across all platforms including Linux with CUDA ready', async () => {
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-linux-pyannote-reject-'));
  try {
    const status = await setupDiarizationAddon({
      userDataDir,
      platform: 'linux',
      arch: 'x64',
      engine: 'pyannote',
      summaryCudaStatus: READY_LINUX_DRIVER,
      downloader: async () => {
        throw new Error('Retired Pyannote engine must not download');
      },
    });
    assert.equal(status.features.diarization.status, 'error');
    assert.match(status.features.diarization.error, /Unknown speaker engine/);
  } finally {
    fs.rmSync(userDataDir, { recursive: true, force: true });
  }
});

test('uninstalling Linux Speakrs never reaches managed CUDA or Whisper roots', async () => {
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'speakrs-linux-exact-delete-'));
  const sharedFiles = [
    path.join(userDataDir, 'ai-addons', 'cuda', 'python', 'nvidia', 'cublas', 'lib', 'libcublas.so.12'),
    path.join(userDataDir, '.cache', 'huggingface', 'hub', 'models--Systran--faster-whisper-small', 'model.bin'),
    path.join(userDataDir, 'Resources', 'bin', 'speakrs-cli'),
  ];
  try {
    for (const filePath of sharedFiles) {
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      fs.writeFileSync(filePath, 'keep');
    }
    fs.mkdirSync(getSpeakrsOrtRuntimeDir(userDataDir), { recursive: true });
    fs.mkdirSync(path.dirname(getSpeakrsModelRevisionDir(userDataDir)), { recursive: true });
    await uninstallSpeakrsLocalState({ userDataDir });
    assert.ok(sharedFiles.every((filePath) => fs.existsSync(filePath)));
    assert.equal(fs.existsSync(getSpeakrsOrtRuntimeDir(userDataDir)), false);
  } finally {
    fs.rmSync(userDataDir, { recursive: true, force: true });
  }
});
