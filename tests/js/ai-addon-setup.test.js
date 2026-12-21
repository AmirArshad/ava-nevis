const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const { execFileSync } = require('node:child_process');
const https = require('node:https');
const { PassThrough } = require('node:stream');
const { EventEmitter } = require('node:events');
const crypto = require('node:crypto');

const CHECKSUM_TARGET_SHA256 = 'a0700a1b17cb3f2328437cbc70a3ac543fab2c1e7d1d8014862d801e1eb11162';

const {
  AI_ADDON_CANCEL_CODE,
  AI_ADDON_PROGRESS_CHANNEL,
  checkAiAddonSetupStatus,
  checkSummaryModelCache,
  checkSummaryRuntimeCache,
  cleanupLegacyDiarizationArtifacts,
  createAiAddonProgressEvent,
  downloadFile,
  downloadHuggingFaceSummaryArtifact,
  extractRuntimeArchive,
  extractZipArchive,
  extractTarGzArchive,
  getSummaryArtifactPath,
  getSummaryRuntimeArchivePath,
  getSummaryRuntimeDir,
  getSummaryRuntimeExecutablePath,
  isAllowedDownloadUrl,
  validateTarListing,
  removeDiarizationSetup,
  removeSummaryModel,
  setupDiarizationAddon,
  setupSummaryModel,
  validateSummaryModel,
} = require('../../src/ai-addon-setup');
const getLegacyTokenPath = (userDataDir) => path.join(userDataDir, 'ai-addons', 'tokens', 'diarization-huggingface-token.bin');
const {
  DEFAULT_SUMMARY_MODEL_ID,
  SPEAKRS_DIARIZATION_MODEL_ID,
  getSummaryArtifactForPlatform: getRawSummaryArtifactForPlatform,
  getSummaryRuntimeArtifactForPlatform,
} = require('../../src/ai-addon-state');
function getSummaryArtifactForPlatform(modelId, platform, arch, catalog) {
  const artifact = getRawSummaryArtifactForPlatform(modelId, platform, arch, catalog);
  const runtime = getSummaryRuntimeArtifactForPlatform(platform, arch, catalog, modelId);
  return artifact && { ...artifact, runtimeArtifactId: runtime?.id };
}

const {
  resolveDiarizationSetupTarget,
  uninstallSpeakrsLocalState,
} = require('../../src/ai-addon/diarization-setup');

const SPEAKRS_TEST_BYTES = Buffer.from('speakrs-pack-bytes');
const SPEAKRS_TEST_SHA256 = crypto.createHash('sha256').update(SPEAKRS_TEST_BYTES).digest('hex');

function createMemoryFs() {
  const files = new Map();
  const dirs = new Set();
  const removed = [];
  const openFiles = new Map();
  let nextFd = 0;

  function pathVariants(targetPath) {
    return [...new Set([targetPath, path.normalize(targetPath), path.resolve(targetPath)])];
  }

  // On Windows a file written to /tmp/x is also found as D:/tmp/x, as on a real drive.
  function findFile(filePath) {
    return pathVariants(filePath).find((variant) => files.has(variant))
      ?? [...files.keys()].find((key) => path.resolve(key) === path.resolve(filePath));
  }

  function addDirTree(targetPath) {
    const normalized = path.normalize(targetPath);
    const root = path.parse(normalized).root;
    let current = root;
    if (current) {
      dirs.add(current);
    }
    for (const segment of normalized.slice(current.length).split(path.sep).filter(Boolean)) {
      current = current ? path.join(current, segment) : segment;
      dirs.add(current);
    }
    dirs.add(targetPath);
  }

  return {
    files,
    dirs,
    removed,
    mkdirSync(dirPath) {
      for (const variant of pathVariants(dirPath)) {
        addDirTree(variant);
      }
    },
    openSync(filePath, flag) {
      assert.equal(flag, 'wx');
      assert.equal(this.existsSync(filePath), false);
      this.writeFileSync(filePath, Buffer.alloc(0));
      const fd = ++nextFd;
      openFiles.set(fd, filePath);
      return fd;
    },
    fsyncSync(fd) {
      assert.ok(openFiles.has(fd));
    },
    closeSync(fd) {
      assert.equal(openFiles.delete(fd), true);
    },
    writeFileSync(filePath, data) {
      if (typeof filePath === 'number') filePath = openFiles.get(filePath);
      this.mkdirSync(path.dirname(filePath));
      files.set(filePath, Buffer.isBuffer(data) ? data : Buffer.from(String(data)));
    },
    readFileSync(filePath, encoding) {
      const resolvedFilePath = findFile(filePath);
      if (!resolvedFilePath) {
        throw new Error(`Missing file: ${filePath}`);
      }
      const data = files.get(resolvedFilePath);
      return encoding ? data.toString(encoding) : data;
    },
    existsSync(filePath) {
      return findFile(filePath) !== undefined || pathVariants(filePath).some((variant) => dirs.has(variant));
    },
    unlinkSync(filePath) {
      files.delete(filePath);
    },
    copyFileSync(fromPath, toPath) {
      if (!files.has(fromPath)) {
        throw new Error(`Missing file: ${fromPath}`);
      }
      this.mkdirSync(path.dirname(toPath));
      files.set(toPath, Buffer.from(files.get(fromPath)));
    },
    renameSync(fromPath, toPath) {
      if (files.has(fromPath)) {
        this.mkdirSync(path.dirname(toPath));
        files.set(toPath, files.get(fromPath));
        files.delete(fromPath);
        return;
      }
      if (!this.existsSync(fromPath)) {
        throw new Error(`Missing path: ${fromPath}`);
      }
      this.mkdirSync(toPath);
      const fromVariants = pathVariants(fromPath);
      for (const [filePath, data] of [...files.entries()]) {
        const matchingRoot = fromVariants.find((candidate) => filePath.startsWith(`${candidate}${path.sep}`));
        if (matchingRoot) {
          const renamedPath = path.resolve(toPath, path.relative(matchingRoot, filePath));
          files.set(renamedPath, data);
          files.delete(filePath);
        }
      }
      for (const dirPath of [...dirs]) {
        const matchingRoot = fromVariants.find((candidate) => dirPath === candidate || dirPath.startsWith(`${candidate}${path.sep}`));
        if (matchingRoot) {
          dirs.add(path.resolve(toPath, path.relative(matchingRoot, dirPath)));
          dirs.delete(dirPath);
        }
      }
    },
    rmSync(targetPath) {
      removed.push(targetPath);
      const targets = pathVariants(targetPath);
      for (const filePath of [...files.keys()]) {
        if (targets.some((target) => filePath === target || filePath.startsWith(`${target}${path.sep}`))) {
          files.delete(filePath);
        }
      }
      for (const dirPath of [...dirs]) {
        if (targets.some((target) => dirPath === target || dirPath.startsWith(`${target}${path.sep}`))) {
          dirs.delete(dirPath);
        }
      }
    },
    readdirSync(dirPath, options = {}) {
      const names = new Set();
      const parentVariants = pathVariants(dirPath);
      for (const filePath of files.keys()) {
        if (pathVariants(path.dirname(filePath)).some((variant) => parentVariants.includes(variant))) {
          names.add(path.basename(filePath));
        }
      }
      for (const childDir of dirs) {
        if ((parentVariants.includes(path.dirname(childDir)) || parentVariants.includes(path.normalize(path.dirname(childDir)))) && !parentVariants.includes(childDir)) {
          names.add(path.basename(childDir));
        }
      }
      const entries = [...names].sort();
      if (!options.withFileTypes) {
        return entries;
      }
      return entries.map((name) => ({
        name,
        isDirectory: () => pathVariants(path.join(dirPath, name)).some((variant) => dirs.has(variant)),
      }));
    },
    statSync(targetPath) {
      const resolvedFilePath = findFile(targetPath);
      return {
        isDirectory: () => pathVariants(targetPath).some((variant) => dirs.has(variant)),
        isFile: () => Boolean(resolvedFilePath),
        size: resolvedFilePath ? files.get(resolvedFilePath).length : 0,
        mtimeMs: 1_700_000_000_000,
      };
    },
    lstatSync(targetPath) {
      if (!this.existsSync(targetPath)) {
        throw Object.assign(new Error(`Missing path: ${targetPath}`), { code: 'ENOENT' });
      }
      return { ...this.statSync(targetPath), isSymbolicLink: () => false };
    },
    realpathSync(targetPath) {
      this.lstatSync(targetPath);
      return path.resolve(targetPath);
    },
    createReadStream(filePath) {
      const resolvedFilePath = findFile(filePath);
      if (!resolvedFilePath) {
        throw new Error(`Missing file: ${filePath}`);
      }
      const stream = new PassThrough();
      process.nextTick(() => stream.end(files.get(resolvedFilePath)));
      return stream;
    },
  };
}

function createMemoryZip(entries) {
  return {
    extractedTo: null,
    getEntries() {
      return entries.map((entryName) => ({ entryName }));
    },
    extractAllTo(destination) {
      this.extractedTo = destination;
      this.extracted = true;
    },
  };
}

function createSafeStorage() {
  return {
    getSelectedStorageBackend: () => 'gnome_libsecret',
    isAsyncEncryptionAvailable: async () => true,
    encryptStringAsync: async (value) => Buffer.from(`v11encrypted:${value}`, 'utf8'),
    decryptStringAsync: async (value) => ({ result: Buffer.from(value).toString('utf8').replace(/^v11encrypted:/, ''), shouldReEncrypt: false }),
  };
}

function createCountingSafeStorage() {
  const counters = { availability: 0, encrypt: 0, decrypt: 0 };
  return {
    counters,
    getSelectedStorageBackend: () => 'gnome_libsecret',
    isAsyncEncryptionAvailable: async () => {
      counters.availability += 1;
      return true;
    },
    encryptStringAsync: async (value) => {
      if (value !== 'avanevis-storage-probe') counters.encrypt += 1;
      return Buffer.from(`v11encrypted:${value}`, 'utf8');
    },
    decryptStringAsync: async (value) => {
      counters.decrypt += 1;
      return { result: Buffer.from(value).toString('utf8').replace(/^v11encrypted:/, ''), shouldReEncrypt: false };
    },
  };
}

function createUnavailableSafeStorage() {
  return {
    getSelectedStorageBackend: () => 'gnome_libsecret',
    isAsyncEncryptionAvailable: async () => false,
    encryptStringAsync: async () => {
      throw new Error('unavailable');
    },
    decryptStringAsync: async () => {
      throw new Error('unavailable');
    },
  };
}

function createCatalogWithPinnedSummaryArtifact({ sha256 = CHECKSUM_TARGET_SHA256, downloadUrl = 'https://huggingface.co/example/model.gguf' } = {}) {
  const artifact = {
    format: 'gguf',
    distribution: 'optional-setup-artifact',
    fileName: 'model.gguf',
    sha256,
    estimatedSizeBytes: 1234,
    source: {
      provider: 'huggingface',
      repo: 'example/model',
      revision: 'abc123abc123abc123abc123abc123abc123abc1',
      fileName: 'model.gguf',
      sizeBytes: 1234,
    },
    validationStatus: 'ready',
    llamaCpp: {
      runtime: 'llama.cpp',
      version: 'b9999',
      validationStatus: 'ready',
    },
    platformArtifacts: {
      'win32-x64': {
        id: 'summary-artifact-win32-x64',
        label: 'Summary artifact for Windows CUDA',
        platform: 'win32',
        arch: 'x64',
        acceleration: 'cuda',
        runtime: 'llama.cpp',
        runtimeArchitecture: 'qwen35',
        fileName: 'model.gguf',
        sha256,
        downloadUrl,
        source: {
          provider: 'huggingface',
          repo: 'example/model',
          revision: 'abc123abc123abc123abc123abc123abc123abc1',
          fileName: 'model.gguf',
          sizeBytes: 1234,
        },
        validationStatus: 'ready',
      },
    },
  };

  return {
    version: 1,
    diarization: {
      defaultModelId: 'diarizer',
      models: [{ id: 'diarizer' }],
    },
    summary: {
      defaultModelId: 'summary-model',
      runtimeArtifacts: {
        'win32-x64': {
          id: 'summary-runtime-win32-x64',
          label: 'Summary runtime for Windows CUDA',
          runtime: 'llama.cpp',
          version: 'b9999',
          platform: 'win32',
          arch: 'x64',
          acceleration: 'cuda',
          executableName: 'llama-cli.exe',
          validationStatus: 'ready',
          artifacts: [
            {
              fileName: 'runtime.zip',
              archiveFormat: 'zip',
              sha256: '3f8ef8b3bfedd12cb8d81101703a10e5fc12f764dda294a4aaa963de0519b291',
              sizeBytes: 123,
              downloadUrl: 'https://github.com/example/runtime.zip',
            },
          ],
        },
      },
      models: [{ id: 'summary-model', label: 'Summary Model', runtime: 'llama.cpp', artifact }],
    },
  };
}

test('progress events redact known sensitive fields and token-looking values', () => {
  const event = createAiAddonProgressEvent({
    feature: 'summary',
    phase: 'chunk prompt',
    message: 'Validating hf_secretvalue without transcript text.',
    percent: 120,
    transcriptText: 'do not include',
    prompt: 'do not include',
    token: 'hf_secretvalue',
  });

  assert.equal(AI_ADDON_PROGRESS_CHANNEL, 'ai-addon-progress');
  assert.equal(event.feature, 'summary');
  assert.equal(event.phase, 'chunk-prompt');
  assert.equal(event.percent, 100);
  assert.equal(event.message.includes('hf_secretvalue'), false);
  assert.equal('transcriptText' in event, false);
  assert.equal('prompt' in event, false);
  assert.equal('token' in event, false);
});

test('progress events preserve bounded byte counters', () => {
  const event = createAiAddonProgressEvent({
    feature: 'summary',
    phase: 'download',
    message: 'Downloading',
    percent: 25,
    downloadedBytes: 600.9,
    totalBytes: 500.1,
  });

  assert.equal(event.downloadedBytes, 500);
  assert.equal(event.totalBytes, 500);
  assert.equal(event.percent, 25);
});

test('download URL validation allows configured HTTPS hosts and expected redirects', () => {
  assert.equal(isAllowedDownloadUrl('https://github.com/ggml-org/llama.cpp/releases/download/b9173/runtime.zip'), true);
  assert.equal(isAllowedDownloadUrl('https://api.github.com/repos/ggml-org/llama.cpp/releases/assets/778478489'), true);
  assert.equal(isAllowedDownloadUrl('https://api.github.com/repos/ggml-org/llama.cpp/releases/tags/b12631'), false);
  assert.equal(isAllowedDownloadUrl('https://github.com/AmirArshad/meeting-transcriber/releases/download/speakrs-models-5d24ffe-r1/speakrs-models-5d24ffe-win32-x64-cuda.tar.gz'), true);
  assert.equal(isAllowedDownloadUrl('https://objects.githubusercontent.com/github-production-release-asset-2e65be/runtime.zip'), true);
  assert.equal(isAllowedDownloadUrl('https://release-assets.githubusercontent.com/github-production-release-asset/runtime.tar.gz'), true);
  assert.equal(isAllowedDownloadUrl('https://huggingface.co/unsloth/model/resolve/main/model.gguf'), true);
  assert.equal(isAllowedDownloadUrl('https://cdn-lfs.hf.co/repos/model.gguf'), true);
  assert.equal(isAllowedDownloadUrl('https://us.aws.cdn.hf.co/xet-bridge-us/model.safetensors'), true);
  assert.equal(isAllowedDownloadUrl('https://cas-bridge.xethub.hf.co/xet-bridge-us/model.gguf'), true);
  assert.equal(isAllowedDownloadUrl('https://cas-server.xethub.hf.co/reconstruction/model.gguf'), true);
  assert.equal(isAllowedDownloadUrl('https://transfer.xethub.hf.co/xorbs/model.gguf'), true);
  assert.equal(isAllowedDownloadUrl('https://cdn-lfs.huggingface.co/repos/model.gguf'), true);
  assert.equal(isAllowedDownloadUrl('https://pypi.org/simple'), false);
  assert.equal(isAllowedDownloadUrl('https://download.pytorch.org/whl/cu126'), false);
  assert.equal(isAllowedDownloadUrl('https://files.pythonhosted.org/packages/example.whl'), true);
  assert.equal(isAllowedDownloadUrl('http://github.com/ggml-org/llama.cpp/releases/download/b9173/runtime.zip'), false);
  assert.equal(isAllowedDownloadUrl('https://example.test/model.gguf'), false);
  assert.equal(isAllowedDownloadUrl('https://evil.hf.co/model.gguf'), false);
  assert.equal(isAllowedDownloadUrl('https://attacker.huggingface.co/model.gguf'), false);
  assert.equal(isAllowedDownloadUrl('https://user:pass@github.com/ggml-org/llama.cpp/releases/download/b9173/runtime.zip'), false);
  assert.equal(isAllowedDownloadUrl('https://token@api.github.com/repos/ggml-org/llama.cpp/releases/assets/778478489'), false);
  assert.equal(isAllowedDownloadUrl('https://:pass@huggingface.co/unsloth/model/resolve/main/model.gguf'), false);
  assert.equal(isAllowedDownloadUrl('https://api.github.com/repos/ggml-org/llama.cpp/releases/assets/778478489?access_token=abc'), false);
  assert.equal(isAllowedDownloadUrl('https://api.github.com/repos/ggml-org/llama.cpp/releases/assets/778478489#fragment'), false);
});

test('downloadFile requests GitHub asset bytes and follows the allowlisted CDN redirect', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-release-asset-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const destinationPath = path.join(directory, 'runtime.tar.gz');
  const assetUrl = 'https://api.github.com/repos/ggml-org/llama.cpp/releases/assets/778478489';
  const cdnUrl = 'https://release-assets.githubusercontent.com/runtime.tar.gz';
  const requests = [];
  t.mock.method(https, 'get', (url, options, callback) => {
    const isAssetRequest = url.href === assetUrl;
    const response = new PassThrough();
    response.statusCode = isAssetRequest ? 302 : 200;
    response.headers = isAssetRequest ? { location: cdnUrl } : { 'content-length': '3' };
    requests.push([url.href, options?.headers]);
    process.nextTick(() => {
      (callback || options)(response);
      response.end(isAssetRequest ? undefined : 'abc');
    });
    return { setTimeout() {}, on() {}, destroy() {} };
  });

  await downloadFile({ url: assetUrl, destinationPath, expectedSizeBytes: 3 });
  assert.deepEqual(requests, [
    [assetUrl, { Accept: 'application/octet-stream', 'User-Agent': 'AvaNevis' }],
    [cdnUrl, undefined],
  ]);
  assert.equal(fs.readFileSync(destinationPath, 'utf8'), 'abc');
});

test('downloadFile removes partial destination when request fails', async () => {
  const destinationPath = path.join(__dirname, '..', 'tmp-partial-download.bin');
  const originalGet = https.get;
  try {
    https.get = (_url, callback) => {
      const response = new PassThrough();
      response.statusCode = 200;
      response.headers = { 'content-length': '12' };
      process.nextTick(() => {
        callback(response);
        response.write(Buffer.from('partial'));
        setImmediate(() => response.destroy(new Error('simulated socket failure')));
      });
      return {
        setTimeout() {},
        on() {},
        destroy() {},
      };
    };
    await assert.rejects(
      () => downloadFile({
        url: 'https://github.com/example/artifact.bin',
        destinationPath,
        timeoutMs: 1000,
      }),
      (error) => /connection was interrupted/.test(error.message) && error.cause.message === 'simulated socket failure',
    );
    assert.equal(fs.existsSync(destinationPath), false);
  } finally {
    https.get = originalGet;
    try {
      fs.unlinkSync(destinationPath);
    } catch (error) {
      // Best effort cleanup.
    }
  }
});

test('downloadFile throttles progress callbacks for large downloads', async () => {
  const destinationPath = path.join(__dirname, '..', 'tmp-throttled-download.bin');
  const originalGet = https.get;
  const originalDateNow = Date.now;
  let nowMs = 1000;
  const progressEvents = [];
  try {
    Date.now = () => nowMs;
    https.get = (_url, callback) => {
      const response = new PassThrough();
      response.statusCode = 200;
      response.headers = { 'content-length': '50' };
      process.nextTick(() => {
        callback(response);
        for (let index = 0; index < 5; index += 1) {
          response.write(Buffer.alloc(10));
          nowMs += 50;
        }
        response.end();
      });
      return {
        setTimeout() {},
        on() {},
        destroy() {},
        abort() {},
      };
    };

    await downloadFile({
      url: 'https://github.com/example/artifact.bin',
      destinationPath,
      expectedSizeBytes: 50,
      timeoutMs: 1000,
      onProgress: (progress) => progressEvents.push(progress),
    });

    assert.ok(progressEvents.length >= 1);
    assert.ok(progressEvents.length <= 3);
    assert.equal(progressEvents[0].total, 50);
    assert.equal(progressEvents.at(-1).downloaded, 50);
    assert.equal(progressEvents.at(-1).percent, 100);
  } finally {
    https.get = originalGet;
    Date.now = originalDateNow;
    try {
      fs.unlinkSync(destinationPath);
    } catch (error) {
      // Best effort cleanup.
    }
  }
});

test('downloadFile tears down active transfer on cancellation', async () => {
  const destinationPath = path.join(__dirname, '..', 'tmp-cancel-download.bin');
  const originalGet = https.get;
  const controller = new AbortController();
  const counters = { requestDestroyed: 0, requestAborted: 0, responseDestroyed: 0 };
  try {
    https.get = (_url, callback) => {
      const response = new PassThrough();
      const originalDestroy = response.destroy.bind(response);
      response.statusCode = 200;
      response.headers = { 'content-length': '100' };
      response.destroy = (error) => {
        counters.responseDestroyed += 1;
        return originalDestroy(error);
      };
      process.nextTick(() => {
        callback(response);
        response.write(Buffer.alloc(10));
        setImmediate(() => controller.abort());
      });
      return {
        setTimeout() {},
        on() {},
        destroy() {
          counters.requestDestroyed += 1;
        },
        abort() {
          counters.requestAborted += 1;
        },
      };
    };

    await assert.rejects(
      () => downloadFile({
        url: 'https://github.com/example/artifact.bin',
        destinationPath,
        expectedSizeBytes: 100,
        timeoutMs: 1000,
        cancelSignal: controller.signal,
      }),
      /cancelled/i,
    );

    assert.equal(counters.responseDestroyed, 1);
    assert.ok(counters.requestDestroyed + counters.requestAborted >= 1);
    assert.equal(fs.existsSync(destinationPath), false);
  } finally {
    https.get = originalGet;
    try {
      fs.unlinkSync(destinationPath);
    } catch (error) {
      // Best effort cleanup.
    }
  }
});

test('downloadFile ignores late ECONNABORTED after expected bytes are written', async () => {
  const destinationPath = path.join(__dirname, '..', 'tmp-complete-aborted-download.bin');
  const originalGet = https.get;
  try {
    https.get = (_url, callback) => {
      const response = new PassThrough();
      const request = new EventEmitter();
      request.setTimeout = () => {};
      request.destroy = () => {};
      response.statusCode = 200;
      response.headers = { 'content-length': '12' };
      process.nextTick(() => {
        callback(response);
        response.end(Buffer.from('complete-data'));
        setImmediate(() => {
          const error = new Error('write ECONNABORTED');
          error.code = 'ECONNABORTED';
          request.emit('error', error);
        });
      });
      return request;
    };

    await downloadFile({
      url: 'https://github.com/example/artifact.bin',
      destinationPath,
      expectedSizeBytes: 12,
      timeoutMs: 1000,
    });

    assert.equal(fs.readFileSync(destinationPath, 'utf8'), 'complete-data');
  } finally {
    https.get = originalGet;
    try {
      fs.unlinkSync(destinationPath);
    } catch (error) {
      // Best effort cleanup.
    }
  }
});

test('downloadFile completes when ECONNABORTED fires after full payload before response end', async () => {
  const destinationPath = path.join(__dirname, '..', 'tmp-aborted-before-end-download.bin');
  const originalGet = https.get;
  try {
    https.get = (_url, callback) => {
      const response = new PassThrough();
      const request = new EventEmitter();
      request.setTimeout = () => {};
      request.destroy = () => {};
      response.statusCode = 200;
      response.headers = { 'content-length': '12' };
      process.nextTick(() => {
        callback(response);
        response.write(Buffer.from('complete-data'));
        setImmediate(() => {
          const error = new Error('write ECONNABORTED');
          error.code = 'ECONNABORTED';
          response.destroy(error);
        });
      });
      return request;
    };

    await downloadFile({
      url: 'https://github.com/example/artifact.bin',
      destinationPath,
      expectedSizeBytes: 12,
      timeoutMs: 1000,
    });

    assert.equal(fs.readFileSync(destinationPath, 'utf8'), 'complete-data');
  } finally {
    https.get = originalGet;
    try {
      fs.unlinkSync(destinationPath);
    } catch (error) {
      // Best effort cleanup.
    }
  }
});

test('Hugging Face downloader kills child process and rejects on cancellation', async () => {
  const fsModule = createMemoryFs();
  const artifact = getSummaryArtifactForPlatform(
    'summary-model',
    'win32',
    'x64',
    createCatalogWithPinnedSummaryArtifact({
      sha256: CHECKSUM_TARGET_SHA256,
    }),
  );
  const child = new EventEmitter();
  const stagingPath = '/tmp/AvaNevis/model.gguf.download.hf-download';
  fsModule.mkdirSync(stagingPath, { recursive: true });
  fsModule.writeFileSync(path.join(stagingPath, 'partial'), 'partial');
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.exitCode = null;
  child.signalCode = null;
  child.killedWithTaskkill = false;
  const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { value: 'darwin' });
  try {
    fsModule.__spawn = (_command, _args, options) => {
      assert.equal(options.env.HF_HUB_DISABLE_XET, '1');
      child.kill = () => {
        child.signalCode = 'SIGTERM';
        setImmediate(() => child.emit('close', null, 'SIGTERM'));
        return true;
      };
      return child;
    };
    const controller = new AbortController();
    const downloadPromise = downloadHuggingFaceSummaryArtifact({
      artifact,
      destinationPath: '/tmp/AvaNevis/model.gguf.download',
      expectedSizeBytes: 1234,
      userDataDir: '/tmp/AvaNevis',
      pythonExe: '/python/bin/python3',
      backendPath: '/app/backend',
      fsModule,
      cancelSignal: controller.signal,
    });
    controller.abort();

    await assert.rejects(downloadPromise, /cancelled/i);
    assert.equal(child.signalCode, 'SIGTERM');
    assert.equal(fsModule.existsSync(stagingPath), false);
  } finally {
    Object.defineProperty(process, 'platform', originalPlatform || { value: process.platform });
  }
});

test('packaged summary downloads isolate Python imports from the ambient environment', async () => {
  const saved = {};
  for (const key of ['AVANEVIS_PACKAGED', 'PYTHONPATH', 'PYTHONHOME', 'PYTHONUSERBASE']) saved[key] = process.env[key];
  Object.assign(process.env, { AVANEVIS_PACKAGED: '1', PYTHONPATH: '/untrusted', PYTHONHOME: '/untrusted', PYTHONUSERBASE: '/untrusted' });
  const fsModule = createMemoryFs();
  const artifact = getSummaryArtifactForPlatform('summary-model', 'win32', 'x64', createCatalogWithPinnedSummaryArtifact({ sha256: CHECKSUM_TARGET_SHA256 }));
  fsModule.writeFileSync('/tmp/model.gguf', 'fixture');
  fsModule.__spawn = (_command, _args, options) => {
    assert.equal(options.env.PYTHONPATH, '/app/backend');
    assert.equal(options.env.PYTHONHOME, undefined);
    assert.equal(options.env.PYTHONUSERBASE, undefined);
    assert.equal(options.env.PYTHONNOUSERSITE, '1');
    assert.equal(options.env.PYTHONDONTWRITEBYTECODE, '1');
    assert.equal(options.env.HF_HUB_DISABLE_XET, '1');
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    setImmediate(() => child.emit('close', 0));
    return child;
  };
  try {
    await downloadHuggingFaceSummaryArtifact({ artifact, destinationPath: '/tmp/model.gguf', userDataDir: '/tmp', pythonExe: '/python', backendPath: '/app/backend', fsModule });
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test('zip extraction rejects unsafe archive entry names', () => {
  assert.throws(
    () => extractZipArchive(createMemoryZip(['bin/llama-cli.exe', '../escape.txt']), '/tmp/runtime'),
    /unsafe path traversal/,
  );
  assert.throws(
    () => extractZipArchive(createMemoryZip(['..\\escape.txt']), '/tmp/runtime'),
    /unsafe path traversal/,
  );
  assert.throws(
    () => extractZipArchive(createMemoryZip([path.resolve('/tmp/escape.txt')]), '/tmp/runtime'),
    /unsafe absolute path/,
  );
  assert.doesNotThrow(() => extractZipArchive(createMemoryZip(['bin/llama-cli.exe']), '/tmp/runtime'));
});

test('zip extraction creates missing destination directory', () => {
  const destinationDir = path.join(__dirname, '..', 'tmp-runtime-extract');
  const zip = createMemoryZip(['bin/llama-cli.exe']);
  try {
    fs.rmSync(destinationDir, { recursive: true, force: true });
    extractZipArchive(zip, destinationDir);

    assert.equal(fs.existsSync(destinationDir), true);
    assert.equal(zip.extractedTo, path.resolve(destinationDir));
  } finally {
    fs.rmSync(destinationDir, { recursive: true, force: true });
  }
});

test('runtime zip extraction runs off the main thread worker path', async () => {
  const archivePath = path.join(__dirname, '..', 'tmp-runtime-worker.zip');
  const destinationDir = path.join(__dirname, '..', 'tmp-runtime-worker-extract');
  try {
    fs.rmSync(destinationDir, { recursive: true, force: true });
    fs.rmSync(archivePath, { force: true });
    const AdmZip = require('adm-zip');
    const zip = new AdmZip();
    zip.addFile('bin/llama-cli.exe', Buffer.from('runtime'));
    zip.writeZip(archivePath);

    await extractRuntimeArchive(archivePath, destinationDir, 'zip');

    assert.equal(fs.readFileSync(path.join(destinationDir, 'bin', 'llama-cli.exe'), 'utf8'), 'runtime');
  } finally {
    fs.rmSync(destinationDir, { recursive: true, force: true });
    fs.rmSync(archivePath, { force: true });
  }
});

test('selective runtime zip worker validates every archive entry before extraction', async () => {
  const archivePath = path.join(__dirname, '..', 'tmp-runtime-worker-unsafe.zip');
  const destinationDir = path.join(__dirname, '..', 'tmp-runtime-worker-unsafe-extract');
  try {
    fs.rmSync(destinationDir, { recursive: true, force: true });
    fs.rmSync(archivePath, { force: true });
    const AdmZip = require('adm-zip');
    const zip = new AdmZip();
    zip.addFile('bin/onnxruntime.dll', Buffer.from('runtime'));
    zip.addFile('aa/escape.dll', Buffer.from('escape'));
    zip.writeZip(archivePath);
    const archiveBytes = fs.readFileSync(archivePath);
    const safeName = Buffer.from('aa/escape.dll');
    const unsafeName = Buffer.from('../escape.dll');
    let offset = archiveBytes.indexOf(safeName);
    while (offset >= 0) {
      unsafeName.copy(archiveBytes, offset);
      offset = archiveBytes.indexOf(safeName, offset + safeName.length);
    }
    fs.writeFileSync(archivePath, archiveBytes);

    await assert.rejects(
      () => extractRuntimeArchive(archivePath, destinationDir, 'zip', {
        includeFileNames: ['onnxruntime.dll'],
      }),
      /unsafe path traversal/,
    );
    assert.equal(fs.existsSync(path.join(destinationDir, 'onnxruntime.dll')), false);
  } finally {
    fs.rmSync(destinationDir, { recursive: true, force: true });
    fs.rmSync(archivePath, { force: true });
  }
});

test('selective runtime zip worker extracts only requested DLL basenames', async () => {
  const archivePath = path.join(__dirname, '..', 'tmp-runtime-worker-selected.zip');
  const destinationDir = path.join(__dirname, '..', 'tmp-runtime-worker-selected-extract');
  try {
    fs.rmSync(destinationDir, { recursive: true, force: true });
    fs.rmSync(archivePath, { force: true });
    const AdmZip = require('adm-zip');
    const zip = new AdmZip();
    zip.addFile('ort/lib/onnxruntime.dll', Buffer.from('runtime'));
    zip.addFile('ort/lib/unused-large.dll', Buffer.alloc(1024));
    zip.writeZip(archivePath);

    await extractRuntimeArchive(archivePath, destinationDir, 'zip', {
      includeFileNames: ['onnxruntime.dll'],
    });

    assert.equal(fs.readFileSync(path.join(destinationDir, 'onnxruntime.dll'), 'utf8'), 'runtime');
    assert.equal(fs.existsSync(path.join(destinationDir, 'unused-large.dll')), false);
    assert.equal(fs.existsSync(path.join(destinationDir, 'ort')), false);
  } finally {
    fs.rmSync(destinationDir, { recursive: true, force: true });
    fs.rmSync(archivePath, { force: true });
  }
});

test('runtime tar.gz extraction runs off the main thread worker path', async (t) => {
  let tarAvailable = true;
  try {
    execFileSync('tar', ['--version'], { stdio: 'ignore' });
  } catch (error) {
    tarAvailable = false;
  }
  if (!tarAvailable) {
    t.skip('tar is not available in this environment');
    return;
  }

  const stagingDir = path.join(__dirname, '..', 'tmp-runtime-worker-tar-src');
  const archivePath = path.join(__dirname, '..', 'tmp-runtime-worker.tar.gz');
  const destinationDir = path.join(__dirname, '..', 'tmp-runtime-worker-tar-extract');
  try {
    fs.rmSync(destinationDir, { recursive: true, force: true });
    fs.rmSync(stagingDir, { recursive: true, force: true });
    fs.rmSync(archivePath, { force: true });
    fs.mkdirSync(path.join(stagingDir, 'bin'), { recursive: true });
    fs.writeFileSync(path.join(stagingDir, 'bin', 'llama-cli'), 'runtime');
    execFileSync('tar', ['-czf', archivePath, '-C', stagingDir, 'bin'], { windowsHide: true });

    await extractRuntimeArchive(archivePath, destinationDir, 'tar.gz');

    assert.equal(fs.readFileSync(path.join(destinationDir, 'bin', 'llama-cli'), 'utf8'), 'runtime');
  } finally {
    fs.rmSync(destinationDir, { recursive: true, force: true });
    fs.rmSync(stagingDir, { recursive: true, force: true });
    fs.rmSync(archivePath, { force: true });
  }
});

test('tar.gz extraction rejects unsafe archive entries before extracting', async () => {
  const safeListing = '-rwxr-xr-x 0 user group 1 Jan 01 00:00 llama/bin/llama-cli\n';
  const calls = [];
  await extractTarGzArchive('/tmp/runtime.tar.gz', '/tmp/runtime', async (args) => {
    calls.push(args);
    return args[0] === '-tzvf' ? safeListing : '';
  });
  assert.deepEqual(calls, [
    ['-tzvf', '/tmp/runtime.tar.gz'],
    ['-xzf', '/tmp/runtime.tar.gz', '-C', '/tmp/runtime'],
  ]);

  assert.throws(
    () => validateTarListing('-rw-r--r-- 0 user group 1 Jan 01 00:00 ../escape\n', '/tmp/runtime'),
    /path traversal/,
  );
  assert.throws(
    () => validateTarListing('lrwxr-xr-x 0 user group 1 Jan 01 00:00 llama/link -> ../../escape\n', '/tmp/runtime'),
    /unsafe symlink/,
  );
  assert.throws(
    () => validateTarListing('-rw-r--r-- malformed-entry-without-a-name\n', '/tmp/runtime'),
    /unparseable tar listing/,
  );
  assert.doesNotThrow(
    () => validateTarListing('xrw-r--r-- 0 user group 1 Jan 01 00:00 llama/PaxHeaders/runtime\n', '/tmp/runtime'),
  );
  await assert.rejects(
    () => extractTarGzArchive('/tmp/runtime.tar.gz', '/tmp/runtime', async (args) => {
      calls.push(args);
      return '-rw-r--r-- 0 user group 1 Jan 01 00:00 /tmp/escape\n';
    }),
    /absolute path/,
  );
});

test('check status normalizes legacy diarization manifests and includes summary cache state without exposing token values', async () => {
  const fsModule = createMemoryFs();
  const userDataDir = '/tmp/AvaNevis';
  fsModule.writeFileSync(getLegacyTokenPath(userDataDir), Buffer.from('v11encrypted:hf_secret'));
  fsModule.writeFileSync(path.join(userDataDir, 'ai-addons', 'manifest.json'), JSON.stringify({
    features: { diarization: { status: 'needsAccount', engine: 'pyannote', modelId: 'pyannote/speaker-diarization-community-1' } },
  }));

  const status = await checkAiAddonSetupStatus({
    userDataDir,
    platform: 'win32',
    arch: 'x64',
    fsModule,
  });

  assert.equal(status.features.diarization.engine, 'speakrs');
  assert.equal(status.features.diarization.modelId, SPEAKRS_DIARIZATION_MODEL_ID);
  assert.equal(status.features.diarization.status, 'notConfigured');
  assert.equal('tokenStatus' in status.features.diarization, false);
  assert.equal(status.features.summary.cache.installed, false);
  assert.equal(status.features.diarization.storage.installedBytes, null);
  assert.equal(status.features.summary.storage.installedBytes, null);
  assert.equal(status.features.summary.storage.installedBytesAccuracy, 'notScanned');
  assert.ok(status.features.summary.storage.estimatedInstalledBytes > status.features.summary.storage.estimatedModelBytes);
  assert.equal(typeof status.footprint.totalInstalledBytes, 'number');
  assert.equal(JSON.stringify(status).includes('hf_secret'), false);
});

test('passive add-on status does not query secure storage availability', async () => {
  const fsModule = createMemoryFs();
  const userDataDir = '/tmp/AvaNevis';
  fsModule.writeFileSync(getLegacyTokenPath(userDataDir), Buffer.from('v11encrypted:hf_secret'));
  fsModule.writeFileSync(path.join(userDataDir, 'ai-addons', 'manifest.json'), JSON.stringify({
    features: { diarization: { status: 'notConfigured', engine: 'speakrs', modelId: SPEAKRS_DIARIZATION_MODEL_ID } },
  }));
  let encryptionChecks = 0;
  const safeStorage = {
    getSelectedStorageBackend: () => 'gnome_libsecret',
    isAsyncEncryptionAvailable: async () => {
      encryptionChecks += 1;
      return true;
    },
    encryptStringAsync: async () => Buffer.from('v11probe'),
  };

  const status = await checkAiAddonSetupStatus({
    userDataDir,
    platform: 'win32',
    arch: 'x64',
    safeStorage,
    fsModule,
  });

  assert.equal(status.features.diarization.engine, 'speakrs');
  assert.equal(encryptionChecks, 0);
});

test('passive add-on status does not walk storage cache directories', async () => {
  const fsModule = createMemoryFs();
  const originalReaddirSync = fsModule.readdirSync;
  fsModule.readdirSync = () => {
    throw new Error('storage scan should not run');
  };

  const status = await checkAiAddonSetupStatus({
    userDataDir: '/tmp/AvaNevis',
    platform: 'win32',
    arch: 'x64',
    engine: 'speakrs',
    fsModule,
  });

  assert.equal(status.features.summary.storage.installedBytes, null);
  assert.equal(status.features.summary.storage.installedBytesAccuracy, 'notScanned');

  fsModule.readdirSync = originalReaddirSync;
});

test('Intel macOS diarization setup remains unsupported', async () => {
  const status = await setupDiarizationAddon({
    userDataDir: '/tmp/AvaNevis',
    platform: 'darwin',
    arch: 'x64',
    engine: 'speakrs',
    fsModule: createMemoryFs(),
  });

  assert.equal(status.features.diarization.status, 'unsupported');
  assert.equal(status.features.diarization.setupComplete, false);
  assert.match(status.features.diarization.error, /Apple Silicon/i);
});

test('summary cache validation accepts pinned catalog artifact checksums', async () => {
  const fsModule = createMemoryFs();
  const userDataDir = '/tmp/AvaNevis';
  const artifact = getSummaryArtifactForPlatform(DEFAULT_SUMMARY_MODEL_ID, 'win32', 'x64');
  const artifactPath = getSummaryArtifactPath(userDataDir, artifact);
  const artifactDir = path.dirname(artifactPath);
  fsModule.mkdirSync(artifactDir);
  const partialCache = await checkSummaryModelCache({
    userDataDir,
    platform: 'win32',
    arch: 'x64',
    modelId: DEFAULT_SUMMARY_MODEL_ID,
    fsModule,
  });
  assert.equal(partialCache.installed, false);
  assert.equal(partialCache.partial, true);

  fsModule.writeFileSync(artifactPath, 'model data');

  const cache = await checkSummaryModelCache({
    userDataDir,
    platform: 'win32',
    arch: 'x64',
    modelId: DEFAULT_SUMMARY_MODEL_ID,
    fsModule,
  });

  assert.equal(cache.installed, true);
  assert.equal(cache.partial, false);
  assert.equal(cache.valid, true);
  assert.equal(cache.checksumStatus, 'notChecked');
  assert.equal(cache.validationStatus, 'installed');

  const verifiedCache = await checkSummaryModelCache({
    userDataDir,
    platform: 'win32',
    arch: 'x64',
    modelId: DEFAULT_SUMMARY_MODEL_ID,
    fsModule,
    verifyChecksum: true,
  });
  assert.equal(verifiedCache.valid, false);
  assert.equal(verifiedCache.checksumStatus, 'mismatch');
});

test('summary checksum verifyChecksumIfChanged skips re-hash when fingerprint matches', async () => {
  const fsModule = createMemoryFs();
  const catalog = createCatalogWithPinnedSummaryArtifact({
    sha256: CHECKSUM_TARGET_SHA256,
  });
  const userDataDir = '/tmp/AvaNevis-checksum-skip';
  const artifact = getSummaryArtifactForPlatform('summary-model', 'win32', 'x64', catalog);
  const artifactPath = getSummaryArtifactPath(userDataDir, artifact);
  fsModule.mkdirSync(path.dirname(artifactPath));
  fsModule.writeFileSync(artifactPath, 'checksum target\n');

  const first = await checkSummaryModelCache({
    userDataDir,
    platform: 'win32',
    arch: 'x64',
    modelId: 'summary-model',
    fsModule,
    catalog,
    verifyChecksum: true,
    verifyChecksumIfChanged: true,
  });
  assert.equal(first.checksumStatus, 'match');
  assert.equal(first.valid, true);
  assert.equal(first.checksumSkippedUnchanged, undefined);

  const second = await checkSummaryModelCache({
    userDataDir,
    platform: 'win32',
    arch: 'x64',
    modelId: 'summary-model',
    fsModule,
    catalog,
    verifyChecksum: true,
    verifyChecksumIfChanged: true,
  });
  assert.equal(second.checksumStatus, 'match');
  assert.equal(second.valid, true);
  assert.equal(second.checksumSkippedUnchanged, true);
});

test('summary runtime cache stays in userData and requires llama-cli', async () => {
  const fsModule = createMemoryFs();
  const artifact = getSummaryArtifactForPlatform(DEFAULT_SUMMARY_MODEL_ID, 'win32', 'x64');
  const runtimeDir = getSummaryRuntimeDir('/tmp/AvaNevis', artifact);
  const runtimeExecutable = getSummaryRuntimeExecutablePath('/tmp/AvaNevis', artifact, {
    executableName: 'llama-cli.exe',
  });
  const nestedRuntimeExecutable = path.join(runtimeDir, 'extract', 'nested', 'llama-cli.exe');

  assert.equal(runtimeDir, path.join('/tmp/AvaNevis', 'ai-addons', 'runtimes', 'llama-cpp', getSummaryRuntimeArtifactForPlatform('win32', 'x64', undefined, DEFAULT_SUMMARY_MODEL_ID).id));
  assert.equal(runtimeExecutable, path.join(runtimeDir, 'llama-cli.exe'));

  const missingCache = await checkSummaryRuntimeCache({
    userDataDir: '/tmp/AvaNevis',
    platform: 'win32',
    arch: 'x64',
    engine: 'pyannote',
    modelId: DEFAULT_SUMMARY_MODEL_ID,
    fsModule,
  });
  assert.equal(missingCache.valid, false);
  assert.equal(missingCache.partial, false);
  assert.equal(missingCache.reason, 'llama.cpp runtime is not installed.');

  fsModule.mkdirSync(path.join(runtimeDir, 'extract'));
  const partialCache = await checkSummaryRuntimeCache({
    userDataDir: '/tmp/AvaNevis',
    platform: 'win32',
    arch: 'x64',
    engine: 'pyannote',
    modelId: DEFAULT_SUMMARY_MODEL_ID,
    fsModule,
  });
  assert.equal(partialCache.installed, false);
  assert.equal(partialCache.partial, true);

  fsModule.mkdirSync(path.dirname(nestedRuntimeExecutable));
  fsModule.writeFileSync(nestedRuntimeExecutable, 'bin');
  fsModule.writeFileSync(runtimeExecutable, 'orphaned bin');
  const installedCache = await checkSummaryRuntimeCache({
    userDataDir: '/tmp/AvaNevis',
    platform: 'win32',
    arch: 'x64',
    engine: 'pyannote',
    modelId: DEFAULT_SUMMARY_MODEL_ID,
    fsModule,
  });
  assert.equal(installedCache.installed, true);
  assert.equal(installedCache.executablePath, nestedRuntimeExecutable);
  // The Windows runtime pins every extracted file, so this stand-in is not the pinned build.
  assert.equal(installedCache.valid, false);
});

test('validate summary model accepts installed model and runtime with matching checksum', async () => {
  const fsModule = createMemoryFs();
  const catalog = createCatalogWithPinnedSummaryArtifact({
    sha256: CHECKSUM_TARGET_SHA256,
  });
  const userDataDir = '/tmp/AvaNevis';
  const artifact = getSummaryArtifactForPlatform('summary-model', 'win32', 'x64', catalog);
  const artifactPath = getSummaryArtifactPath(userDataDir, artifact);
  fsModule.mkdirSync(path.dirname(artifactPath));
  fsModule.writeFileSync(artifactPath, 'checksum target\n');
  const runtimeExecutable = getSummaryRuntimeExecutablePath(userDataDir, artifact, catalog.summary.runtimeArtifacts['win32-x64']);
  fsModule.mkdirSync(path.dirname(runtimeExecutable));
  fsModule.writeFileSync(runtimeExecutable, 'bin');

  const status = await validateSummaryModel({
    userDataDir,
    platform: 'win32',
    arch: 'x64',
    modelId: 'summary-model',
    safeStorage: createSafeStorage(),
    fsModule,
    catalog,
  });

  assert.equal(status.features.summary.status, 'ready');
  assert.equal(status.features.summary.setupComplete, true);
  assert.equal(status.features.summary.cache.checksumStatus, 'match');
  assert.equal(status.features.summary.runtimeCache.installed, true);
});

test('ready summary status remains checksum-backed during passive refresh', async () => {
  const fsModule = createMemoryFs();
  const catalog = createCatalogWithPinnedSummaryArtifact({
    sha256: CHECKSUM_TARGET_SHA256,
  });
  const userDataDir = '/tmp/AvaNevis';
  const artifact = getSummaryArtifactForPlatform('summary-model', 'win32', 'x64', catalog);
  const artifactPath = getSummaryArtifactPath(userDataDir, artifact);
  fsModule.mkdirSync(path.dirname(artifactPath));
  fsModule.writeFileSync(artifactPath, 'tampered model\n');
  const runtimeExecutable = getSummaryRuntimeExecutablePath(userDataDir, artifact, catalog.summary.runtimeArtifacts['win32-x64']);
  fsModule.mkdirSync(path.dirname(runtimeExecutable));
  fsModule.writeFileSync(runtimeExecutable, 'bin');
  await validateSummaryModel({
    userDataDir,
    platform: 'win32',
    arch: 'x64',
    modelId: 'summary-model',
    safeStorage: createSafeStorage(),
    fsModule,
    catalog,
  });

  const status = await checkAiAddonSetupStatus({ userDataDir, platform: 'win32', arch: 'x64', safeStorage: createSafeStorage(), fsModule, catalog });

  assert.equal(status.features.summary.status, 'error');
  assert.equal(status.features.summary.setupComplete, false);
  assert.equal(status.features.summary.cache.checksumStatus, 'mismatch');
});

test('passive summary status keeps healthy setup complete without rehashing model', async () => {
  const fsModule = createMemoryFs();
  const catalog = createCatalogWithPinnedSummaryArtifact({
    sha256: CHECKSUM_TARGET_SHA256,
  });
  const userDataDir = '/tmp/AvaNevis';
  const artifact = getSummaryArtifactForPlatform('summary-model', 'win32', 'x64', catalog);
  const artifactPath = getSummaryArtifactPath(userDataDir, artifact);
  fsModule.mkdirSync(path.dirname(artifactPath));
  fsModule.writeFileSync(artifactPath, 'checksum target\n');
  const runtimeExecutable = getSummaryRuntimeExecutablePath(userDataDir, artifact, catalog.summary.runtimeArtifacts['win32-x64']);
  fsModule.mkdirSync(path.dirname(runtimeExecutable));
  fsModule.writeFileSync(runtimeExecutable, 'bin');
  await validateSummaryModel({
    userDataDir,
    platform: 'win32',
    arch: 'x64',
    modelId: 'summary-model',
    safeStorage: createSafeStorage(),
    fsModule,
    catalog,
  });
  const originalReadFileSync = fsModule.readFileSync.bind(fsModule);
  fsModule.readFileSync = (filePath, encoding) => {
    if (filePath === artifactPath) {
      throw new Error('passive status should not hash model artifact');
    }
    return originalReadFileSync(filePath, encoding);
  };

  const status = await checkAiAddonSetupStatus({ userDataDir, platform: 'win32', arch: 'x64', safeStorage: createSafeStorage(), fsModule, catalog });

  assert.equal(status.features.summary.status, 'ready');
  assert.equal(status.features.summary.setupComplete, true);
  assert.equal(status.features.summary.cache.checksumStatus, 'notChecked');
});

test('validate summary model smoke-tests runtime before ready state', async () => {
  const fsModule = createMemoryFs();
  const catalog = createCatalogWithPinnedSummaryArtifact({
    sha256: CHECKSUM_TARGET_SHA256,
  });
  const userDataDir = '/tmp/AvaNevis';
  const artifact = getSummaryArtifactForPlatform('summary-model', 'win32', 'x64', catalog);
  const artifactPath = getSummaryArtifactPath(userDataDir, artifact);
  fsModule.mkdirSync(path.dirname(artifactPath));
  fsModule.writeFileSync(artifactPath, 'checksum target\n');
  const runtimeExecutable = getSummaryRuntimeExecutablePath(userDataDir, artifact, catalog.summary.runtimeArtifacts['win32-x64']);
  fsModule.mkdirSync(path.dirname(runtimeExecutable));
  fsModule.writeFileSync(runtimeExecutable, 'bin');
  const validations = [];

  const status = await validateSummaryModel({
    userDataDir,
    platform: 'win32',
    arch: 'x64',
    modelId: 'summary-model',
    safeStorage: createSafeStorage(),
    fsModule,
    catalog,
    runtimeValidator: async (payload) => validations.push(payload),
  });

  assert.equal(status.features.summary.status, 'ready');
  assert.equal(validations.length, 1);
  assert.equal(validations[0].modelId, 'summary-model');
  assert.equal(validations[0].cache.artifactPath, artifactPath);
});

test('validate summary model reports smoke-test failure', async () => {
  const fsModule = createMemoryFs();
  const catalog = createCatalogWithPinnedSummaryArtifact({
    sha256: CHECKSUM_TARGET_SHA256,
  });
  const userDataDir = '/tmp/AvaNevis';
  const artifact = getSummaryArtifactForPlatform('summary-model', 'win32', 'x64', catalog);
  const artifactPath = getSummaryArtifactPath(userDataDir, artifact);
  fsModule.mkdirSync(path.dirname(artifactPath));
  fsModule.writeFileSync(artifactPath, 'checksum target\n');
  const runtimeExecutable = getSummaryRuntimeExecutablePath(userDataDir, artifact, catalog.summary.runtimeArtifacts['win32-x64']);
  fsModule.mkdirSync(path.dirname(runtimeExecutable));
  fsModule.writeFileSync(runtimeExecutable, 'bin');

  const status = await validateSummaryModel({
    userDataDir,
    platform: 'win32',
    arch: 'x64',
    modelId: 'summary-model',
    safeStorage: createSafeStorage(),
    fsModule,
    catalog,
    runtimeValidator: async () => {
      throw new Error('llama.cpp runtime smoke validation failed.');
    },
  });

  assert.equal(status.features.summary.status, 'error');
  assert.match(status.features.summary.error, /smoke validation failed/);
  assert.equal(status.features.summary.setupComplete, false);
});

test('setup summary model uses pinned default metadata and fails if runtime install fails', async () => {
  const progress = [];
  const status = await setupSummaryModel({
    userDataDir: '/tmp/AvaNevis',
    platform: 'win32',
    arch: 'x64',
    engine: 'pyannote',
    safeStorage: createSafeStorage(),
    fsModule: createMemoryFs(),
    emitProgress: (event) => progress.push(event),
    downloader: async ({ destinationPath }) => {
      throw new Error(`unexpected download ${destinationPath}`);
    },
  });

  assert.equal(status.features.summary.status, 'error');
  assert.match(status.features.summary.error, /unexpected download/);
  assert.equal(progress.at(-1).status, 'error');
});

test('setup summary model downloads explicit runtime and model artifacts only when metadata is pinned', async () => {
  const fsModule = createMemoryFs();
  const catalog = createCatalogWithPinnedSummaryArtifact({
    sha256: CHECKSUM_TARGET_SHA256,
  });
  const downloadedUrls = [];
  const runtimeArtifact = catalog.summary.runtimeArtifacts['win32-x64'];
  const artifact = getSummaryArtifactForPlatform('summary-model', 'win32', 'x64', catalog);
  const nestedRuntimeExecutable = path.join(getSummaryRuntimeDir('/tmp/AvaNevis', artifact), 'extract', 'nested', 'llama-cli.exe');
  const status = await setupSummaryModel({
    userDataDir: '/tmp/AvaNevis',
    platform: 'win32',
    arch: 'x64',
    engine: 'pyannote',
    modelId: 'summary-model',
    profile: 'detailed',
    safeStorage: createSafeStorage(),
    fsModule,
    catalog,
    downloader: async ({ url, destinationPath, onProgress }) => {
      downloadedUrls.push(url);
      fsModule.writeFileSync(destinationPath, url.endsWith('/runtime.zip') ? 'runtime archive\n' : 'checksum target\n');
      onProgress({ percent: 50 });
    },
    extractor: async (_archivePath, extractDir) => {
      fsModule.writeFileSync(path.join(extractDir, 'nested', 'llama-cli.exe'), 'bin');
    },
  });

  assert.deepEqual(downloadedUrls, ['https://github.com/example/runtime.zip', 'https://huggingface.co/example/model.gguf']);
  assert.equal(status.features.summary.status, 'ready');
  assert.equal(status.features.summary.profile, 'detailed');
  assert.equal(status.features.summary.setupComplete, true);
  assert.equal(status.features.summary.runtimeCache.valid, true);
  assert.equal(status.features.summary.runtimeCache.executablePath, nestedRuntimeExecutable);
  assert.equal(fsModule.existsSync(getSummaryRuntimeArchivePath('/tmp/AvaNevis', artifact, runtimeArtifact.artifacts[0])), false);
  assert.equal(fsModule.existsSync(getSummaryRuntimeExecutablePath('/tmp/AvaNevis', artifact, runtimeArtifact)), false);
});

test('setup summary model uses Hugging Face downloader for pinned Hugging Face model artifacts', async () => {
  const fsModule = createMemoryFs();
  const catalog = createCatalogWithPinnedSummaryArtifact({
    sha256: CHECKSUM_TARGET_SHA256,
  });
  const runtimeArtifact = catalog.summary.runtimeArtifacts['win32-x64'];
  const artifact = getSummaryArtifactForPlatform('summary-model', 'win32', 'x64', catalog);
  const calls = [];
  const status = await setupSummaryModel({
    userDataDir: '/tmp/AvaNevis',
    platform: 'win32',
    arch: 'x64',
    engine: 'pyannote',
    modelId: 'summary-model',
    safeStorage: createSafeStorage(),
    fsModule,
    catalog,
    pythonExe: '/python/python.exe',
    backendPath: '/app/backend',
    downloader: async ({ url, destinationPath }) => {
      calls.push({ type: 'generic', url });
      fsModule.writeFileSync(destinationPath, 'runtime archive\n');
    },
    huggingFaceDownloader: async ({ artifact: downloadedArtifact, destinationPath, userDataDir, pythonExe, backendPath, onProgress }) => {
      calls.push({ type: 'huggingface', artifact: downloadedArtifact, userDataDir, pythonExe, backendPath });
      assert.equal(downloadedArtifact.sha256, CHECKSUM_TARGET_SHA256);
      fsModule.writeFileSync(destinationPath, 'checksum target\n');
      onProgress({ downloaded: 1234, total: 1234, percent: 100 });
    },
    extractor: async (_archivePath, extractDir) => {
      fsModule.writeFileSync(path.join(extractDir, 'llama-cli.exe'), 'bin');
    },
  });

  assert.deepEqual(calls.map((call) => call.type), ['generic', 'huggingface']);
  assert.equal(calls[1].artifact.source.repo, 'example/model');
  assert.equal(calls[1].pythonExe, '/python/python.exe');
  assert.equal(calls[1].backendPath, '/app/backend');
  assert.equal(status.features.summary.status, 'ready');
});

test('downloadHuggingFaceSummaryArtifact shows the plain message and keeps the raw reason for the log', async (t) => {
  const warnings = [];
  t.mock.method(console, 'warn', (...args) => warnings.push(args.join(' ')));
  const fsModule = createMemoryFs();
  const catalog = createCatalogWithPinnedSummaryArtifact({ sha256: CHECKSUM_TARGET_SHA256 });
  const artifact = getSummaryArtifactForPlatform('summary-model', 'win32', 'x64', catalog);
  const message = 'Download failed: could not connect to huggingface.co. Check your connection and try again.';
  fsModule.__spawn = () => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    setImmediate(() => {
      child.stderr.emit('data', 'hub noise https://cdn.example/model?X-Signature=abc\n');
      child.stderr.emit('data', 'ERROR: ConnectError: certificate verify failed token=abc123\n');
      child.stdout.emit('data', `${JSON.stringify({ type: 'error', code: 'CONNECTION_FAILED', message })}\n`);
      child.emit('close', 1);
    });
    return child;
  };
  await assert.rejects(
    downloadHuggingFaceSummaryArtifact({
      artifact, destinationPath: '/tmp/model.gguf', userDataDir: '/tmp', pythonExe: '/python', backendPath: '/app/backend', fsModule,
    }),
    (error) => {
      assert.equal(error.message, message);
      assert.equal(error.code, 'CONNECTION_FAILED');
      assert.equal(error.cause.message, 'ConnectError: certificate verify failed token=[redacted-token]');
      return true;
    },
  );
  assert.deepEqual(warnings, [
    'Hugging Face model download failed: ConnectError: certificate verify failed token=[redacted-token]',
  ]);
});

test('downloadHuggingFaceSummaryArtifact forwards progress metadata and ignores result lines', async () => {
  const fsModule = createMemoryFs();
  const catalog = createCatalogWithPinnedSummaryArtifact({ sha256: CHECKSUM_TARGET_SHA256 });
  const artifact = getSummaryArtifactForPlatform('summary-model', 'win32', 'x64', catalog);
  fsModule.writeFileSync('/tmp/model.gguf', 'fixture');
  fsModule.__spawn = () => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    setImmediate(() => {
      child.stdout.emit('data', `${JSON.stringify({
        type: 'progress',
        phase: 'downloading',
        message: 'Downloading',
        downloadedBytes: 500,
        totalBytes: 1000,
        percent: 50,
      })}\n${JSON.stringify({
        type: 'result',
        status: 'ok',
        path: '/tmp/model.gguf',
        sizeBytes: 1000,
      })}\n`);
      child.emit('close', 0);
    });
    return child;
  };
  const updates = [];
  await downloadHuggingFaceSummaryArtifact({
    artifact,
    destinationPath: '/tmp/model.gguf',
    expectedSizeBytes: 1000,
    userDataDir: '/tmp',
    pythonExe: '/python',
    backendPath: '/app/backend',
    fsModule,
    onProgress: (p) => updates.push(p),
  });
  assert.equal(updates.length, 1);
  assert.deepEqual(updates[0], {
    downloaded: 500,
    total: 1000,
    percent: 50,
    phase: 'downloading',
    message: 'Downloading',
  });
});

test('setupSummaryModel keeps validating phase and avoids 100->95 percent regression after HF download', async () => {
  const fsModule = createMemoryFs();
  const catalog = createCatalogWithPinnedSummaryArtifact({ sha256: CHECKSUM_TARGET_SHA256 });
  const events = [];
  await setupSummaryModel({
    userDataDir: '/tmp/AvaNevis',
    platform: 'win32',
    arch: 'x64',
    engine: 'pyannote',
    modelId: 'summary-model',
    safeStorage: createSafeStorage(),
    fsModule,
    catalog,
    pythonExe: '/python/python.exe',
    backendPath: '/app/backend',
    emitProgress: (event) => events.push(event),
    downloader: async ({ destinationPath }) => {
      fsModule.writeFileSync(destinationPath, 'runtime archive\n');
    },
    huggingFaceDownloader: async ({ destinationPath, onProgress }) => {
      onProgress({ downloaded: 600, total: 1234, percent: 48.62, phase: 'downloading' });
      onProgress({ downloaded: 1234, total: 1234, percent: 100, phase: 'validating' });
      fsModule.writeFileSync(destinationPath, 'checksum target\n');
    },
    extractor: async (_archivePath, extractDir) => {
      fsModule.writeFileSync(path.join(extractDir, 'llama-cli.exe'), 'bin');
    },
  });
  const validatingEvents = events.filter((e) => e.phase === 'validating' && e.message === 'Verifying the Summaries & Chat model download…');
  assert.ok(validatingEvents.length >= 2);
  const postDownloadValidating = events.find((e) => e.message === 'Checking the Summaries & Chat model…');
  assert.equal(postDownloadValidating.percent, 100);
});

test('downloadHuggingFaceSummaryArtifact handles CRLF split across chunks and suppresses progress after abort', async () => {
  const fsModule = createMemoryFs();
  const catalog = createCatalogWithPinnedSummaryArtifact({ sha256: CHECKSUM_TARGET_SHA256 });
  const artifact = getSummaryArtifactForPlatform('summary-model', 'win32', 'x64', catalog);
  fsModule.writeFileSync('/tmp/model.gguf', 'fixture');

  const crlfLine = JSON.stringify({
    type: 'progress',
    phase: 'downloading',
    message: 'Downloading',
    downloadedBytes: 250,
    totalBytes: 1000,
    percent: 25,
  });
  fsModule.__spawn = () => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    setImmediate(() => {
      // Split \r\n across two chunks.
      child.stdout.emit('data', `${crlfLine}\r`);
      child.stdout.emit('data', '\n');
      child.emit('close', 0);
    });
    return child;
  };
  const updates = [];
  await downloadHuggingFaceSummaryArtifact({
    artifact,
    destinationPath: '/tmp/model.gguf',
    expectedSizeBytes: 1000,
    userDataDir: '/tmp',
    pythonExe: '/python',
    backendPath: '/app/backend',
    fsModule,
    onProgress: (p) => updates.push(p),
  });
  assert.equal(updates.length, 1);
  assert.equal(updates[0].percent, 25);

  // Now verify cancelSignal.abort() suppresses both in-flight and buffered close-time stdout progress.
  const controller = new AbortController();
  const canceledUpdates = [];
  let killCalled = false;
  const cancelChild = new EventEmitter();
  cancelChild.stdout = new EventEmitter();
  cancelChild.stderr = new EventEmitter();
  cancelChild.exitCode = null;
  cancelChild.signalCode = null;
  cancelChild.kill = () => {
    killCalled = true;
    setImmediate(() => {
      cancelChild.stdout.emit('data', JSON.stringify({
        type: 'progress',
        phase: 'downloading',
        message: 'Downloading',
        downloadedBytes: 500,
        totalBytes: 1000,
        percent: 50,
      }));
      cancelChild.emit('close', null, 'SIGTERM');
    });
    return true;
  };
  fsModule.__spawn = () => cancelChild;
  const cancelPromise = downloadHuggingFaceSummaryArtifact({
    artifact,
    destinationPath: '/tmp/model.gguf',
    expectedSizeBytes: 1000,
    userDataDir: '/tmp',
    pythonExe: '/python',
    backendPath: '/app/backend',
    fsModule,
    cancelSignal: controller.signal,
    onProgress: (p) => canceledUpdates.push(p),
  });
  controller.abort();
  await assert.rejects(cancelPromise, /cancelled/i);
  assert.equal(killCalled, true);
  assert.equal(canceledUpdates.length, 0);
});

test('setupSummaryModel emits strictly non-decreasing percent across multi-archive runtime and HF model download', async () => {
  const fsModule = createMemoryFs();
  const catalog = createCatalogWithPinnedSummaryArtifact({ sha256: CHECKSUM_TARGET_SHA256 });
  const archive1Bytes = Buffer.from('runtime archive 1\n');
  const archive2Bytes = Buffer.from('runtime archive 2\n');
  const archive1Sha = crypto.createHash('sha256').update(archive1Bytes).digest('hex');
  const archive2Sha = crypto.createHash('sha256').update(archive2Bytes).digest('hex');
  catalog.summary.runtimeArtifacts['win32-x64'].artifacts = [
    {
      fileName: 'runtime-part1.zip',
      archiveFormat: 'zip',
      sha256: archive1Sha,
      sizeBytes: 100,
      downloadUrl: 'https://github.com/example/runtime-part1.zip',
    },
    {
      fileName: 'runtime-part2.zip',
      archiveFormat: 'zip',
      sha256: archive2Sha,
      sizeBytes: 300,
      downloadUrl: 'https://github.com/example/runtime-part2.zip',
    },
  ];

  const events = [];
  await setupSummaryModel({
    userDataDir: '/tmp/AvaNevis',
    platform: 'win32',
    arch: 'x64',
    engine: 'pyannote',
    modelId: 'summary-model',
    safeStorage: createSafeStorage(),
    fsModule,
    catalog,
    pythonExe: '/python/python.exe',
    backendPath: '/app/backend',
    emitProgress: (event) => events.push(event),
    downloader: async ({ url, destinationPath, expectedSizeBytes, onProgress }) => {
      onProgress({ downloaded: Math.floor(expectedSizeBytes / 2), total: expectedSizeBytes, percent: 50 });
      onProgress({ downloaded: expectedSizeBytes, total: expectedSizeBytes, percent: 100 });
      fsModule.writeFileSync(destinationPath, url.includes('part1') ? archive1Bytes : archive2Bytes);
    },
    huggingFaceDownloader: async ({ destinationPath, onProgress }) => {
      onProgress({ downloaded: 0, total: 1234, percent: 0, phase: 'downloading' });
      onProgress({ downloaded: 617, total: 1234, percent: 50, phase: 'downloading' });
      onProgress({ downloaded: 1234, total: 1234, percent: 100, phase: 'validating' });
      fsModule.writeFileSync(destinationPath, 'checksum target\n');
    },
    extractor: async (_archivePath, extractDir) => {
      fsModule.writeFileSync(path.join(extractDir, 'llama-cli.exe'), 'bin');
    },
  });

  const percents = events.map((e) => e.percent).filter((p) => Number.isFinite(p));
  assert.ok(percents.length >= 8);
  assert.equal(percents[0], 0);
  assert.equal(percents.at(-1), 100);
  assert.equal(events.at(-1).phase, 'ready');
  for (let i = 1; i < percents.length; i += 1) {
    assert.ok(
      percents[i] >= percents[i - 1],
      `Expected non-decreasing percent at index ${i}: ${percents[i - 1]} -> ${percents[i]}`,
    );
  }
});

test('setup summary model records downloader failures and removes temp model downloads', async () => {
  const fsModule = createMemoryFs();
  const catalog = createCatalogWithPinnedSummaryArtifact({
    sha256: CHECKSUM_TARGET_SHA256,
  });
  const artifact = getSummaryArtifactForPlatform('summary-model', 'win32', 'x64', catalog);
  const tempModelPath = `${getSummaryArtifactPath('/tmp/AvaNevis', artifact)}.download`;

  const status = await setupSummaryModel({
    userDataDir: '/tmp/AvaNevis',
    platform: 'win32',
    arch: 'x64',
    engine: 'pyannote',
    modelId: 'summary-model',
    safeStorage: createSafeStorage(),
    fsModule,
    catalog,
    downloader: async ({ url, destinationPath }) => {
      if (url.endsWith('/runtime.zip')) {
        fsModule.writeFileSync(destinationPath, 'runtime archive\n');
        return;
      }
      fsModule.writeFileSync(destinationPath, 'partial model');
      throw new Error('network timeout');
    },
    extractor: async (_archive, extractDir) => fsModule.writeFileSync(
      path.join(extractDir, 'llama-cli.exe'),
      'bin',
    ),
  });

  assert.equal(status.features.summary.status, 'error');
  assert.match(status.features.summary.error, /network timeout/);
  assert.equal(fsModule.existsSync(tempModelPath), false);
});

test('setup summary model cancellation cleans partial cache and resets state', async () => {
  const fsModule = createMemoryFs();
  const catalog = createCatalogWithPinnedSummaryArtifact({
    sha256: CHECKSUM_TARGET_SHA256,
  });
  const artifact = getSummaryArtifactForPlatform('summary-model', 'win32', 'x64', catalog);
  const controller = new AbortController();

  const status = await setupSummaryModel({
    userDataDir: '/tmp/AvaNevis',
    platform: 'win32',
    arch: 'x64',
    engine: 'pyannote',
    modelId: 'summary-model',
    safeStorage: createSafeStorage(),
    fsModule,
    catalog,
    cancelSignal: controller.signal,
    downloader: async ({ url, destinationPath }) => {
      fsModule.writeFileSync(destinationPath, url.endsWith('/runtime.zip') ? 'runtime archive\n' : 'partial model');
      if (!url.endsWith('/runtime.zip')) {
        controller.abort();
      }
    },
    extractor: async (_archive, extractDir) => fsModule.writeFileSync(
      path.join(extractDir, 'llama-cli.exe'),
      'bin',
    ),
  });

  assert.equal(status.features.summary.status, 'notConfigured');
  assert.equal(status.features.summary.error, null);
  assert.equal(fsModule.existsSync(getSummaryArtifactPath('/tmp/AvaNevis', artifact)), false);
  assert.ok(fsModule.removed.includes(getSummaryRuntimeDir('/tmp/AvaNevis', artifact)));
});

test('summary setup cancels an in-progress runtime extractor through its cancellation signal', async () => {
  const fsModule = createMemoryFs();
  const catalog = createCatalogWithPinnedSummaryArtifact({
    sha256: CHECKSUM_TARGET_SHA256,
  });
  const runtimeBytes = Buffer.from('runtime archive\n');
  catalog.summary.runtimeArtifacts['win32-x64'].artifacts[0].sha256 = crypto
    .createHash('sha256').update(runtimeBytes).digest('hex');
  catalog.summary.runtimeArtifacts['win32-x64'].artifacts[0].sizeBytes = runtimeBytes.length;
  const controller = new AbortController();
  let extractorStarted = false;

  const status = await setupSummaryModel({
    userDataDir: '/tmp/AvaNevis',
    platform: 'win32',
    arch: 'x64',
    engine: 'pyannote',
    modelId: 'summary-model',
    safeStorage: createSafeStorage(),
    fsModule,
    catalog,
    cancelSignal: controller.signal,
    downloader: async ({ url, destinationPath }) => {
      fsModule.writeFileSync(destinationPath, url.endsWith('/runtime.zip')
        ? runtimeBytes
        : 'checksum target\n');
    },
    extractor: async (_archivePath, _extractDir, _archiveFormat, { cancelSignal }) => {
      extractorStarted = true;
      return new Promise((_resolve, reject) => {
        cancelSignal.addEventListener('abort', () => {
          const error = new Error('Summaries & Chat setup was cancelled.');
          error.name = 'AbortError';
          reject(error);
        }, { once: true });
        controller.abort();
      });
    },
  });

  assert.equal(extractorStarted, true);
  assert.equal(status.features.summary.status, 'notConfigured');
  assert.equal(status.features.summary.error, null);
});

test('summary model cancellation preserves a previously valid runtime', async () => {
  const fsModule = createMemoryFs();
  const catalog = createCatalogWithPinnedSummaryArtifact({
    sha256: CHECKSUM_TARGET_SHA256,
  });
  const userDataDir = '/tmp/AvaNevis';
  const artifact = getSummaryArtifactForPlatform('summary-model', 'win32', 'x64', catalog);
  const artifactPath = getSummaryArtifactPath(userDataDir, artifact);
  const runtimeExecutable = getSummaryRuntimeExecutablePath(userDataDir, artifact, catalog.summary.runtimeArtifacts['win32-x64']);
  fsModule.mkdirSync(path.dirname(artifactPath));
  fsModule.writeFileSync(artifactPath, 'corrupt previous model');
  fsModule.mkdirSync(path.dirname(runtimeExecutable));
  fsModule.writeFileSync(runtimeExecutable, 'previous runtime');
  const controller = new AbortController();

  const status = await setupSummaryModel({
    userDataDir,
    platform: 'win32',
    arch: 'x64',
    engine: 'pyannote',
    modelId: 'summary-model',
    safeStorage: createSafeStorage(),
    fsModule,
    catalog,
    cancelSignal: controller.signal,
    downloader: async ({ url, destinationPath }) => {
      if (url.endsWith('/runtime.zip')) {
        throw new Error('runtime should not be redownloaded');
      }
      fsModule.writeFileSync(destinationPath, 'partial model');
      controller.abort();
      const error = new Error('Summaries & Chat setup was cancelled.');
      error.name = 'AbortError';
      throw error;
    },
  });

  assert.equal(status.features.summary.status, 'notConfigured');
  assert.equal(status.features.summary.error, null);
  assert.equal(fsModule.existsSync(getSummaryArtifactPath(userDataDir, artifact)), false);
  assert.equal(fsModule.existsSync(runtimeExecutable), true);
  assert.equal(
    fsModule.removed.includes(getSummaryRuntimeDir(userDataDir, artifact)),
    false,
    'canceled model setup must not remove the previously valid runtime',
  );
});

test('summary smoke check failure preserves SHA-256-verified model and runtime for Check setup retry', async () => {
  const fsModule = createMemoryFs();
  const catalog = createCatalogWithPinnedSummaryArtifact({
    sha256: CHECKSUM_TARGET_SHA256,
  });
  const artifact = getSummaryArtifactForPlatform('summary-model', 'win32', 'x64', catalog);
  const artifactPath = getSummaryArtifactPath('/tmp/AvaNevis', artifact);
  const runtimeDir = getSummaryRuntimeDir('/tmp/AvaNevis', artifact, fsModule, catalog);

  const status = await setupSummaryModel({
    userDataDir: '/tmp/AvaNevis',
    platform: 'win32',
    arch: 'x64',
    engine: 'pyannote',
    modelId: 'summary-model',
    safeStorage: createSafeStorage(),
    fsModule,
    catalog,
    downloader: async ({ url, destinationPath }) => fsModule.writeFileSync(destinationPath, url.endsWith('/runtime.zip') ? 'runtime archive\n' : 'checksum target\n'),
    extractor: async (_archive, extractDir) => fsModule.writeFileSync(path.join(extractDir, 'llama-cli.exe'), 'bin'),
    runtimeValidator: async () => {
      throw new Error('missing CUDA DLL');
    },
  });

  assert.equal(status.features.summary.status, 'error');
  assert.match(status.features.summary.error, /missing CUDA DLL/);
  assert.equal(fsModule.existsSync(artifactPath), true);
  assert.equal(fsModule.existsSync(path.join(runtimeDir, 'extract', 'llama-cli.exe')), true);
  assert.equal(fsModule.removed.includes(runtimeDir), false);

  const retried = await validateSummaryModel({
    userDataDir: '/tmp/AvaNevis',
    platform: 'win32',
    arch: 'x64',
    modelId: 'summary-model',
    safeStorage: createSafeStorage(),
    fsModule,
    catalog,
    runtimeValidator: async () => ({ ok: true }),
  });
  assert.equal(retried.features.summary.status, 'ready');
  assert.equal(retried.features.summary.setupComplete, true);
});

test('summary cancellation during validation preserves pre-existing ready cache', async () => {
  const fsModule = createMemoryFs();
  const catalog = createCatalogWithPinnedSummaryArtifact({
    sha256: CHECKSUM_TARGET_SHA256,
  });
  const artifact = getSummaryArtifactForPlatform('summary-model', 'win32', 'x64', catalog);
  const artifactPath = getSummaryArtifactPath('/tmp/AvaNevis', artifact);
  const runtimeExecutable = path.join(getSummaryRuntimeDir('/tmp/AvaNevis', artifact), 'extract', 'llama-cli.exe');
  fsModule.mkdirSync(path.dirname(artifactPath));
  fsModule.mkdirSync(path.dirname(runtimeExecutable));
  fsModule.writeFileSync(artifactPath, 'checksum target\n');
  fsModule.writeFileSync(runtimeExecutable, 'bin');
  const controller = new AbortController();

  const status = await setupSummaryModel({
    userDataDir: '/tmp/AvaNevis',
    platform: 'win32',
    arch: 'x64',
    engine: 'pyannote',
    modelId: 'summary-model',
    safeStorage: createSafeStorage(),
    fsModule,
    catalog,
    cancelSignal: controller.signal,
    runtimeValidator: async () => {
      controller.abort();
      const error = new Error('aborted');
      error.name = 'AbortError';
      throw error;
    },
  });

  assert.equal(status.features.summary.status, 'ready');
  assert.equal(fsModule.existsSync(artifactPath), true);
  assert.equal(fsModule.existsSync(runtimeExecutable), true);
  assert.equal(fsModule.removed.length, 0);
  assert.match(status.features.summary.lastValidation.message, /Existing local model and runtime were kept/);
});

test('summary cancellation during validation preserves a valid model when runtime was incomplete', async () => {
  const fsModule = createMemoryFs();
  const catalog = createCatalogWithPinnedSummaryArtifact({
    sha256: CHECKSUM_TARGET_SHA256,
  });
  const userDataDir = '/tmp/AvaNevis';
  const artifact = getSummaryArtifactForPlatform('summary-model', 'win32', 'x64', catalog);
  const artifactPath = getSummaryArtifactPath(userDataDir, artifact);
  const runtimeDir = getSummaryRuntimeDir(userDataDir, artifact);
  fsModule.mkdirSync(path.dirname(artifactPath));
  fsModule.writeFileSync(artifactPath, 'checksum target\n');
  const controller = new AbortController();

  const status = await setupSummaryModel({
    userDataDir,
    platform: 'win32',
    arch: 'x64',
    engine: 'pyannote',
    modelId: 'summary-model',
    safeStorage: createSafeStorage(),
    fsModule,
    catalog,
    cancelSignal: controller.signal,
    downloader: async ({ destinationPath }) => fsModule.writeFileSync(destinationPath, 'runtime archive\n'),
    extractor: async (_archive, extractDir) => fsModule.writeFileSync(
      path.join(extractDir, 'llama-cli.exe'),
      'bin',
    ),
    runtimeValidator: async () => {
      controller.abort();
      const error = new Error('aborted');
      error.name = 'AbortError';
      throw error;
    },
  });

  assert.equal(status.features.summary.status, 'notConfigured');
  assert.equal(fsModule.existsSync(artifactPath), true);
  assert.equal(fsModule.existsSync(runtimeDir), false);
});

test('summary cancellation during validation preserves a valid runtime when model was incomplete', async () => {
  const fsModule = createMemoryFs();
  const catalog = createCatalogWithPinnedSummaryArtifact({
    sha256: CHECKSUM_TARGET_SHA256,
  });
  const userDataDir = '/tmp/AvaNevis';
  const artifact = getSummaryArtifactForPlatform('summary-model', 'win32', 'x64', catalog);
  const artifactPath = getSummaryArtifactPath(userDataDir, artifact);
  const runtimeDir = getSummaryRuntimeDir(userDataDir, artifact);
  const runtimeExecutable = path.join(runtimeDir, 'extract', 'llama-cli.exe');
  fsModule.mkdirSync(path.dirname(runtimeExecutable));
  fsModule.writeFileSync(runtimeExecutable, 'bin');
  const controller = new AbortController();

  const status = await setupSummaryModel({
    userDataDir,
    platform: 'win32',
    arch: 'x64',
    engine: 'pyannote',
    modelId: 'summary-model',
    safeStorage: createSafeStorage(),
    fsModule,
    catalog,
    cancelSignal: controller.signal,
    downloader: async ({ destinationPath }) => fsModule.writeFileSync(destinationPath, 'checksum target\n'),
    runtimeValidator: async () => {
      controller.abort();
      const error = new Error('aborted');
      error.name = 'AbortError';
      throw error;
    },
  });

  assert.equal(status.features.summary.status, 'notConfigured');
  assert.equal(fsModule.existsSync(artifactPath), false);
  assert.equal(fsModule.existsSync(runtimeExecutable), true);
});

test('remove summary model clears cache and manifest state', async () => {
  const fsModule = createMemoryFs();
  const catalog = createCatalogWithPinnedSummaryArtifact({
    sha256: CHECKSUM_TARGET_SHA256,
  });
  await setupSummaryModel({
    userDataDir: '/tmp/AvaNevis',
    platform: 'win32',
    arch: 'x64',
    engine: 'pyannote',
    modelId: 'summary-model',
    safeStorage: createSafeStorage(),
    fsModule,
    catalog,
    downloader: async ({ url, destinationPath }) => fsModule.writeFileSync(destinationPath, url.endsWith('/runtime.zip') ? 'runtime archive\n' : 'checksum target\n'),
    extractor: async (_archive, extractDir) => fsModule.writeFileSync(
      path.join(extractDir, 'llama-cli.exe'),
      'bin',
    ),
  });

  const status = await removeSummaryModel({
    userDataDir: '/tmp/AvaNevis',
    platform: 'win32',
    arch: 'x64',
    engine: 'pyannote',
    modelId: 'summary-model',
    safeStorage: createSafeStorage(),
    fsModule,
    catalog,
  });

  assert.equal(status.features.summary.status, 'notConfigured');
  assert.equal(status.features.summary.setupComplete, false);
  assert.ok(fsModule.removed.some((targetPath) => targetPath.includes(path.join('models', 'summary'))));
});

function createSpeakrsTestCatalog({
  platformKey = 'win32-x64',
  fileName = 'model.bin',
  sha256 = SPEAKRS_TEST_SHA256,
  sizeBytes = SPEAKRS_TEST_BYTES.length,
  downloadUrl = 'https://github.com/AmirArshad/meeting-transcriber/releases/download/speakrs-test/speakrs-models-test.tar.gz',
} = {}) {
  const [platform, arch] = platformKey.split('-');
  return {
    version: 1,
    diarization: {
      defaultModelId: SPEAKRS_DIARIZATION_MODEL_ID,
      models: [
        {
          id: SPEAKRS_DIARIZATION_MODEL_ID,
          engine: 'speakrs',
          tokenRequired: false,
          runtime: {
            type: 'native-cli',
            executableName: 'speakrs-cli',
            modeByPlatform: { [platformKey]: platform === 'win32' ? 'cuda' : 'coreml' },
          },
          packRevision: '5d24ffee75f13fb061fa6d10944a64e2dc1d5e6f',
          packArtifacts: {
            [platformKey]: [
              {
                id: 'speakrs-models-test',
                kind: 'model-pack',
                fileName: 'speakrs-models-test.tar.gz',
                archiveFormat: 'tar.gz',
                sha256,
                sizeBytes,
                downloadUrl,
                requiredFiles: [
                  {
                    path: fileName,
                    fileName,
                    sha256,
                    sizeBytes,
                  },
                ],
              },
              ...(platform === 'win32' ? [{
                id: 'speakrs-runtime-test',
                kind: 'ort-archive',
                fileName: 'speakrs-runtime-test.zip',
                archiveFormat: 'zip',
                sha256,
                sizeBytes,
                downloadUrl: 'https://github.com/AmirArshad/meeting-transcriber/releases/download/speakrs-test/speakrs-runtime-test.zip',
                keepFileNames: [
                  'onnxruntime.dll',
                  'onnxruntime_providers_shared.dll',
                  'onnxruntime_providers_cuda.dll',
                  'cudart64_12.dll',
                  'cufft64_11.dll',
                ],
                extractedFiles: Object.fromEntries([
                  'onnxruntime.dll',
                  'onnxruntime_providers_shared.dll',
                  'onnxruntime_providers_cuda.dll',
                  'cudart64_12.dll',
                  'cufft64_11.dll',
                ].map((name) => {
                  const contents = Buffer.from(`MZ-${name}`);
                  return [name, {
                    sha256: crypto.createHash('sha256').update(contents).digest('hex'),
                    sizeBytes: contents.length,
                  }];
                })),
              }] : []),
            ],
          },
        },
      ],
    },
    summary: { defaultModelId: 'summary-model', runtimeArtifacts: {}, models: [{ id: 'summary-model' }] },
  };
}

function createSpeakrsTestExtractor(fsModule, modelPath = 'model.bin') {
  return async (_archivePath, destinationDir, _archiveFormat, options = {}) => {
    if (Array.isArray(options.includeFileNames)) {
      for (const fileName of options.includeFileNames) {
        fsModule.writeFileSync(path.resolve(destinationDir, fileName), Buffer.from(`MZ-${fileName}`));
      }
      return;
    }
    fsModule.writeFileSync(path.resolve(destinationDir, modelPath), SPEAKRS_TEST_BYTES);
  };
}

function writeSpeakrsCli(fsModule, userDataDir) {
  const cliPath = path.join(userDataDir, 'bin', process.platform === 'win32' ? 'speakrs-cli.exe' : 'speakrs-cli');
  fsModule.writeFileSync(cliPath, 'cli');
  return cliPath;
}

function createProtectedSiblingFiles(fsModule, userDataDir) {
  const cudaPip = path.join(userDataDir, 'Python', 'site-packages', 'nvidia-cublas-cu12', 'cublas64_12.dll');
  const whisperCache = path.join(userDataDir, '.cache', 'huggingface', 'hub', 'models--Systran--faster-whisper-small', 'model.bin');
  const bundledCli = path.join(userDataDir, 'resources', 'bin', 'speakrs-cli.exe');
  fsModule.writeFileSync(cudaPip, 'cublas');
  fsModule.writeFileSync(whisperCache, 'whisper');
  fsModule.writeFileSync(bundledCli, 'bundled-cli');
  return { cudaPip, whisperCache, bundledCli };
}

test('diarization setup target resolves Speakrs and rejects non-Speakrs engines', () => {
  const catalog = createSpeakrsTestCatalog();
  const legacyManifest = {
    features: {
      diarization: {
        engine: 'pyannote',
        modelId: 'pyannote/speaker-diarization-community-1',
      },
    },
  };

  assert.deepEqual(
    resolveDiarizationSetupTarget({ manifest: legacyManifest, catalog }),
    { engine: 'speakrs', modelId: SPEAKRS_DIARIZATION_MODEL_ID },
  );
  assert.deepEqual(
    resolveDiarizationSetupTarget({
      engine: 'speakrs',
      modelId: 'pyannote/speaker-diarization-community-1',
      manifest: legacyManifest,
      catalog,
    }),
    { engine: 'speakrs', modelId: SPEAKRS_DIARIZATION_MODEL_ID },
  );
  assert.deepEqual(
    resolveDiarizationSetupTarget({
      modelId: SPEAKRS_DIARIZATION_MODEL_ID,
      manifest: legacyManifest,
      catalog,
    }),
    { engine: 'speakrs', modelId: SPEAKRS_DIARIZATION_MODEL_ID },
  );
  assert.deepEqual(
    resolveDiarizationSetupTarget({ manifest: { features: { diarization: {} } }, catalog }),
    { engine: 'speakrs', modelId: SPEAKRS_DIARIZATION_MODEL_ID },
  );
  assert.throws(
    () => resolveDiarizationSetupTarget({ engine: 'pyannote', manifest: legacyManifest, catalog }),
    (error) => error.code === 'UNKNOWN_DIARIZATION_ENGINE',
  );
  assert.throws(
    () => resolveDiarizationSetupTarget({ engine: 'unknown', manifest: legacyManifest, catalog }),
    (error) => error.code === 'UNKNOWN_DIARIZATION_ENGINE',
  );
});

test('token-free speakrs setup reaches ready and setupComplete without touching secure storage', async () => {
  const fsModule = createMemoryFs();
  const userDataDir = '/tmp/AvaNevis';
  const catalog = createSpeakrsTestCatalog();
  const cliPath = writeSpeakrsCli(fsModule, userDataDir);
  const downloadUrls = [];

  const status = await setupDiarizationAddon({
    userDataDir,
    platform: 'win32',
    arch: 'x64',
    engine: 'speakrs',
    fsModule,
    catalog,
    env: { SPEAKRS_CLI_PATH: cliPath },
    downloader: async ({ destinationPath, url }) => {
      downloadUrls.push(url);
      fsModule.writeFileSync(destinationPath, SPEAKRS_TEST_BYTES);
    },
    extractor: createSpeakrsTestExtractor(fsModule),
  });

  assert.equal(status.features.diarization.engine, 'speakrs');
  assert.equal(status.features.diarization.status, 'ready', JSON.stringify(status.features.diarization));
  assert.equal(status.features.diarization.setupComplete, true);
  assert.equal(status.features.diarization.cliPresent, true);
  assert.equal('tokenStatus' in status.features.diarization, false);
  assert.equal(downloadUrls.filter((url) => url.includes('speakrs-models-test.tar.gz')).length, 1);
  assert.equal(downloadUrls.some((url) => url.includes('huggingface.co')), false);
  assert.equal(fsModule.existsSync(getLegacyTokenPath(userDataDir)), false);
});

test('speakrs status refresh never exposes token metadata', async () => {
  const fsModule = createMemoryFs();
  const status = await checkAiAddonSetupStatus({
    userDataDir: '/tmp/AvaNevis',
    platform: 'win32',
    arch: 'x64',
    fsModule,
    catalog: createSpeakrsTestCatalog(),
  });

  assert.equal(status.features.diarization.engine, 'speakrs');
  assert.equal('tokenStatus' in status.features.diarization, false);
});

test('speakrs setup cancellation removes partial downloads', async () => {
  const fsModule = createMemoryFs();
  const userDataDir = '/tmp/AvaNevis';
  const catalog = createSpeakrsTestCatalog();
  const controller = new AbortController();

  const status = await setupDiarizationAddon({
    userDataDir,
    platform: 'win32',
    arch: 'x64',
    engine: 'speakrs',
    fsModule,
    catalog,
    cancelSignal: controller.signal,
    downloader: async ({ destinationPath }) => {
      fsModule.writeFileSync(destinationPath, SPEAKRS_TEST_BYTES);
      controller.abort();
      const error = new Error('Speaker Identification setup was cancelled.');
      error.name = 'AbortError';
      throw error;
    },
  });

  assert.equal(status.features.diarization.status, 'notConfigured');
  assert.equal(status.features.diarization.setupComplete, false);
  assert.equal(
    [...fsModule.files.keys()].some((filePath) => String(filePath).endsWith('.download')),
    false,
  );
});

test('speakrs checksum mismatch never reaches ready', async () => {
  const fsModule = createMemoryFs();
  const userDataDir = '/tmp/AvaNevis';
  const catalog = createSpeakrsTestCatalog();
  const cliPath = writeSpeakrsCli(fsModule, userDataDir);

  const status = await setupDiarizationAddon({
    userDataDir,
    platform: 'win32',
    arch: 'x64',
    engine: 'speakrs',
    fsModule,
    catalog,
    env: { SPEAKRS_CLI_PATH: cliPath },
    downloader: async ({ destinationPath }) => fsModule.writeFileSync(destinationPath, Buffer.from('tampered')),
  });

  assert.equal(status.features.diarization.status, 'error');
  assert.equal(status.features.diarization.setupComplete, false);
  assert.match(status.features.diarization.error, /checksum/i);
});

test('setup speakrs cleans up legacy diarization trees and token file while keeping shared CUDA and Whisper caches', async () => {
  const fsModule = createMemoryFs();
  const userDataDir = '/tmp/AvaNevis';
  const catalog = createSpeakrsTestCatalog();
  const cliPath = writeSpeakrsCli(fsModule, userDataDir);
  const protectedFiles = createProtectedSiblingFiles(fsModule, userDataDir);
  const legacyDepDir = path.join(userDataDir, 'ai-addons', 'dependencies', 'diarization', 'legacy-artifact', 'site-packages');
  const legacyHub = path.join(userDataDir, 'ai-addons', 'models', 'diarization', 'hub', 'models--legacy--diarizer', 'config.json');
  const tokenPath = getLegacyTokenPath(userDataDir);
  fsModule.writeFileSync(path.join(legacyDepDir, 'legacy.txt'), 'deps');
  fsModule.writeFileSync(legacyHub, 'hub');
  fsModule.writeFileSync(tokenPath, Buffer.from('v11encrypted:hf_secret'));

  const status = await setupDiarizationAddon({
    userDataDir,
    platform: 'win32',
    arch: 'x64',
    engine: 'speakrs',
    fsModule,
    catalog,
    env: { SPEAKRS_CLI_PATH: cliPath },
    downloader: async ({ destinationPath }) => fsModule.writeFileSync(destinationPath, SPEAKRS_TEST_BYTES),
    extractor: createSpeakrsTestExtractor(fsModule),
  });

  assert.equal(status.features.diarization.engine, 'speakrs');
  assert.equal(status.features.diarization.status, 'ready');
  assert.equal(status.features.diarization.setupComplete, true);
  assert.equal(fsModule.existsSync(tokenPath), false);
  assert.ok(fsModule.removed.some((targetPath) => targetPath.includes(path.join('dependencies', 'diarization'))));
  assert.ok(fsModule.removed.some((targetPath) => targetPath.includes(path.join('models', 'diarization', 'hub'))));
  assert.equal(fsModule.existsSync(protectedFiles.cudaPip), true);
  assert.equal(fsModule.existsSync(protectedFiles.whisperCache), true);
  assert.equal(fsModule.existsSync(protectedFiles.bundledCli), true);
});

test('speakrs setup reserves disk mutation only around legacy cleanup and releases before download', async () => {
  const fsModule = createMemoryFs();
  const userDataDir = '/tmp/AvaNevis';
  const catalog = createSpeakrsTestCatalog();
  const cliPath = writeSpeakrsCli(fsModule, userDataDir);
  const legacyHub = path.join(userDataDir, 'ai-addons', 'models', 'diarization', 'hub', 'config.json');
  const tokenPath = getLegacyTokenPath(userDataDir);
  fsModule.writeFileSync(legacyHub, 'hub');
  fsModule.writeFileSync(tokenPath, Buffer.from('v11encrypted:hf_secret'));

  let reserved = false;
  let reservationEntered = false;
  let reservedDuringDownload = false;
  let reservedDuringValidation = false;

  const status = await setupDiarizationAddon({
    userDataDir,
    platform: 'win32',
    arch: 'x64',
    engine: 'speakrs',
    fsModule,
    catalog,
    env: { SPEAKRS_CLI_PATH: cliPath },
    withExclusiveDiskMutation: async (action) => {
      reservationEntered = true;
      reserved = true;
      try {
        return await action();
      } finally {
        reserved = false;
      }
    },
    downloader: async ({ destinationPath }) => {
      reservedDuringDownload = reserved;
      fsModule.writeFileSync(destinationPath, SPEAKRS_TEST_BYTES);
    },
    extractor: createSpeakrsTestExtractor(fsModule),
    runtimeValidator: async () => {
      reservedDuringValidation = reserved;
      return { ok: true };
    },
  });

  assert.equal(reservationEntered, true);
  assert.equal(reservedDuringDownload, false);
  assert.equal(reservedDuringValidation, false);
  assert.equal(reserved, false);
  assert.equal(status.features.diarization.status, 'ready');
  assert.equal(fsModule.existsSync(tokenPath), false);
});

test('failed Speakrs preflight with legacy state rejects cleanly and leaves protected files untouched', async () => {
  const fsModule = createMemoryFs();
  const userDataDir = '/tmp/AvaNevis';
  const catalog = createSpeakrsTestCatalog();
  const protectedFiles = createProtectedSiblingFiles(fsModule, userDataDir);
  const tokenPath = getLegacyTokenPath(userDataDir);
  const legacyHub = path.join(userDataDir, 'ai-addons', 'models', 'diarization', 'hub', 'config.json');
  fsModule.writeFileSync(legacyHub, 'hub');
  fsModule.writeFileSync(tokenPath, Buffer.from('v11encrypted:hf_secret'));
  const snapshot = {
    hub: fsModule.readFileSync(legacyHub),
    token: fsModule.readFileSync(tokenPath),
    cudaPip: fsModule.readFileSync(protectedFiles.cudaPip),
    whisperCache: fsModule.readFileSync(protectedFiles.whisperCache),
  };

  await assert.rejects(
    () => setupDiarizationAddon({
      userDataDir,
      platform: 'win32',
      arch: 'x64',
      engine: 'speakrs',
      fsModule,
      catalog,
      env: { AVANEVIS_PACKAGED: '1' },
      resourcesPath: path.join(userDataDir, 'missing-resources'),
      downloader: async () => {
        throw new Error('download should not start');
      },
    }),
    (error) => error.code === 'SPEAKRS_PACKAGED_CLI_MISSING'
      && error.message === 'Speaker Identification components are missing. Reinstall AvaNevis to restore them.',
  );

  assert.deepEqual(fsModule.readFileSync(legacyHub), snapshot.hub);
  assert.deepEqual(fsModule.readFileSync(tokenPath), snapshot.token);
  assert.deepEqual(fsModule.readFileSync(protectedFiles.cudaPip), snapshot.cudaPip);
  assert.deepEqual(fsModule.readFileSync(protectedFiles.whisperCache), snapshot.whisperCache);
  assert.equal(fsModule.existsSync(path.join(userDataDir, 'ai-addons', 'models', 'diarization', 'speakrs')), false);
});

test('remove speakrs setup resets state and removes Speakrs files', async () => {
  const fsModule = createMemoryFs();
  const userDataDir = '/tmp/AvaNevis';
  const catalog = createSpeakrsTestCatalog();
  const cliPath = writeSpeakrsCli(fsModule, userDataDir);

  await setupDiarizationAddon({
    userDataDir,
    platform: 'win32',
    arch: 'x64',
    engine: 'speakrs',
    fsModule,
    catalog,
    env: { SPEAKRS_CLI_PATH: cliPath },
    downloader: async ({ destinationPath }) => fsModule.writeFileSync(destinationPath, SPEAKRS_TEST_BYTES),
    extractor: createSpeakrsTestExtractor(fsModule),
  });

  const status = await removeDiarizationSetup({
    userDataDir,
    platform: 'win32',
    arch: 'x64',
    fsModule,
    catalog,
    env: { SPEAKRS_CLI_PATH: cliPath },
  });

  assert.equal(status.features.diarization.status, 'notConfigured');
  assert.equal(status.features.diarization.engine, 'speakrs');
  assert.equal(status.features.diarization.setupComplete, false);
  assert.ok(fsModule.removed.some((targetPath) => targetPath.includes(path.join('models', 'diarization', 'speakrs'))));
});

test('packaged Speakrs setup rejects a missing bundled CLI before download', async () => {
  const fsModule = createMemoryFs();
  const userDataDir = '/tmp/AvaNevis';
  const catalog = createSpeakrsTestCatalog();
  const downloadUrls = [];

  const status = await setupDiarizationAddon({
    userDataDir,
    platform: 'win32',
    arch: 'x64',
    engine: 'speakrs',
    fsModule,
    catalog,
    env: { AVANEVIS_PACKAGED: '1' },
    resourcesPath: path.join(userDataDir, 'missing-resources'),
    downloader: async ({ url }) => {
      downloadUrls.push(url);
      throw new Error('download should not start');
    },
  });

  assert.equal(status.features.diarization.engine, 'speakrs');
  assert.equal(status.features.diarization.status, 'error');
  assert.match(status.features.diarization.error, /components are missing/i);
  assert.match(status.features.diarization.error, /Reinstall AvaNevis/);
  assert.doesNotMatch(status.features.diarization.error, /re-run speaker setup|FileNotFoundError|traceback/i);
  assert.deepEqual(downloadUrls, []);
});

test('uninstall and legacy cleanup helpers never delete shared CUDA or Whisper caches', async () => {
  const fsModule = createMemoryFs();
  const userDataDir = '/tmp/AvaNevis';
  const protectedFiles = createProtectedSiblingFiles(fsModule, userDataDir);
  fsModule.writeFileSync(path.join(userDataDir, 'ai-addons', 'models', 'diarization', 'speakrs', 'rev', 'model.bin'), 'pack');
  fsModule.writeFileSync(path.join(userDataDir, 'ai-addons', 'runtimes', 'speakrs-ort', 'onnxruntime.dll'), 'ort');
  fsModule.writeFileSync(path.join(userDataDir, 'ai-addons', 'dependencies', 'diarization', 'legacy', 'site-packages', 'ok'), 'deps');
  fsModule.writeFileSync(getLegacyTokenPath(userDataDir), Buffer.from('v11encrypted:hf_secret'));

  await uninstallSpeakrsLocalState({ userDataDir, fsModule });
  const cleanup = await cleanupLegacyDiarizationArtifacts({ userDataDir, fsModule });

  assert.deepEqual(cleanup.errors, []);
  assert.equal(fsModule.existsSync(protectedFiles.cudaPip), true);
  assert.equal(fsModule.existsSync(protectedFiles.whisperCache), true);
  assert.equal(fsModule.existsSync(protectedFiles.bundledCli), true);
  assert.equal(fsModule.existsSync(getLegacyTokenPath(userDataDir)), false);
});

test('native Speakrs repair validates staged files and preserves the old manifest until activation', async (t) => {
  const userDataDir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'avanevis-native-speakrs-'));
  t.after(() => fs.rmSync(userDataDir, { recursive: true, force: true }));
  const { AI_MODEL_CATALOG } = require('../../src/ai-addon-state');
  const catalog = structuredClone(AI_MODEL_CATALOG);
  const speakrs = catalog.diarization.models.find((model) => model.id === SPEAKRS_DIARIZATION_MODEL_ID);
  const pack = speakrs.packArtifacts['darwin-arm64'][0];
  const file = {
    path: 'synthetic.mlmodelc/weights/weight.bin',
    sha256: SPEAKRS_TEST_SHA256, sizeBytes: SPEAKRS_TEST_BYTES.length,
  };
  pack.requiredFiles = [file];
  pack.files = [{ ...file, downloadUrl: 'https://huggingface.co/example/models/resolve/pinned/weight.bin' }];
  const addonRoot = path.join(userDataDir, 'ai-addons');
  const modelRoot = path.join(addonRoot, 'models', 'diarization', 'speakrs');
  const oldFile = path.join(modelRoot, '5d24ffee75f13fb061fa6d10944a64e2dc1d5e6f', 'old.onnx');
  fs.mkdirSync(path.dirname(oldFile), { recursive: true });
  fs.writeFileSync(oldFile, SPEAKRS_TEST_BYTES);
  const manifestPath = path.join(addonRoot, 'manifest.json');
  fs.writeFileSync(manifestPath, JSON.stringify({
    features: { diarization: { engine: 'speakrs', status: 'ready', modelId: speakrs.id } },
  }));
  const oldManifest = fs.readFileSync(manifestPath);
  const cliPath = path.join(userDataDir, 'speakrs-cli');
  fs.writeFileSync(cliPath, 'fixture');
  const options = {
    userDataDir, platform: 'darwin', arch: 'arm64', engine: 'speakrs',
    catalog, env: { SPEAKRS_CLI_PATH: cliPath },
    downloader: async ({ destinationPath }) => fs.writeFileSync(destinationPath, SPEAKRS_TEST_BYTES),
  };
  const revisionDir = path.join(modelRoot, speakrs.packRevision);
  const runtimeValidator = async ({ stagedModelsDir, requiredDevice }) => {
    assert.equal(requiredDevice, 'coreml');
    assert.match(stagedModelsDir, /\.install$/);
    assert.deepEqual(fs.readFileSync(manifestPath), oldManifest);
    assert.deepEqual(fs.readFileSync(path.join(stagedModelsDir, file.path)), SPEAKRS_TEST_BYTES);
    return { status: 'ready', device: 'coreml' };
  };

  const transferController = new AbortController();
  const transferProgress = [];
  await setupDiarizationAddon({
    ...options, cancelSignal: transferController.signal,
    emitProgress: (event) => transferProgress.push(event),
    downloader: async ({ destinationPath }) => {
      fs.writeFileSync(destinationPath, 'partial');
      transferController.abort();
      const error = new Error('Download canceled');
      error.name = 'AbortError';
      throw error;
    },
    runtimeValidator,
  });
  assert.equal(transferProgress.at(-1).phase, 'cancelled');
  assert.deepEqual(fs.readFileSync(manifestPath), oldManifest);
  assert.deepEqual(fs.readdirSync(revisionDir), []);

  await assert.rejects(setupDiarizationAddon({
    ...options, runtimeValidator: async () => ({ status: 'ready', device: 'cpu' }),
  }), /required accelerator/);
  const controller = new AbortController();
  await setupDiarizationAddon({
    ...options, cancelSignal: controller.signal,
    runtimeValidator: async (payload) => {
      const result = await runtimeValidator(payload);
      controller.abort();
      return result;
    },
  });
  await assert.rejects(setupDiarizationAddon({
    ...options, runtimeValidator,
    fsModule: {
      ...fs,
      renameSync(source, target) {
        if (target === manifestPath) throw new Error('activation failed');
        return fs.renameSync(source, target);
      },
    },
  }), /activation failed/);
  assert.deepEqual(fs.readFileSync(manifestPath), oldManifest);
  assert.deepEqual(fs.readdirSync(revisionDir), []);

  // Simulate a restart after a directory promotion that did not activate.
  const orphan = path.join(revisionDir, 'e'.repeat(32));
  fs.mkdirSync(path.dirname(path.join(orphan, file.path)), { recursive: true });
  fs.writeFileSync(path.join(orphan, file.path), SPEAKRS_TEST_BYTES);
  const interrupted = path.join(revisionDir, `${'f'.repeat(32)}.install`);
  fs.mkdirSync(interrupted);
  fs.writeFileSync(path.join(interrupted, 'partial'), SPEAKRS_TEST_BYTES);
  const unrelated = path.join(revisionDir, 'other-directory');
  fs.mkdirSync(unrelated);
  const beforeRepair = await checkAiAddonSetupStatus(options);
  assert.equal(beforeRepair.features.diarization.setupComplete, false);
  let activatedManifest;
  const repaired = await setupDiarizationAddon({ ...options, runtimeValidator, onActivated: () => { activatedManifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')); } });
  assert.equal(activatedManifest.features.diarization.status, 'ready');
  assert.equal(fs.existsSync(orphan), false);
  assert.equal(fs.existsSync(interrupted), false);
  assert.equal(fs.existsSync(unrelated), true);
  assert.equal(repaired.features.diarization.setupComplete, true);
  const active = JSON.parse(fs.readFileSync(manifestPath, 'utf8')).features.diarization.speakrsInstallId;
  assert.match(active, /^[a-f0-9]{32}$/);
  assert.notEqual(active, path.basename(orphan));
  assert.deepEqual(fs.readFileSync(oldFile), SPEAKRS_TEST_BYTES);
  const repeated = await setupDiarizationAddon({
    ...options,
    downloader: async () => assert.fail('valid active models should work offline'),
    runtimeValidator: async ({ stagedModelsDir }) => {
      assert.equal(stagedModelsDir, path.join(revisionDir, active));
      return { status: 'ready', device: 'coreml' };
    },
  });
  assert.equal(repeated.features.diarization.setupComplete, true);
  const readyManifest = fs.readFileSync(manifestPath);
  const readyController = new AbortController();
  const cancelledReady = await setupDiarizationAddon({
    ...options, cancelSignal: readyController.signal,
    runtimeValidator: async () => {
      readyController.abort();
      return { status: 'ready', device: 'coreml' };
    },
  });
  assert.equal(cancelledReady.features.diarization.setupComplete, true);
  assert.deepEqual(fs.readFileSync(manifestPath), readyManifest);
});

test('submission hashes the default weights without reading unrelated model weights', async () => {
  const fsModule = createMemoryFs();
  const catalog = createCatalogWithPinnedSummaryArtifact();
  catalog.summary.models.push({ ...catalog.summary.models[0], id: 'other' });
  const userDataDir = '/tmp/AvaNevis';
  const paths = catalog.summary.models.map(({ id }) => getSummaryArtifactPath(userDataDir,
    getSummaryArtifactForPlatform(id, 'win32', 'x64', catalog)));
  for (const target of paths) fsModule.writeFileSync(target, 'checksum target\n');
  const reads = [];
  const readStream = fsModule.createReadStream.bind(fsModule);
  fsModule.createReadStream = (target) => { reads.push(target); return readStream(target); };
  const options = { userDataDir, platform: 'win32', arch: 'x64', fsModule, catalog, verifyChecksums: true };
  const selected = await checkAiAddonSetupStatus({ ...options, verifySelectedSummaryOnly: true });
  assert.equal(selected.features.summary.cache.checksumStatus, 'match');
  assert.deepEqual(reads.filter((target) => paths.includes(target)), [paths[0]]);
  await checkAiAddonSetupStatus(options);
  assert.ok(reads.includes(paths[1]));
});

test('validateSummaryModel does not read unrelated library model weights', async () => {
  const fsModule = createMemoryFs();
  const catalog = createCatalogWithPinnedSummaryArtifact({ sha256: CHECKSUM_TARGET_SHA256 });
  catalog.summary.models.push({ ...catalog.summary.models[0], id: 'other' });
  const userDataDir = '/tmp/AvaNevis';
  const primaryArtifact = getSummaryArtifactForPlatform('summary-model', 'win32', 'x64', catalog);
  const otherArtifact = getSummaryArtifactForPlatform('other', 'win32', 'x64', catalog);
  const primaryPath = getSummaryArtifactPath(userDataDir, primaryArtifact);
  const otherPath = getSummaryArtifactPath(userDataDir, otherArtifact);
  fsModule.writeFileSync(primaryPath, 'checksum target\n');
  fsModule.writeFileSync(otherPath, 'checksum target\n');
  const runtimeExecutable = getSummaryRuntimeExecutablePath(userDataDir, primaryArtifact, catalog.summary.runtimeArtifacts['win32-x64']);
  fsModule.mkdirSync(path.dirname(runtimeExecutable));
  fsModule.writeFileSync(runtimeExecutable, 'bin');
  const reads = [];
  const readStream = fsModule.createReadStream.bind(fsModule);
  fsModule.createReadStream = (target) => { reads.push(target); return readStream(target); };
  const status = await validateSummaryModel({
    userDataDir,
    platform: 'win32',
    arch: 'x64',
    modelId: 'summary-model',
    safeStorage: createSafeStorage(),
    fsModule,
    catalog,
  });
  assert.equal(status.features.summary.status, 'ready');
  assert.ok(reads.includes(primaryPath));
  assert.equal(reads.includes(otherPath), false);
});

test('summary setup blocks insufficient peak disk space before downloading', async () => {
  const fsModule = createMemoryFs();
  fsModule.mkdirSync('/tmp/AvaNevis');
  fsModule.statfsSync = () => ({ bavail: 1, bsize: 1 });
  const catalog = createCatalogWithPinnedSummaryArtifact({ sha256: CHECKSUM_TARGET_SHA256 });
  let downloads = 0;
  await assert.rejects(setupSummaryModel({
    userDataDir: '/tmp/AvaNevis', platform: 'win32', arch: 'x64', modelId: 'summary-model', fsModule, catalog,
    downloader: async () => { downloads += 1; },
  }), /free disk space/i);
  assert.equal(downloads, 0);
});

test('legacy summary setup adopts a private runtime that matches the pins and keeps ready weights offline', async () => {
  const { getSharedSummaryRuntimeDir } = require('../../src/ai-addon/manifest-store');
  const fsModule = createMemoryFs();
  const catalog = createCatalogWithPinnedSummaryArtifact({ sha256: CHECKSUM_TARGET_SHA256 });
  catalog.summary.runtimeArtifacts['win32-x64'].artifacts[0].requiredFiles = [
    { path: 'llama-cli.exe', sha256: sha256Text('bin'), sizeBytes: 3 },
  ];
  const userDataDir = '/tmp/AvaNevis';
  const modelId = 'summary-model';
  const artifact = getSummaryArtifactForPlatform(modelId, 'win32', 'x64', catalog);
  const weights = getSummaryArtifactPath(userDataDir, artifact);
  const legacyRuntime = path.join(path.dirname(weights), 'runtime', 'win32-x64');
  const sharedRuntime = getSharedSummaryRuntimeDir(userDataDir, artifact, catalog);
  fsModule.writeFileSync(weights, 'checksum target\n');
  fsModule.writeFileSync(path.join(legacyRuntime, 'extract', 'llama-cli.exe'), 'bin');
  fsModule.writeFileSync(path.join(userDataDir, 'ai-addons', 'manifest.json'), JSON.stringify({
    features: { summary: { modelId, status: 'ready' } },
  }));

  const status = await setupSummaryModel({
    userDataDir, platform: 'win32', arch: 'x64', modelId, fsModule, catalog,
    downloader: async () => assert.fail('verified legacy setup must work offline'),
    runtimeValidator: async ({ runtimeDir }) => assert.equal(runtimeDir, sharedRuntime),
  });
  assert.equal(status.summaryLibrary.defaultModelId, modelId);
  assert.equal(status.features.summary.setupComplete, true);
  assert.equal(fsModule.existsSync(legacyRuntime), false);
  assert.equal(fsModule.readFileSync(weights, 'utf8'), 'checksum target\n');
});

test('a stale per-model b9173 runtime folder is flagged for Repair on Windows, macOS and Linux', async () => {
  const { AI_MODEL_CATALOG } = require('../../src/ai-addon-state');
  const { getLegacySummaryRuntimeDir } = require('../../src/ai-addon/manifest-store');
  const { isSummaryRuntimeRepairRequired } = require('../../src/main-process/ai-progress-helpers');
  const userDataDir = '/tmp/AvaNevis';
  const modelId = 'gemma-4-e4b';
  // Layouts of the early per-model installs: b9173 on Windows and macOS, ai-dock v0.3.0 on Linux.
  const staleExecutables = {
    win32: 'llama-cli.exe',
    darwin: path.join('build', 'bin', 'llama-cli'),
    linux: path.join('cuda-12.8', 'llama-cli'),
  };
  for (const [platform, arch] of [['win32', 'x64'], ['darwin', 'arm64'], ['linux', 'x64']]) {
    const fsModule = createMemoryFs();
    const artifact = getSummaryArtifactForPlatform(modelId, platform, arch, AI_MODEL_CATALOG);
    const legacyDir = getLegacySummaryRuntimeDir(userDataDir, artifact);
    fsModule.writeFileSync(path.join(legacyDir, 'extract', staleExecutables[platform]), 'b9173-bin');
    for (const verifyChecksum of [false, true]) {
      const runtimeCache = await checkSummaryRuntimeCache({
        userDataDir, platform, arch, modelId, fsModule, catalog: AI_MODEL_CATALOG, verifyChecksum,
      });
      const label = `${platform} verifyChecksum=${verifyChecksum}`;
      assert.equal(runtimeCache.runtimeDir, legacyDir, label);
      assert.equal(runtimeCache.installed, true, label);
      if (platform === 'linux') {
        // Every Linux build is pinned, so files that match no pin fail validation.
        assert.equal(runtimeCache.valid, false, label);
        assert.equal(runtimeCache.validationStatus, 'error', label);
      } else {
        // Windows and macOS builds from before b13171 have no extracted-file pins:
        // the folder is a legacy runtime that keeps working until Repair.
        assert.equal(runtimeCache.valid, true, label);
        assert.equal(runtimeCache.runtimeOutdated, true, label);
        assert.notEqual(runtimeCache.runtimeArtifact.id, getSummaryRuntimeArtifactForPlatform(platform, arch, AI_MODEL_CATALOG, modelId).id, label);
      }
      assert.equal(isSummaryRuntimeRepairRequired({ runtimeCache }), true, label);
    }
  }
});

test('a per-model legacy runtime folder needs Repair, and the D13 exemptions keep a retired model or an unrepairable device running on it', async () => {
  const { AI_MODEL_CATALOG } = require('../../src/ai-addon-state');
  const { getLegacySummaryRuntimeDir } = require('../../src/ai-addon/manifest-store');
  const { isSummaryRuntimeRepairRequired } = require('../../src/main-process/ai-progress-helpers');
  const { getSummaryKvCacheType } = require('../../src/ai-addon/summary-kv-cache');
  const realFs = require('node:fs');
  const executables = { win32: 'llama-cli.exe', darwin: path.join('build', 'bin', 'llama-cli') };
  for (const [platform, arch] of [['win32', 'x64'], ['darwin', 'arm64']]) {
    for (const modelId of ['qwen3.5-9b-q4-k-m', 'ministral-3-14b']) {
      const label = `${platform} ${modelId}`;
      const root = realFs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-per-model-runtime-'));
      try {
        const artifact = getSummaryArtifactForPlatform(modelId, platform, arch, AI_MODEL_CATALOG);
        const legacyDir = getLegacySummaryRuntimeDir(root, artifact);
        const cli = path.join(legacyDir, 'extract', executables[platform]);
        realFs.mkdirSync(path.dirname(cli), { recursive: true });
        realFs.writeFileSync(cli, 'early per-model build');
        const check = (verifyChecksum) => checkSummaryRuntimeCache({
          userDataDir: root, platform, arch, modelId, fsModule: realFs, catalog: AI_MODEL_CATALOG, verifyChecksum,
        });
        for (const verifyChecksum of [false, true]) {
          const runtimeCache = await check(verifyChecksum);
          assert.equal(runtimeCache.runtimeDir, legacyDir, label);
          assert.equal(runtimeCache.executablePath, cli, label);
          assert.equal(runtimeCache.valid, true, label);
          assert.equal(runtimeCache.runtimeOutdated, true, label);
          assert.match(runtimeCache.repairMessage, /Run Repair/, label);
          if (platform === 'win32') assert.equal(runtimeCache.legacyCudaMajor, 12, label);
          // Never mistaken for the current runtime, so it is never adopted and gets no current-only flags.
          assert.notEqual(runtimeCache.runtimeArtifact.id, getSummaryRuntimeArtifactForPlatform(platform, arch, AI_MODEL_CATALOG, modelId).id, label);
          assert.equal(getSummaryKvCacheType({ artifact, runtimeArtifact: runtimeCache.runtimeArtifact }), null, label);
          const activeRow = { modelId, runtimeOutdated: true, repairAvailable: true };
          assert.equal(isSummaryRuntimeRepairRequired({ runtimeCache }, activeRow), true, `${label}: blocked while Repair is reachable`);
          assert.equal(isSummaryRuntimeRepairRequired({ runtimeCache }, { ...activeRow, retired: true }), false, `${label}: retired keeps running`);
          assert.equal(isSummaryRuntimeRepairRequired({ runtimeCache }, { ...activeRow, repairAvailable: false }), false, `${label}: unrepairable device keeps running`);
        }
        // "Keeps running" still needs exactly one regular executable contained in the folder.
        const outside = path.join(root, 'outside-cli');
        realFs.writeFileSync(outside, 'planted');
        realFs.rmSync(cli);
        realFs.symlinkSync(outside, cli);
        assert.equal((await check(false)).valid, false, `${label}: symlinked executable`);
        realFs.rmSync(cli);
        realFs.writeFileSync(cli, 'early per-model build');
        const second = path.join(legacyDir, 'extract', 'other', path.basename(cli).toUpperCase());
        realFs.mkdirSync(path.dirname(second), { recursive: true });
        realFs.writeFileSync(second, 'second build');
        assert.equal((await check(false)).valid, false, `${label}: a second executable`);
      } finally {
        realFs.rmSync(root, { recursive: true, force: true });
      }
    }
  }
});

test('a per-model legacy runtime runs only the one executable it checked, inside a real folder', async () => {
  const { AI_MODEL_CATALOG } = require('../../src/ai-addon-state');
  const { getLegacySummaryRuntimeDir } = require('../../src/ai-addon/manifest-store');
  const realFs = require('node:fs');
  const modelId = 'qwen3.5-9b-q4-k-m';
  const setup = () => {
    const root = realFs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-per-model-exe-'));
    const legacyDir = getLegacySummaryRuntimeDir(root, getSummaryArtifactForPlatform(modelId, 'win32', 'x64', AI_MODEL_CATALOG));
    realFs.mkdirSync(path.join(legacyDir, 'extract'), { recursive: true });
    const check = () => checkSummaryRuntimeCache({ userDataDir: root, platform: 'win32', arch: 'x64', modelId, fsModule: realFs, catalog: AI_MODEL_CATALOG });
    return { root, legacyDir, check };
  };
  // A differently cased name inside extract/ and the exact name outside it.
  let { root, legacyDir, check } = setup();
  try {
    realFs.writeFileSync(path.join(legacyDir, 'extract', 'LLAMA-CLI.EXE'), 'inside');
    realFs.writeFileSync(path.join(legacyDir, 'llama-cli.exe'), 'outside extract');
    const cache = await check();
    assert.equal(cache.valid && cache.executablePath === path.join(legacyDir, 'llama-cli.exe'), false, 'never runs a file outside extract/');
    assert.equal(cache.valid, false);
  } finally {
    realFs.rmSync(root, { recursive: true, force: true });
  }
  // The runtime folder itself is a link to a folder elsewhere.
  ({ root, legacyDir, check } = setup());
  try {
    const elsewhere = path.join(root, 'elsewhere');
    realFs.mkdirSync(path.join(elsewhere, 'extract'), { recursive: true });
    realFs.writeFileSync(path.join(elsewhere, 'extract', 'llama-cli.exe'), 'linked');
    realFs.rmSync(legacyDir, { recursive: true, force: true });
    realFs.symlinkSync(elsewhere, legacyDir);
    assert.equal((await check()).valid, false, 'a linked runtime folder');
  } finally {
    realFs.rmSync(root, { recursive: true, force: true });
  }
});

test('the library row of a model on a per-model legacy runtime offers Repair instead of failing validation', async () => {
  const { getLegacySummaryRuntimeDir, saveAiAddonManifest } = require('../../src/ai-addon/manifest-store');
  const { isSummaryRuntimeRepairRequired } = require('../../src/main-process/ai-progress-helpers');
  const fsModule = createMemoryFs();
  const userDataDir = '/tmp/AvaNevisPerModel';
  const catalog = addCuda13PrimaryRuntime(createCatalogWithPinnedSummaryArtifact({ sha256: CHECKSUM_TARGET_SHA256 }));
  catalog.summary.currentRuntimeArtifacts['win32-x64'].artifacts[0].requiredFiles = [
    { path: 'llama-cli.exe', sha256: sha256Text('cuda13-bin'), sizeBytes: Buffer.byteLength('cuda13-bin') },
  ];
  const baseModel = catalog.summary.models[0];
  catalog.summary.retiredModels = [createRetiredSummaryFixtureModel(baseModel, 'retired-model', 'Retired Model', {
    retired: true, replacedByModelId: 'summary-model', replacedByLabel: 'Summary Model',
  })];
  const models = {};
  for (const id of ['summary-model', 'retired-model']) {
    const artifact = getSummaryArtifactForPlatform(id, 'win32', 'x64', catalog);
    fsModule.writeFileSync(getSummaryArtifactPath(userDataDir, artifact), 'checksum target\n');
    fsModule.writeFileSync(path.join(getLegacySummaryRuntimeDir(userDataDir, artifact), 'extract', 'llama-cli.exe'), 'b9173-bin');
    models[id] = { status: 'ready', modelId: id };
  }
  saveAiAddonManifest({ userDataDir, fsModule, catalog, manifest: {
    features: { summary: { status: 'ready', modelId: 'retired-model' } },
    summaryLibrary: { defaultModelId: 'retired-model', models },
  } });
  const status = await checkAiAddonSetupStatus({ userDataDir, platform: 'win32', arch: 'x64', fsModule, catalog, verifyChecksums: true });
  for (const id of ['summary-model', 'retired-model']) {
    const row = status.summaryLibrary.models.find((model) => model.modelId === id);
    assert.equal(row.status, 'ready', id);
    assert.equal(row.runtimeOutdated, true, id);
    assert.equal(row.legacyCudaMajor, 12, id);
    assert.match(row.repairMessage, /Run Repair/, id);
    assert.equal(row.repairAvailable, true, id);
    const runtimeCache = await checkSummaryRuntimeCache({ userDataDir, platform: 'win32', arch: 'x64', modelId: id, fsModule, catalog });
    assert.equal(isSummaryRuntimeRepairRequired({ runtimeCache }, row), id === 'summary-model', id);
  }
});

function sha256Text(text) {
  return crypto.createHash('sha256').update(Buffer.from(text)).digest('hex');
}

// Two installed models: summary-model on a newer shared CUDA 12 runtime (outdated,
// Repair moves it to the current build) and summary-model-2 with an early per-model
// runtime folder whose files match no pin.
function installStaleAndSharedLegacySummaries(fsModule, userDataDir, { pinCurrentRuntime }) {
  const { getLegacySummaryRuntimeDir, saveAiAddonManifest, loadManifest } = require('../../src/ai-addon/manifest-store');
  const catalog = addCuda13PrimaryRuntime(createCatalogWithPinnedSummaryArtifact({ sha256: CHECKSUM_TARGET_SHA256 }));
  if (pinCurrentRuntime) {
    catalog.summary.currentRuntimeArtifacts['win32-x64'].artifacts[0].requiredFiles = [
      { path: 'llama-cli.exe', sha256: sha256Text('cuda13-bin'), sizeBytes: Buffer.byteLength('cuda13-bin') },
    ];
  }
  const secondModel = structuredClone(catalog.summary.models[0]);
  secondModel.id = 'summary-model-2';
  secondModel.label = 'Summary Model 2';
  secondModel.artifact.platformArtifacts['win32-x64'].id = 'summary-artifact-win32-x64-2';
  catalog.summary.models.push(secondModel);
  for (const id of ['summary-model', 'summary-model-2']) {
    fsModule.writeFileSync(getSummaryArtifactPath(userDataDir, getSummaryArtifactForPlatform(id, 'win32', 'x64', catalog)), 'checksum target\n');
  }
  const runtimesDir = path.join(userDataDir, 'ai-addons', 'runtimes', 'llama-cpp');
  const newerSharedDir = path.join(runtimesDir, 'summary-runtime-win32-x64-cuda-12.4');
  fsModule.writeFileSync(path.join(newerSharedDir, 'extract', 'llama-cli.exe'), 'cuda12-bin');
  const staleDir = getLegacySummaryRuntimeDir(userDataDir, getSummaryArtifactForPlatform('summary-model-2', 'win32', 'x64', catalog));
  fsModule.writeFileSync(path.join(staleDir, 'extract', 'llama-cli.exe'), 'b9173-bin');
  const manifest = loadManifest({ userDataDir, fsModule, catalog });
  manifest.summaryLibrary.defaultModelId = 'summary-model';
  manifest.summaryLibrary.models['summary-model'] = { status: 'ready', modelId: 'summary-model' };
  manifest.summaryLibrary.models['summary-model-2'] = { status: 'ready', modelId: 'summary-model-2' };
  saveAiAddonManifest({ userDataDir, fsModule, catalog, manifest });
  return {
    catalog,
    newerSharedDir,
    staleDir,
    currentDir: path.join(runtimesDir, 'summary-runtime-win32-x64-cuda-13.5'),
  };
}

test('Repair never adopts an unverified per-model runtime folder as the current shared runtime', async () => {
  const { AI_ADDON_CANCEL_CODE } = require('../../src/ai-addon/progress-events');
  for (const pinCurrentRuntime of [false, true]) {
    for (const mode of ['success', 'fail-validate', 'cancel-validate']) {
      const label = `pinned=${pinCurrentRuntime} ${mode}`;
      const fsModule = createMemoryFs();
      const userDataDir = '/tmp/AvaNevis';
      const { catalog, newerSharedDir, staleDir, currentDir } = installStaleAndSharedLegacySummaries(fsModule, userDataDir, { pinCurrentRuntime });
      const downloads = [];
      const status = await setupSummaryModel({
        userDataDir, platform: 'win32', arch: 'x64', modelId: 'summary-model', fsModule, catalog,
        downloader: async ({ url, destinationPath }) => {
          downloads.push(url);
          fsModule.writeFileSync(destinationPath, 'runtime archive 13\n');
        },
        extractor: async (_archive, extractDir) => fsModule.writeFileSync(path.join(extractDir, 'llama-cli.exe'), 'cuda13-bin'),
        runtimeValidator: async ({ runtimeDir }) => {
          assert.equal(runtimeDir, currentDir, label);
          assert.equal(fsModule.readFileSync(path.join(currentDir, 'extract', 'llama-cli.exe'), 'utf8'), 'cuda13-bin', label);
          assert.equal(fsModule.existsSync(newerSharedDir), true, `${label}: the newer shared runtime stays while Repair validates`);
          if (mode !== 'success') {
            const error = new Error(mode === 'cancel-validate' ? 'canceled' : 'smoke failed');
            if (mode === 'cancel-validate') error.code = AI_ADDON_CANCEL_CODE;
            throw error;
          }
        },
      });
      assert.deepEqual(downloads, ['https://github.com/example/runtime13.zip'], `${label}: Repair downloads the pinned build`);
      assert.equal(status.features.summary.setupComplete, true, label);
      if (mode === 'success') {
        assert.equal(status.features.summary.runtimeCache.runtimeDir, currentDir, label);
        assert.equal(fsModule.readFileSync(path.join(currentDir, 'extract', 'llama-cli.exe'), 'utf8'), 'cuda13-bin', label);
      } else {
        assert.equal(fsModule.existsSync(path.join(newerSharedDir, 'extract', 'llama-cli.exe')), true, label);
        assert.equal(fsModule.existsSync(path.join(staleDir, 'extract', 'llama-cli.exe')), true, label);
        assert.equal(fsModule.existsSync(currentDir), false, label);
      }
    }
  }
});

test('Repair of a stale per-model runtime downloads the pinned build and keeps the newer shared runtime until it validates', async () => {
  const { AI_ADDON_CANCEL_CODE } = require('../../src/ai-addon/progress-events');
  const { isSummaryRuntimeRepairRequired } = require('../../src/main-process/ai-progress-helpers');
  for (const mode of ['fail-validate', 'cancel-validate']) {
    const fsModule = createMemoryFs();
    const userDataDir = '/tmp/AvaNevis';
    const { catalog, newerSharedDir, staleDir, currentDir } = installStaleAndSharedLegacySummaries(fsModule, userDataDir, { pinCurrentRuntime: true });
    const before = await checkAiAddonSetupStatus({ userDataDir, platform: 'win32', arch: 'x64', fsModule, catalog });
    const staleEntry = before.summaryLibrary.models.find((model) => model.modelId === 'summary-model-2');
    // The early per-model build runs as a legacy runtime behind the Repair gate.
    assert.equal(staleEntry.runtimeOutdated, true, mode);
    assert.equal(staleEntry.repairAvailable, true, mode);
    const staleRuntime = await checkSummaryRuntimeCache({ userDataDir, platform: 'win32', arch: 'x64', modelId: 'summary-model-2', fsModule, catalog });
    assert.equal(staleRuntime.runtimeDir, staleDir, mode);
    assert.equal(isSummaryRuntimeRepairRequired({ runtimeCache: staleRuntime }), true, mode);

    const downloads = [];
    await setupSummaryModel({
      userDataDir, platform: 'win32', arch: 'x64', modelId: 'summary-model-2', fsModule, catalog,
      downloader: async ({ url, destinationPath }) => {
        downloads.push(url);
        fsModule.writeFileSync(destinationPath, 'runtime archive 13\n');
      },
      extractor: async (_archive, extractDir) => fsModule.writeFileSync(path.join(extractDir, 'llama-cli.exe'), 'cuda13-bin'),
      runtimeValidator: async ({ runtimeDir }) => {
        assert.equal(runtimeDir, currentDir, mode);
        assert.equal(fsModule.existsSync(newerSharedDir), true, `${mode}: the newer shared runtime stays while Repair validates`);
        const error = new Error(mode === 'cancel-validate' ? 'canceled' : 'smoke failed');
        if (mode === 'cancel-validate') error.code = AI_ADDON_CANCEL_CODE;
        throw error;
      },
    });
    assert.deepEqual(downloads, ['https://github.com/example/runtime13.zip'], mode);
    assert.equal(fsModule.readFileSync(path.join(newerSharedDir, 'extract', 'llama-cli.exe'), 'utf8'), 'cuda12-bin', mode);
    assert.equal(fsModule.existsSync(path.join(staleDir, 'extract', 'llama-cli.exe')), true, mode);
  }
});

test('a pinned summary runtime binds the exact pinned executable', async () => {
  const realFs = require('node:fs');
  const root = realFs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-runtime-bind-'));
  const runtimeDir = path.join(root, 'runtime');
  const pinnedCli = path.join(runtimeDir, 'extract', 'llama-b13171', 'llama-cli');
  realFs.mkdirSync(path.dirname(pinnedCli), { recursive: true });
  realFs.writeFileSync(pinnedCli, 'pinned-cli');
  const catalog = createCatalogWithPinnedSummaryArtifact();
  const runtime = catalog.summary.runtimeArtifacts['win32-x64'];
  runtime.executableName = 'llama-cli';
  runtime.artifacts[0].requiredFiles = [
    { path: 'llama-b13171/llama-cli', sha256: sha256Text('pinned-cli'), sizeBytes: Buffer.byteLength('pinned-cli') },
  ];
  const check = (verifyChecksum) => checkSummaryRuntimeCache({
    userDataDir: root, platform: 'win32', arch: 'x64', modelId: 'summary-model', fsModule: realFs, catalog,
    verifyChecksum, runtimeDirOverride: runtimeDir,
  });
  try {
    assert.equal((await check(true)).valid, true);
    assert.equal((await check(true)).executablePath, pinnedCli);
    // A second llama-cli beside the pinned one is what a launcher could pick instead.
    for (const planted of [path.join(runtimeDir, 'extract', 'llama-cli'), path.join(runtimeDir, 'extract', 'other', 'LLAMA-CLI')]) {
      realFs.mkdirSync(path.dirname(planted), { recursive: true });
      realFs.writeFileSync(planted, 'other-cli');
      for (const verifyChecksum of [false, true]) {
        const cache = await check(verifyChecksum);
        assert.equal(cache.valid, false, `${planted} verifyChecksum=${verifyChecksum}`);
        assert.match(cache.reason, /pinned llama-cli/, planted);
      }
      realFs.rmSync(planted);
    }
    assert.equal((await check(false)).valid, true);
  } finally {
    realFs.rmSync(root, { recursive: true, force: true });
  }
});

// A catalog whose runtime for `platform` pins small files, laid out like the real
// b13171 archive for that platform, extracted into a real temporary directory.
function createPinnedLoaderRuntimeFixture(platform) {
  const realFs = require('node:fs');
  const root = realFs.mkdtempSync(path.join(os.tmpdir(), `avanevis-loader-${platform}-`));
  const runtimeDir = path.join(root, 'runtime');
  const extract = path.join(runtimeDir, 'extract');
  const isMac = platform === 'darwin';
  const libDir = isMac ? path.join(extract, 'llama-b13171') : extract;
  const prefix = isMac ? 'llama-b13171/' : '';
  const pinnedNames = isMac
    ? ['llama-cli', 'llama-server', 'libllama.1.1.1.dylib', 'libggml.1.2.0.dylib', 'LICENSE']
    : ['llama-cli.exe', 'llama-server.exe', 'llama.dll', 'ggml.dll', 'cudart64_13.dll', 'LICENSE-LLVM-OpenMP'];
  realFs.mkdirSync(libDir, { recursive: true });
  const requiredFiles = pinnedNames.map((name) => {
    realFs.writeFileSync(path.join(libDir, name), `pinned ${name}`);
    return { path: `${prefix}${name}`, sha256: sha256Text(`pinned ${name}`), sizeBytes: Buffer.byteLength(`pinned ${name}`) };
  });
  // Unpinned tools ship beside the pinned files in the real archives.
  realFs.writeFileSync(path.join(libDir, isMac ? 'llama-tokenize' : 'llama-bench.exe'), 'unpinned tool');
  if (isMac) {
    // The real macOS archive's alias links, which llama-cli loads by name.
    realFs.symlinkSync('libllama.1.1.1.dylib', path.join(libDir, 'libllama.1.dylib'));
    realFs.symlinkSync('libllama.1.dylib', path.join(libDir, 'libllama.dylib'));
    realFs.symlinkSync('libggml.1.2.0.dylib', path.join(libDir, 'libggml.1.dylib'));
  }
  const catalog = createCatalogWithPinnedSummaryArtifact();
  const runtime = catalog.summary.runtimeArtifacts['win32-x64'];
  runtime.executableName = isMac ? 'llama-cli' : 'llama-cli.exe';
  runtime.platform = platform;
  runtime.artifacts[0].requiredFiles = requiredFiles;
  catalog.summary.runtimeArtifacts[`${platform}-x64`] = runtime;
  const platformArtifacts = catalog.summary.models[0].artifact.platformArtifacts;
  platformArtifacts[`${platform}-x64`] = { ...platformArtifacts['win32-x64'], platform };
  const check = () => checkSummaryRuntimeCache({
    userDataDir: root, platform, arch: 'x64', modelId: 'summary-model', fsModule: realFs, catalog,
    verifyChecksum: true, runtimeDirOverride: runtimeDir,
  });
  return { realFs, root, libDir, extract, runtimeDir, catalog, check, cleanup: () => realFs.rmSync(root, { recursive: true, force: true }) };
}

test('macOS summary runtime pins bind the dylibs the loader resolves, including alias links', async () => {
  const fixture = createPinnedLoaderRuntimeFixture('darwin');
  const { realFs, root, libDir, extract, check } = fixture;
  try {
    assert.equal((await check()).valid, true, (await check()).reason);
    const outsideDir = path.join(root, 'outside');
    realFs.mkdirSync(outsideDir);
    realFs.writeFileSync(path.join(outsideDir, 'libllama.1.1.1.dylib'), 'pinned libllama.1.1.1.dylib');
    const attacks = [
      ['an alias repointed to a planted dylib', () => {
        realFs.writeFileSync(path.join(libDir, 'evil.dylib.bin'), 'evil');
        realFs.rmSync(path.join(libDir, 'libllama.1.dylib'));
        realFs.symlinkSync('evil.dylib.bin', path.join(libDir, 'libllama.1.dylib'));
      }],
      ['an alias repointed out of the root', () => {
        realFs.rmSync(path.join(libDir, 'libllama.1.dylib'));
        realFs.symlinkSync(path.join(outsideDir, 'libllama.1.1.1.dylib'), path.join(libDir, 'libllama.1.dylib'));
      }],
      ['an extra dylib', () => realFs.writeFileSync(path.join(libDir, 'libggml-cpu-extra.dylib'), 'extra')],
      ['an extra dylib with an upper-case name', () => realFs.writeFileSync(path.join(libDir, 'LIBGGML-EXTRA.DYLIB'), 'extra')],
      ['a directory link out of the root', () => realFs.symlinkSync(outsideDir, path.join(libDir, 'plugins'))],
      ['a link out of the root outside the loader directory', () => {
        realFs.mkdirSync(path.join(extract, 'docs'));
        realFs.symlinkSync(path.join(outsideDir, 'libllama.1.1.1.dylib'), path.join(extract, 'docs', 'note'));
      }],
      ['a link to an unpinned tool', () => realFs.symlinkSync('llama-tokenize', path.join(libDir, 'tool-link'))],
    ];
    for (const [label, plant] of attacks) {
      const snapshot = path.join(root, 'snapshot');
      realFs.cpSync(extract, snapshot, { recursive: true, verbatimSymlinks: true });
      plant();
      const cache = await check();
      assert.equal(cache.valid, false, label);
      realFs.rmSync(extract, { recursive: true, force: true });
      realFs.renameSync(snapshot, extract);
      assert.equal((await check()).valid, true, `${label}: restored`);
    }
  } finally {
    fixture.cleanup();
  }
});

test('Windows summary runtime pins refuse a planted DLL and any link', async () => {
  const fixture = createPinnedLoaderRuntimeFixture('win32');
  const { realFs, root, libDir, check } = fixture;
  try {
    assert.equal((await check()).valid, true, (await check()).reason);
    const plants = [
      ['an extra DLL', path.join(libDir, 'ggml-cpu-extra.dll')],
      ['an extra DLL with an upper-case extension', path.join(libDir, 'VERSION.DLL')],
    ];
    for (const [label, planted] of plants) {
      realFs.writeFileSync(planted, 'planted');
      assert.equal((await check()).valid, false, label);
      realFs.rmSync(planted);
    }
    const outside = path.join(root, 'outside.dll');
    realFs.writeFileSync(outside, 'pinned ggml.dll');
    realFs.symlinkSync(outside, path.join(libDir, 'link.txt'));
    assert.equal((await check()).valid, false, 'a link out of the root');
    realFs.rmSync(path.join(libDir, 'link.txt'));
    assert.equal((await check()).valid, true);
  } finally {
    fixture.cleanup();
  }
});

test('a file system error in the loader-file scan reports an invalid runtime instead of failing the status call', async () => {
  const fixture = createPinnedLoaderRuntimeFixture('win32');
  const { realFs, root, extract, runtimeDir, catalog } = fixture;
  try {
    const fsModule = {
      ...realFs,
      lstatSync(targetPath, ...rest) {
        if (path.resolve(targetPath) === path.resolve(extract)) {
          throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
        }
        return realFs.lstatSync(targetPath, ...rest);
      },
    };
    const cache = await checkSummaryRuntimeCache({
      userDataDir: root, platform: 'win32', arch: 'x64', modelId: 'summary-model', fsModule, catalog,
      verifyChecksum: true, runtimeDirOverride: runtimeDir,
    });
    assert.equal(cache.valid, false);
    assert.equal(cache.installed, true);
  } finally {
    fixture.cleanup();
  }
});

test('summary checksum caches notice a file changed in place with its size and mtime kept', async () => {
  const realFs = require('node:fs');
  const root = realFs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-checksum-cache-'));
  const catalog = createCatalogWithPinnedSummaryArtifact({ sha256: CHECKSUM_TARGET_SHA256 });
  const runtime = catalog.summary.runtimeArtifacts['win32-x64'];
  runtime.artifacts[0].requiredFiles = [
    { path: 'llama-cli.exe', sha256: sha256Text('pinned-cli'), sizeBytes: Buffer.byteLength('pinned-cli') },
  ];
  const artifact = getSummaryArtifactForPlatform('summary-model', 'win32', 'x64', catalog);
  const weights = getSummaryArtifactPath(root, artifact);
  const runtimeCli = path.join(getSummaryRuntimeDir(root, artifact, realFs, catalog), 'extract', 'llama-cli.exe');
  realFs.mkdirSync(path.dirname(weights), { recursive: true });
  realFs.mkdirSync(path.dirname(runtimeCli), { recursive: true });
  realFs.writeFileSync(weights, 'checksum target\n');
  realFs.writeFileSync(runtimeCli, 'pinned-cli');
  // Whole seconds, so restoring the mtime after a rewrite gives the identical mtimeMs.
  const fixedTime = new Date(1_700_000_000_000);
  for (const filePath of [weights, runtimeCli]) realFs.utimesSync(filePath, fixedTime, fixedTime);
  const options = {
    userDataDir: root, platform: 'win32', arch: 'x64', modelId: 'summary-model', fsModule: realFs, catalog,
    verifyChecksum: true, verifyChecksumIfChanged: true,
  };
  const rewriteKeepingSizeAndMtime = (filePath, contents) => {
    const { mtimeMs, size } = realFs.statSync(filePath);
    assert.equal(Buffer.byteLength(contents), size);
    realFs.writeFileSync(filePath, contents);
    realFs.utimesSync(filePath, fixedTime, fixedTime);
    assert.equal(realFs.statSync(filePath).mtimeMs, mtimeMs);
  };
  try {
    assert.equal((await checkSummaryRuntimeCache(options)).valid, true);
    assert.equal((await checkSummaryRuntimeCache(options)).checksumSkippedUnchanged, true);
    assert.equal((await checkSummaryModelCache(options)).valid, true);
    assert.equal((await checkSummaryModelCache(options)).valid, true);

    rewriteKeepingSizeAndMtime(runtimeCli, 'tampered!!');
    const runtimeCache = await checkSummaryRuntimeCache(options);
    assert.equal(runtimeCache.valid, false);
    assert.match(runtimeCache.reason, /hash mismatch/);

    rewriteKeepingSizeAndMtime(weights, 'checksum tamper\n');
    assert.equal((await checkSummaryModelCache(options)).valid, false);
  } finally {
    realFs.rmSync(root, { recursive: true, force: true });
  }
});

function addCuda13PrimaryRuntime(catalog) {
  // Mirrors the real catalog after H-6: the CUDA 12 build stays only as the
  // previous runtime (legacy continuity) and CUDA 13.5 is the new primary.
  const legacy = catalog.summary.runtimeArtifacts['win32-x64'];
  legacy.id = 'summary-runtime-win32-x64-cuda-12.4';
  catalog.summary.currentRuntimeArtifacts = {
    'win32-x64': {
      ...structuredClone(legacy),
      id: 'summary-runtime-win32-x64-cuda-13.5',
      cudaMajor: 13,
      artifacts: [{
        ...structuredClone(legacy.artifacts[0]),
        fileName: 'runtime13.zip',
        sha256: '6175b30b0e5d8645f31851b97d40566cbcf243968d954dbc639082402f99aca7',
        sizeBytes: 19,
        downloadUrl: 'https://github.com/example/runtime13.zip',
      }],
    },
  };
  return catalog;
}

async function installLegacyCuda12Summary(fsModule, userDataDir) {
  const catalog = createCatalogWithPinnedSummaryArtifact({ sha256: CHECKSUM_TARGET_SHA256 });
  catalog.summary.runtimeArtifacts['win32-x64'].id = 'summary-runtime-win32-x64-cuda-12.4';
  await setupSummaryModel({ userDataDir, platform: 'win32', arch: 'x64', modelId: 'summary-model', fsModule, catalog,
    downloader: async ({ url, destinationPath }) => fsModule.writeFileSync(destinationPath, url.endsWith('/runtime.zip') ? 'runtime archive\n' : 'checksum target\n'),
    extractor: async (_archive, extractDir) => fsModule.writeFileSync(path.join(extractDir, 'llama-cli.exe'), 'cuda12-bin'),
  });
  const legacyDir = path.join(userDataDir, 'ai-addons', 'runtimes', 'llama-cpp', 'summary-runtime-win32-x64-cuda-12.4');
  assert.equal(fsModule.existsSync(path.join(legacyDir, 'extract', 'llama-cli.exe')), true);
  return { catalog: addCuda13PrimaryRuntime(catalog), legacyDir };
}

test('a legacy CUDA 12 summary install keeps working, and Repair moves it to CUDA 13.5 and removes the old files', async () => {
  const fsModule = createMemoryFs();
  const userDataDir = '/tmp/AvaNevis';
  const { catalog, legacyDir } = await installLegacyCuda12Summary(fsModule, userDataDir);
  const cuda13Dir = path.join(userDataDir, 'ai-addons', 'runtimes', 'llama-cpp', 'summary-runtime-win32-x64-cuda-13.5');

  // Recognised: valid install on the previous CUDA 12 build, flagged for Repair, no re-download needed to keep working.
  const before = await checkAiAddonSetupStatus({ userDataDir, platform: 'win32', arch: 'x64', fsModule, catalog });
  assert.equal(before.features.summary.setupComplete, true);
  assert.equal(before.features.summary.runtimeCache.valid, true);
  assert.equal(before.features.summary.runtimeCache.runtimeArtifact.id, 'summary-runtime-win32-x64-cuda-12.4');
  assert.equal(before.features.summary.runtimeOutdated, true);
  const entry = before.summaryLibrary.models.find((model) => model.modelId === 'summary-model');
  assert.equal(entry.runtimeOutdated, true);
  assert.equal(entry.legacyCudaMajor, 12);
  assert.match(entry.repairMessage, /Run Repair to move it to CUDA 13/);
  assert.equal(entry.additionalDownloadBytes >= 19, true, 'Repair download size includes the CUDA 13.5 runtime');

  // Repair = explicit setup of the same model: downloads only the pinned CUDA 13.5 runtime.
  const downloads = [];
  const validated = [];
  const repaired = await setupSummaryModel({ userDataDir, platform: 'win32', arch: 'x64', modelId: 'summary-model', fsModule, catalog,
    downloader: async ({ url, destinationPath }) => {
      downloads.push(url);
      fsModule.writeFileSync(destinationPath, 'runtime archive 13\n');
    },
    extractor: async (_archive, extractDir) => fsModule.writeFileSync(path.join(extractDir, 'llama-cli.exe'), 'cuda13-bin'),
    runtimeValidator: async ({ runtimeDir }) => {
      validated.push(runtimeDir);
      // The old build must still be on disk while the new one is validated.
      assert.equal(fsModule.existsSync(legacyDir), true);
    },
  });
  assert.deepEqual(downloads, ['https://github.com/example/runtime13.zip']);
  assert.deepEqual(validated, [cuda13Dir]);
  assert.equal(repaired.features.summary.setupComplete, true);
  assert.equal(repaired.features.summary.runtimeCache.runtimeArtifact.id, 'summary-runtime-win32-x64-cuda-13.5');
  assert.notEqual(repaired.features.summary.runtimeOutdated, true);
  assert.equal(fsModule.existsSync(legacyDir), false, 'old CUDA 12 runtime removed after Repair');
  for (const suffix of ['.staging', '.backup', '.adopting']) {
    assert.equal(fsModule.existsSync(`${legacyDir}${suffix}`), false);
  }
  assert.equal(fsModule.readFileSync(path.join(cuda13Dir, 'extract', 'llama-cli.exe'), 'utf8'), 'cuda13-bin');
});

test('a failed or canceled Repair keeps the legacy CUDA 12 summary install working', async () => {
  const { AI_ADDON_CANCEL_CODE } = require('../../src/ai-addon/progress-events');
  for (const mode of ['fail-download', 'cancel-download', 'fail-validate', 'cancel-validate']) {
    const fsModule = createMemoryFs();
    const userDataDir = '/tmp/AvaNevis';
    const { catalog, legacyDir } = await installLegacyCuda12Summary(fsModule, userDataDir);
    const cuda13Dir = path.join(userDataDir, 'ai-addons', 'runtimes', 'llama-cpp', 'summary-runtime-win32-x64-cuda-13.5');
    const isValidateMode = mode.endsWith('-validate');
    const run = setupSummaryModel({ userDataDir, platform: 'win32', arch: 'x64', modelId: 'summary-model', fsModule, catalog,
      downloader: async ({ destinationPath }) => {
        if (mode === 'cancel-download') {
          const error = new Error('canceled');
          error.code = AI_ADDON_CANCEL_CODE;
          throw error;
        }
        fsModule.writeFileSync(destinationPath, isValidateMode ? 'runtime archive 13\n' : 'tampered runtime\n');
      },
      extractor: async (_archive, extractDir) => {
        if (!isValidateMode) assert.fail('a tampered archive must not be extracted');
        fsModule.writeFileSync(path.join(extractDir, 'llama-cli.exe'), 'cuda13-bin');
      },
      runtimeValidator: isValidateMode
        ? async () => {
          const error = new Error(mode === 'cancel-validate' ? 'canceled' : 'smoke failed');
          if (mode === 'cancel-validate') error.code = AI_ADDON_CANCEL_CODE;
          throw error;
        }
        : undefined,
    });
    const status = await run;
    assert.equal(status.features.summary.status, 'ready', mode);
    assert.equal(status.features.summary.setupComplete, true, mode);
    assert.equal(status.features.summary.runtimeCache.valid, true, mode);
    assert.equal(status.features.summary.runtimeCache.runtimeArtifact.id, 'summary-runtime-win32-x64-cuda-12.4', mode);
    assert.equal(status.features.summary.runtimeOutdated, true, mode);
    assert.equal(fsModule.existsSync(path.join(legacyDir, 'extract', 'llama-cli.exe')), true, mode);
    assert.equal(fsModule.existsSync(cuda13Dir), false, `${mode}: failed/canceled CUDA 13 runtime is cleaned up`);
    if (mode.startsWith('fail-')) {
      assert.match(status.features.summary.error || '', /Repair failed[^]*keeps using its CUDA 12 runtime/, mode);
    }
  }
});

test('a v0.5.0 CUDA 13.5 summary install keeps working, and Repair replaces it without CUDA 12 wording', async () => {
  const { AI_ADDON_CANCEL_CODE } = require('../../src/ai-addon/progress-events');
  for (const mode of ['success', 'fail-download', 'cancel-download', 'fail-validate', 'cancel-validate']) {
    const fsModule = createMemoryFs();
    const userDataDir = '/tmp/AvaNevis';
    const { catalog } = await installLegacyCuda12Summary(fsModule, userDataDir);
    // Turn that install into the v0.5.0 one: an older build that is already CUDA 13.5.
    const runtimesDir = path.join(userDataDir, 'ai-addons', 'runtimes', 'llama-cpp');
    const oldId = 'llama-cpp-b13023-win32-x64-cuda-13.5';
    const newId = catalog.summary.currentRuntimeArtifacts['win32-x64'].id;
    const oldDir = path.join(runtimesDir, oldId);
    fsModule.renameSync(path.join(runtimesDir, 'summary-runtime-win32-x64-cuda-12.4'), oldDir);
    catalog.summary.cuda13RuntimeArtifacts = {
      'win32-x64': { ...structuredClone(catalog.summary.runtimeArtifacts['win32-x64']), id: oldId, cudaMajor: 13 },
    };

    const before = await checkAiAddonSetupStatus({ userDataDir, platform: 'win32', arch: 'x64', fsModule, catalog });
    const entry = before.summaryLibrary.models.find((model) => model.modelId === 'summary-model');
    assert.equal(before.features.summary.setupComplete, true, mode);
    assert.equal(before.features.summary.runtimeCache.runtimeArtifact.id, oldId, mode);
    assert.equal(entry.runtimeOutdated, true, mode);
    assert.equal(entry.legacyCudaMajor ?? null, null, mode);
    assert.doesNotMatch(entry.repairMessage || '', /CUDA 12/, mode);

    const stop = () => {
      const error = new Error('stopped');
      if (mode.startsWith('cancel-')) error.code = AI_ADDON_CANCEL_CODE;
      throw error;
    };
    const after = await setupSummaryModel({ userDataDir, platform: 'win32', arch: 'x64', modelId: 'summary-model', fsModule, catalog,
      downloader: async ({ url, destinationPath }) => {
        assert.equal(url, 'https://github.com/example/runtime13.zip', mode);
        if (mode.endsWith('-download')) stop();
        fsModule.writeFileSync(destinationPath, 'runtime archive 13\n');
      },
      extractor: async (_archive, extractDir) => fsModule.writeFileSync(path.join(extractDir, 'llama-cli.exe'), 'new-bin'),
      runtimeValidator: async () => {
        assert.equal(fsModule.existsSync(oldDir), true, mode);
        if (mode.endsWith('-validate')) stop();
      },
    });
    const repaired = mode === 'success';
    assert.equal(after.features.summary.setupComplete, true, mode);
    assert.equal(after.features.summary.runtimeCache.runtimeArtifact.id, repaired ? newId : oldId, mode);
    assert.equal(Boolean(after.features.summary.runtimeOutdated), !repaired, mode);
    assert.equal(fsModule.existsSync(oldDir), !repaired, mode);
    assert.equal(fsModule.existsSync(path.join(runtimesDir, newId)), repaired, mode);
    assert.doesNotMatch(after.features.summary.error || '', /CUDA 12/, mode);
  }
});

test('multi-model legacy CUDA 12 Repair removes unvalidated CUDA 13.5 runtime on failure or cancel', async () => {
  const { AI_ADDON_CANCEL_CODE } = require('../../src/ai-addon/progress-events');
  const { loadManifest, saveAiAddonManifest } = require('../../src/ai-addon/manifest-store');
  for (const mode of ['fail-validate', 'cancel-validate']) {
    const fsModule = createMemoryFs();
    const userDataDir = '/tmp/AvaNevis';
    const { catalog, legacyDir } = await installLegacyCuda12Summary(fsModule, userDataDir);
    // Register a second model in the catalog and manifest that also shares the legacy CUDA 12 install.
    const secondModel = structuredClone(catalog.summary.models[0]);
    secondModel.id = 'summary-model-2';
    secondModel.label = 'Summary Model 2';
    secondModel.artifact.fileName = 'summary-model-2.gguf';
    secondModel.artifact.platformArtifacts['win32-x64'].id = `${secondModel.artifact.platformArtifacts['win32-x64'].id}-2`;
    secondModel.artifact.platformArtifacts['win32-x64'].fileName = 'summary-model-2.gguf';
    catalog.summary.models.push(secondModel);
    const secondArtifact = getSummaryArtifactForPlatform('summary-model-2', 'win32', 'x64', catalog);
    fsModule.writeFileSync(getSummaryArtifactPath(userDataDir, secondArtifact), 'checksum target\n');
    const manifest = loadManifest({ userDataDir, fsModule, catalog });
    manifest.summaryLibrary.models['summary-model-2'] = { status: 'ready', modelId: 'summary-model-2' };
    saveAiAddonManifest({ userDataDir, fsModule, catalog, manifest });

    const cuda13Dir = path.join(userDataDir, 'ai-addons', 'runtimes', 'llama-cpp', 'summary-runtime-win32-x64-cuda-13.5');
    const status = await setupSummaryModel({
      userDataDir,
      platform: 'win32',
      arch: 'x64',
      modelId: 'summary-model',
      fsModule,
      catalog,
      downloader: async ({ destinationPath }) => fsModule.writeFileSync(destinationPath, 'runtime archive 13\n'),
      extractor: async (_archive, extractDir) => fsModule.writeFileSync(path.join(extractDir, 'llama-cli.exe'), 'cuda13-bin'),
      runtimeValidator: async () => {
        const error = new Error(mode === 'cancel-validate' ? 'canceled' : 'smoke failed');
        if (mode === 'cancel-validate') error.code = AI_ADDON_CANCEL_CODE;
        throw error;
      },
    });
    assert.equal(status.features.summary.status, 'ready', mode);
    assert.equal(status.features.summary.setupComplete, true, mode);
    assert.equal(status.features.summary.runtimeCache.runtimeArtifact.id, 'summary-runtime-win32-x64-cuda-12.4', mode);
    assert.equal(status.features.summary.runtimeOutdated, true, mode);
    assert.equal(fsModule.existsSync(cuda13Dir), false, `${mode}: unvalidated CUDA 13.5 dir must not shadow legacy CUDA 12`);
    assert.equal(fsModule.existsSync(path.join(legacyDir, 'extract', 'llama-cli.exe')), true, mode);
  }
});

test('Repair on a working legacy CUDA 12 install preserves ready status when host fails the CUDA 13 gate or artifact check', async () => {
  const { loadManifest } = require('../../src/ai-addon/manifest-store');
  const fsModule = createMemoryFs();
  const userDataDir = '/tmp/AvaNevis';
  const { catalog } = await installLegacyCuda12Summary(fsModule, userDataDir);
  const winStoreFail = {
    windowsCudaMode: 'system',
    systemCuda: {
      backends: {
        llamaCpp: {
          ready: false,
          status: 'driver_too_old',
          reason: 'NVIDIA driver 560.94 is too old for CUDA 13.',
          guidance: 'Update your NVIDIA driver to 580.65.06 or newer.',
        },
      },
    },
  };
  await assert.rejects(
    () => setupSummaryModel({
      userDataDir,
      platform: 'win32',
      arch: 'x64',
      modelId: 'summary-model',
      fsModule,
      catalog,
      cudaStatus: winStoreFail,
    }),
    /580\.65\.06/,
  );
  const afterGateFail = loadManifest({ userDataDir, fsModule, catalog });
  assert.equal(afterGateFail.features.summary.status, 'ready');
  assert.equal(afterGateFail.summaryLibrary.models['summary-model'].status, 'ready');

  // If the new CUDA 13 runtime artifact fails pinned validation, Repair also keeps the legacy CUDA 12 install ready.
  const unpinnedCatalog = structuredClone(catalog);
  unpinnedCatalog.summary.currentRuntimeArtifacts['win32-x64'].artifacts[0].sha256 = '';
  const status = await setupSummaryModel({
    userDataDir,
    platform: 'win32',
    arch: 'x64',
    modelId: 'summary-model',
    fsModule,
    catalog: unpinnedCatalog,
  });
  const persisted = loadManifest({ userDataDir, fsModule, catalog });
  assert.equal(persisted.features.summary.status, 'ready');
  assert.equal(persisted.summaryLibrary.models['summary-model'].status, 'ready');
  assert.match(persisted.features.summary.error || '', /Repair failed:.*keeps using its CUDA 12 runtime/);
  assert.equal(status.features.summary.runtimeCache.runtimeArtifact.id, 'summary-runtime-win32-x64-cuda-12.4');
  assert.equal(status.features.summary.runtimeOutdated, true);
});

test('getSummaryStorageFit accounts for CUDA 13.5 peak runtime space when repairing a legacy CUDA 12 install', async () => {
  const fsModule = createMemoryFs();
  const userDataDir = '/tmp/AvaNevis';
  const { catalog } = await installLegacyCuda12Summary(fsModule, userDataDir);
  const status = await checkAiAddonSetupStatus({ userDataDir, platform: 'win32', arch: 'x64', fsModule, catalog });
  const entry = status.summaryLibrary.models.find((model) => model.modelId === 'summary-model');
  assert.equal(entry.runtimeOutdated, true);
  assert.ok(entry.storageFit, 'storageFit should be populated');
  assert.ok(entry.storageFit.requiredBytes > 0, 'legacy CUDA 12 Repair must require non-zero peak runtime bytes');
});

test('summary removal keeps a retry record until shared runtime deletion succeeds', async () => {
  const fsModule = createMemoryFs();
  const catalog = createCatalogWithPinnedSummaryArtifact({ sha256: CHECKSUM_TARGET_SHA256 });
  const userDataDir = '/tmp/AvaNevis';
  await setupSummaryModel({ userDataDir, platform: 'win32', arch: 'x64', modelId: 'summary-model', fsModule, catalog,
    downloader: async ({ url, destinationPath }) => fsModule.writeFileSync(destinationPath, url.endsWith('/runtime.zip') ? 'runtime archive\n' : 'checksum target\n'),
    extractor: async (_archive, extractDir) => fsModule.writeFileSync(path.join(extractDir, 'llama-cli.exe'), 'bin'),
  });
  const originalRm = fsModule.rmSync.bind(fsModule);
  let failed = false;
  fsModule.rmSync = (target, options) => {
    if (!failed && target.includes(path.join('runtimes', 'llama-cpp'))) { failed = true; throw new Error('in use'); }
    return originalRm(target, options);
  };
  const options = { userDataDir, platform: 'win32', arch: 'x64', modelId: 'summary-model', fsModule, catalog };
  await assert.rejects(removeSummaryModel(options), /Could not remove .*Retry removal/);
  const first = await checkAiAddonSetupStatus(options);
  assert.match(first.summaryLibrary.models.find((model) => model.modelId === 'summary-model').error, /retry removal/i);
  const second = await removeSummaryModel({ userDataDir, platform: 'win32', arch: 'x64', modelId: 'summary-model', fsModule, catalog });
  assert.equal(second.summaryLibrary.defaultModelId, null);
  assert.equal(second.summaryLibrary.sharedRuntimeBytes, 0);
});

test('interrupted default removal remembers the replacement and counts residual runtime staging', async () => {
  const { saveAiAddonManifest, getSharedSummaryRuntimeDir } = require('../../src/ai-addon/manifest-store');
  const fsModule = createMemoryFs();
  const catalog = createCatalogWithPinnedSummaryArtifact({ sha256: CHECKSUM_TARGET_SHA256 });
  const model = catalog.summary.models[0];
  catalog.summary.models.push({ ...model, id: 'other-1' }, { ...model, id: 'other-2' });
  const ready = (modelId) => ({ modelId, status: 'ready' });
  const userDataDir = '/tmp/AvaNevis';
  saveAiAddonManifest({ userDataDir, fsModule, catalog, manifest: { features: { summary: ready('summary-model') }, summaryLibrary: { defaultModelId: 'summary-model', models: { 'summary-model': ready('summary-model'), 'other-1': ready('other-1'), 'other-2': ready('other-2') } } } });
  const dir = getSharedSummaryRuntimeDir(userDataDir, getSummaryArtifactForPlatform('summary-model', 'win32', 'x64', catalog), catalog);
  fsModule.writeFileSync(path.join(`${dir}.staging`, 'partial'), '12345');
  const originalRm = fsModule.rmSync.bind(fsModule);
  let failed = false;
  fsModule.rmSync = (target, options) => { if (!failed && target.includes(path.join('models', 'summary'))) { failed = true; throw new Error('busy'); } return originalRm(target, options); };
  const options = { userDataDir, platform: 'win32', arch: 'x64', modelId: 'summary-model', fsModule, catalog };
  await assert.rejects(removeSummaryModel({ ...options, replacementModelId: 'other-2' }), /Could not remove .*Retry removal/);
  const first = await checkAiAddonSetupStatus(options);
  assert.equal(first.summaryLibrary.defaultModelId, 'other-2');
  assert.equal(first.summaryLibrary.models.find((item) => item.modelId === 'summary-model').removalPending, true);
  assert.equal(first.summaryLibrary.sharedRuntimeBytes, 5);
  const second = await removeSummaryModel({ userDataDir, platform: 'win32', arch: 'x64', modelId: 'summary-model', fsModule, catalog });
  assert.equal(second.summaryLibrary.defaultModelId, 'other-2');
});

test('summary removal returns status using supplied Linux CUDA and device memory', async () => {
  const fsModule = createMemoryFs();
  const userDataDir = '/tmp/AvaNevis';
  const status = await removeSummaryModel({
    userDataDir, fsModule, platform: 'linux', arch: 'x64', modelId: 'qwen3.5-4b-q4-k-m',
    cudaStatus: {
      statusCode: 'ready', installed: true, deviceAvailable: true, runtimeLoadable: true,
      missingLibraries: [], matchedProfile: 'cuda12',
    },
    summaryCudaStatus: {
      feature: 'summary', profile: 'cuda13', statusCode: 'ready', installed: true, deviceAvailable: true,
      runtimeLoadable: true, missingLibraries: [], matchedProfile: 'cuda13',
    },
    deviceMemory: { totalBytes: 16 * 1024 ** 3, availableBytes: 1024 },
  });
  const fit = status.summaryLibrary.models.find((model) => model.modelId === 'qwen3.5-9b-q4-k-m').fit;
  assert.equal(fit.status, 'tight');
  assert.equal(fit.blocked, false);
  assert.equal(fit.availableMemoryBytes, 1024);
  assert.equal(status.features.summary.availability.supported, true);
});

test('Linux device check reports compatible catalog models on nominal 12 GB VRAM', async () => {
  const MiB = 1024 ** 2;
  const status = await checkAiAddonSetupStatus({
    userDataDir: '/tmp/AvaNevis', fsModule: createMemoryFs(), platform: 'linux', arch: 'x64',
    cudaStatus: {
      statusCode: 'ready', installed: true, deviceAvailable: true, runtimeLoadable: true,
      missingLibraries: [], matchedProfile: 'cuda12',
    },
    summaryCudaStatus: {
      feature: 'summary', profile: 'cuda13', statusCode: 'ready', installed: true, deviceAvailable: true,
      runtimeLoadable: true, missingLibraries: [], matchedProfile: 'cuda13',
    },
    deviceMemory: { totalBytes: 12282 * MiB, availableBytes: 12000 * MiB },
  });
  for (const modelId of ['qwen3.5-9b-q4-k-m', 'bonsai-2-9b-q2-0', 'gemma-4-12b']) {
    const { fit } = status.summaryLibrary.models.find((model) => model.modelId === modelId);
    assert.equal(fit.status, 'likely_fits', modelId);
    assert.equal(fit.blocked, false, modelId);
  }
});

test('Linux Summaries & Chat gate is CUDA 13: a ready managed CUDA 12 tree alone does not admit a new install', async () => {
  const MiB = 1024 ** 2;
  const cuda12Only = await checkAiAddonSetupStatus({
    userDataDir: '/tmp/AvaNevis', fsModule: createMemoryFs(), platform: 'linux', arch: 'x64',
    cudaStatus: {
      statusCode: 'ready', installed: true, deviceAvailable: true, runtimeLoadable: true,
      missingLibraries: [], matchedProfile: 'cuda12',
    },
    summaryCudaStatus: {
      feature: 'summary', profile: 'cuda13', statusCode: 'driverTooOld', installed: true, deviceAvailable: true,
      runtimeLoadable: false, missingLibraries: [], matchedProfile: null,
      error: 'NVIDIA driver 570.10 is older than 580.65.06.',
    },
    deviceMemory: { totalBytes: 12282 * MiB, availableBytes: 12000 * MiB },
  });
  assert.equal(cuda12Only.features.summary.availability.supported, false);
  assert.match(cuda12Only.features.summary.availability.reason, /CUDA 13/);
  assert.match(cuda12Only.features.summary.availability.reason, /CPU and cloud modes are not supported/);
  const { fit } = cuda12Only.summaryLibrary.models.find((model) => model.modelId === DEFAULT_SUMMARY_MODEL_ID);
  assert.equal(fit.blocked, true);

  // CUDA 13 ready, managed CUDA 12 missing (Speaker ID not set up): Summaries & Chat still admitted.
  const cuda13Only = await checkAiAddonSetupStatus({
    userDataDir: '/tmp/AvaNevis', fsModule: createMemoryFs(), platform: 'linux', arch: 'x64',
    cudaStatus: {
      statusCode: 'missing', installed: false, deviceAvailable: true, runtimeLoadable: false,
      missingLibraries: ['libcublas.so.12'], matchedProfile: null,
    },
    summaryCudaStatus: {
      feature: 'summary', profile: 'cuda13', statusCode: 'ready', installed: true, deviceAvailable: true,
      runtimeLoadable: true, missingLibraries: [], matchedProfile: 'cuda13',
    },
    deviceMemory: { totalBytes: 12282 * MiB, availableBytes: 12000 * MiB },
  });
  assert.equal(cuda13Only.features.summary.availability.supported, true);
  assert.equal(cuda13Only.summaryLibrary.models.find((model) => model.modelId === DEFAULT_SUMMARY_MODEL_ID).fit.blocked, false);
});

test('cold managed Linux CUDA status reports checking', async () => {
  const status = await checkAiAddonSetupStatus({
    userDataDir: '/tmp/AvaNevis', fsModule: createMemoryFs(), platform: 'linux', arch: 'x64',
    cudaStatus: null,
    deviceMemory: { cudaStatusPending: true },
  });
  const { fit } = status.summaryLibrary.models.find((model) => model.modelId === DEFAULT_SUMMARY_MODEL_ID);
  assert.equal(fit.status, 'runtime_checking');
  assert.equal(fit.blocked, true);
});

test('runtime peak space uses pinned expanded size with a legacy fallback', () => {
  const { getSummaryRuntimePeakBytes } = require('../../src/ai-addon/manifest-store');
  assert.equal(getSummaryRuntimePeakBytes({ artifacts: [{ sizeBytes: 10, expandedBytes: 90 }, { sizeBytes: 20 }] }), 160);
});

test('canceling new model setup drops ghost manifest entries and preserves existing ready default', async () => {
  const { loadManifest } = require('../../src/ai-addon/manifest-store');
  const fsModule = createMemoryFs();
  const catalog = createCatalogWithPinnedSummaryArtifact({ sha256: CHECKSUM_TARGET_SHA256 });
  const firstModel = catalog.summary.models[0];
  catalog.summary.models.push({
    ...firstModel,
    id: 'second-model',
    label: 'Second Model',
    artifact: {
      ...firstModel.artifact,
      fileName: 'second.gguf',
      platformArtifacts: {
        ...firstModel.artifact.platformArtifacts,
        'win32-x64': { ...firstModel.artifact.platformArtifacts['win32-x64'], id: 'second-win', fileName: 'second.gguf' },
      },
    },
  });
  const userDataDir = '/tmp/AvaNevis';
  await setupSummaryModel({
    userDataDir, platform: 'win32', arch: 'x64', modelId: 'summary-model', fsModule, catalog,
    downloader: async ({ url, destinationPath }) => fsModule.writeFileSync(destinationPath, url.endsWith('/runtime.zip') ? 'runtime archive\n' : 'checksum target\n'),
    extractor: async (_archive, extractDir) => fsModule.writeFileSync(path.join(extractDir, 'llama-cli.exe'), 'bin'),
  });
  const controller = new AbortController();
  const status = await setupSummaryModel({
    userDataDir, platform: 'win32', arch: 'x64', modelId: 'second-model', fsModule, catalog,
    cancelSignal: controller.signal,
    downloader: async ({ destinationPath }) => {
      fsModule.writeFileSync(destinationPath, 'partial');
      controller.abort();
    },
  });
  const manifest = loadManifest({ userDataDir, fsModule, catalog });
  assert.equal(Object.hasOwn(manifest.summaryLibrary.models, 'second-model'), false);
  assert.equal(status.features.summary.modelId, 'summary-model');
  assert.equal(status.features.summary.status, 'ready');
});

test('stale notConfigured entries do not block shared runtime removal or reclaimable byte reporting', async () => {
  const { saveAiAddonManifest, getSharedSummaryRuntimeDir } = require('../../src/ai-addon/manifest-store');
  const fsModule = createMemoryFs();
  const catalog = createCatalogWithPinnedSummaryArtifact({ sha256: CHECKSUM_TARGET_SHA256 });
  const firstModel = catalog.summary.models[0];
  catalog.summary.models.push({ ...firstModel, id: 'stale-model' });
  const userDataDir = '/tmp/AvaNevis';
  await setupSummaryModel({
    userDataDir, platform: 'win32', arch: 'x64', modelId: 'summary-model', fsModule, catalog,
    downloader: async ({ url, destinationPath }) => fsModule.writeFileSync(destinationPath, url.endsWith('/runtime.zip') ? 'runtime archive\n' : 'checksum target\n'),
    extractor: async (_archive, extractDir) => fsModule.writeFileSync(path.join(extractDir, 'llama-cli.exe'), 'bin'),
  });
  const current = JSON.parse(fsModule.readFileSync(path.join(userDataDir, 'ai-addons', 'manifest.json'), 'utf8'));
  current.summaryLibrary.models['stale-model'] = { modelId: 'stale-model', status: 'notConfigured' };
  saveAiAddonManifest({ userDataDir, manifest: current, fsModule, catalog });
  const sharedDir = getSharedSummaryRuntimeDir(userDataDir, getSummaryArtifactForPlatform('summary-model', 'win32', 'x64', catalog), catalog);
  const statusBefore = await checkAiAddonSetupStatus({ userDataDir, platform: 'win32', arch: 'x64', fsModule, catalog });
  const entry = statusBefore.summaryLibrary.models.find((m) => m.modelId === 'summary-model');
  assert.ok(entry.reclaimableBytes > entry.installedBytes);
  const afterRemove = await removeSummaryModel({ userDataDir, platform: 'win32', arch: 'x64', modelId: 'summary-model', fsModule, catalog });
  assert.equal(fsModule.existsSync(sharedDir), false);
  assert.equal(afterRemove.summaryLibrary.sharedRuntimeBytes, 0);
});

test('getSharedSummaryRuntimeDir handles unsupported architectures and status walks shared runtimes once', async () => {
  const { getSharedSummaryRuntimeDir, buildSummaryRuntimeEnv, getSummaryRuntimeDir } = require('../../src/ai-addon/manifest-store');
  const { AI_MODEL_CATALOG } = require('../../src/ai-addon-state');
  const userDataDir = '/tmp/AvaNevis';
  assert.equal(getSharedSummaryRuntimeDir(userDataDir, null, AI_MODEL_CATALOG), null);
  assert.equal(getSharedSummaryRuntimeDir(userDataDir, getSummaryArtifactForPlatform('inkling-2-mini', 'darwin', 'x64', AI_MODEL_CATALOG), AI_MODEL_CATALOG), null);

  const fsModule = createMemoryFs();
  const catalog = createCatalogWithPinnedSummaryArtifact({ sha256: CHECKSUM_TARGET_SHA256 });
  const artifact = getSummaryArtifactForPlatform('summary-model', 'win32', 'x64', catalog);
  const sharedDir = getSharedSummaryRuntimeDir(userDataDir, artifact, catalog);
  fsModule.writeFileSync(path.join(sharedDir, 'extract', 'llama-cli.exe'), 'bin');
  const readdirCalls = [];
  const origReaddir = fsModule.readdirSync.bind(fsModule);
  fsModule.readdirSync = (dir, opts) => {
    if (dir === sharedDir) readdirCalls.push(dir);
    return origReaddir(dir, opts);
  };
  await checkAiAddonSetupStatus({ userDataDir, platform: 'win32', arch: 'x64', fsModule, catalog });
  assert.equal(readdirCalls.length, 1);

  assert.equal(getSummaryRuntimeDir(userDataDir, artifact, fsModule, catalog), sharedDir);
  const fsWithRealpath = {
    ...fsModule,
    realpathSync: (p) => {
      if (!fsModule.existsSync(p)) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      return p;
    },
  };
  assert.throws(() => buildSummaryRuntimeEnv({ userDataDir, artifact, platform: 'linux', arch: 'x64', fsModule: fsWithRealpath, catalog }), /not installed/i);
});

test('verified shared runtime cleans up unreferenced legacy private runtime directory under exclusive mutation', async () => {
  const { getSharedSummaryRuntimeDir, getLegacySummaryRuntimeDir } = require('../../src/ai-addon/manifest-store');
  const fsModule = createMemoryFs();
  const catalog = createCatalogWithPinnedSummaryArtifact({ sha256: CHECKSUM_TARGET_SHA256 });
  const userDataDir = '/tmp/AvaNevis';
  const modelId = 'summary-model';
  const artifact = getSummaryArtifactForPlatform(modelId, 'win32', 'x64', catalog);
  const weights = getSummaryArtifactPath(userDataDir, artifact);
  const sharedRuntime = getSharedSummaryRuntimeDir(userDataDir, artifact, catalog);
  const legacyRuntime = getLegacySummaryRuntimeDir(userDataDir, artifact);
  fsModule.writeFileSync(weights, 'checksum target\n');
  fsModule.writeFileSync(path.join(sharedRuntime, 'extract', 'llama-cli.exe'), 'bin');
  fsModule.writeFileSync(path.join(legacyRuntime, 'extract', 'llama-cli.exe'), 'old-bin');
  let exclusiveCalls = 0;
  await validateSummaryModel({
    userDataDir,
    platform: 'win32',
    arch: 'x64',
    modelId,
    fsModule,
    catalog,
    runtimeValidator: async () => ({ ok: true }),
    runExclusiveMutation: async (op) => {
      exclusiveCalls += 1;
      return op();
    },
  });
  assert.equal(exclusiveCalls, 1);
  assert.equal(fsModule.existsSync(legacyRuntime), false);
  assert.equal(fsModule.existsSync(path.join(sharedRuntime, 'extract', 'llama-cli.exe')), true);
});

test('setupSummaryModel hands off fresh post-unload deviceMemory to final validateSummaryModel status', async () => {
  const GiB = 1024 ** 3;
  const fsModule = createMemoryFs();
  const catalog = createCatalogWithPinnedSummaryArtifact({ sha256: CHECKSUM_TARGET_SHA256 });
  const userDataDir = '/tmp/AvaNevis';
  let modelUnloaded = false;
  let memoryReads = 0;

  const status = await setupSummaryModel({
    userDataDir,
    platform: 'win32',
    arch: 'x64',
    modelId: 'summary-model',
    fsModule,
    catalog,
    deviceMemory: { totalBytes: 12 * GiB, availableBytes: 5 * GiB },
    getDeviceMemory: async () => {
      memoryReads += 1;
      return modelUnloaded
        ? { totalBytes: 12 * GiB, availableBytes: 11 * GiB }
        : { totalBytes: 12 * GiB, availableBytes: 5 * GiB };
    },
    downloader: async ({ url, destinationPath }) => {
      fsModule.writeFileSync(destinationPath, url.endsWith('/runtime.zip') ? 'runtime archive\n' : 'checksum target\n');
    },
    extractor: async (_archive, extractDir) => {
      fsModule.writeFileSync(path.join(extractDir, 'llama-cli.exe'), 'bin');
    },
    runExclusiveMutation: async (operation) => {
      modelUnloaded = true;
      return operation();
    },
    runtimeValidator: async () => ({ ok: true }),
  });

  assert.equal(status.features.summary.status, 'ready');
  assert.equal(memoryReads, 1);
  const entry = status.summaryLibrary.models.find((item) => item.modelId === 'summary-model');
  assert.equal(entry.fit.availableMemoryBytes, 11 * GiB);
});

test('validateSummaryModel re-reads fresh deviceMemory after runtimeValidator finishes', async () => {
  const GiB = 1024 ** 3;
  const fsModule = createMemoryFs();
  const catalog = createCatalogWithPinnedSummaryArtifact({ sha256: CHECKSUM_TARGET_SHA256 });
  const userDataDir = '/tmp/AvaNevis';
  const artifact = getSummaryArtifactForPlatform('summary-model', 'win32', 'x64', catalog);
  fsModule.writeFileSync(getSummaryArtifactPath(userDataDir, artifact), 'checksum target\n');
  const runtimeExecutable = getSummaryRuntimeExecutablePath(userDataDir, artifact, catalog.summary.runtimeArtifacts['win32-x64']);
  fsModule.writeFileSync(runtimeExecutable, 'bin');

  let validated = false;
  const status = await validateSummaryModel({
    userDataDir,
    platform: 'win32',
    arch: 'x64',
    modelId: 'summary-model',
    fsModule,
    catalog,
    deviceMemory: { totalBytes: 12 * GiB, availableBytes: 2 * GiB },
    getDeviceMemory: async () => (
      validated
        ? { totalBytes: 12 * GiB, availableBytes: 11 * GiB }
        : { totalBytes: 12 * GiB, availableBytes: 2 * GiB }
    ),
    runtimeValidator: async () => {
      validated = true;
      return { ok: true };
    },
  });

  assert.equal(status.features.summary.status, 'ready');
  assert.equal(status.features.summary.fit.availableMemoryBytes, 11 * GiB);
});

test('setupSummaryModel uses getDeviceMemory for pre-check when static deviceMemory is omitted', async () => {
  const GiB = 1024 ** 3;
  const fsModule = createMemoryFs();
  const catalog = createCatalogWithPinnedSummaryArtifact({ sha256: CHECKSUM_TARGET_SHA256 });
  catalog.summary.models[0].artifact.estimatedSizeBytes = 6 * GiB;
  catalog.summary.models[0].artifact.platformArtifacts['win32-x64'].estimatedSizeBytes = 6 * GiB;
  let downloads = 0;

  await assert.rejects(
    setupSummaryModel({
      userDataDir: '/tmp/AvaNevis',
      platform: 'win32',
      arch: 'x64',
      modelId: 'summary-model',
      fsModule,
      catalog,
      getDeviceMemory: async () => ({ totalBytes: 4 * GiB, availableBytes: 3 * GiB }),
      downloader: async () => {
        downloads += 1;
      },
    }),
    /more graphics memory/i,
  );
  assert.equal(downloads, 0);
});

test('validateSummaryRuntimeArtifact accepts the current b13171 pins and the legacy b13023 and b12631 pins', () => {
  const { validateSummaryRuntimeArtifact } = require('../../src/ai-addon/manifest-store');
  const { AI_MODEL_CATALOG } = require('../../src/ai-addon-state');
  for (const [platform, arch] of [['darwin', 'arm64'], ['win32', 'x64'], ['linux', 'x64']]) {
    const runtime = getSummaryRuntimeArtifactForPlatform(platform, arch, AI_MODEL_CATALOG, 'gemma-4-e4b');
    assert.equal(runtime.version, 'b13171');
    assert.equal(runtime.cudaMajor, platform === 'darwin' ? undefined : 13);
    assert.equal(validateSummaryRuntimeArtifact(runtime), null);
    const current = AI_MODEL_CATALOG.summary.b13023RuntimeArtifacts[`${platform}-${arch}`];
    assert.equal(current.version, 'b13023');
    assert.equal(validateSummaryRuntimeArtifact(current), null);
    const legacyB12631 = AI_MODEL_CATALOG.summary.b12631RuntimeArtifacts[`${platform}-${arch}`];
    assert.equal(legacyB12631.version, 'b12631');
    assert.equal(validateSummaryRuntimeArtifact(legacyB12631), null);
    for (const archive of [...current.artifacts, ...legacyB12631.artifacts]) {
      assert.match(archive.downloadUrl, /^https:\/\/api\.github\.com\/repos\/ggml-org\/llama\.cpp\/releases\/assets\/\d+$/);
    }
  }
  for (const [platform, arch] of [['win32', 'x64'], ['linux', 'x64']]) {
    const cuda13 = AI_MODEL_CATALOG.summary.cuda13RuntimeArtifacts[`${platform}-${arch}`];
    assert.equal(cuda13.version, 'b13023');
    assert.equal(cuda13.cudaMajor, 13);
    assert.equal(validateSummaryRuntimeArtifact(cuda13), null);
    for (const archive of cuda13.artifacts) {
      assert.match(archive.downloadUrl, /^https:\/\/api\.github\.com\/repos\/ggml-org\/llama\.cpp\/releases\/assets\/\d+$/);
    }
  }
  const tamperedCuda13 = structuredClone(AI_MODEL_CATALOG.summary.currentRuntimeArtifacts['linux-x64']);
  tamperedCuda13.commit = '0'.repeat(40);
  assert.match(validateSummaryRuntimeArtifact(tamperedCuda13), /pinned x86_64 CUDA build/);

  // A CUDA 13 entry whose archive hash or extracted-file hash differs from the catalog pin is rejected.
  const tamperedArchive = structuredClone(AI_MODEL_CATALOG.summary.currentRuntimeArtifacts['linux-x64']);
  tamperedArchive.artifacts[0].sha256 = '0'.repeat(64);
  assert.match(validateSummaryRuntimeArtifact(tamperedArchive), /does not match its pinned archives/);
  const tamperedFile = structuredClone(AI_MODEL_CATALOG.summary.currentRuntimeArtifacts['linux-x64']);
  tamperedFile.artifacts[1].requiredFiles[0].sha256 = '1'.repeat(64);
  assert.match(validateSummaryRuntimeArtifact(tamperedFile), /does not match its pinned archives/);
  const swappedArchive = structuredClone(AI_MODEL_CATALOG.summary.currentRuntimeArtifacts['linux-x64']);
  swappedArchive.artifacts[1] = structuredClone(AI_MODEL_CATALOG.summary.b13023RuntimeArtifacts['linux-x64'].artifacts[1]);
  assert.match(validateSummaryRuntimeArtifact(swappedArchive), /does not match its pinned archives|bundled CUDA dependency: libcudart\.so\.13/);

  // Wrong major: a CUDA 13 runtime may not pull a CUDA 12 or managed-tree library (one CUDA source).
  const wrongMajor = structuredClone(AI_MODEL_CATALOG.summary.currentRuntimeArtifacts['linux-x64']);
  wrongMajor.requiredDynamicLibraries.push({ fileName: 'libcublas.so.12', source: 'managed-cuda12', relativePath: 'nvidia/cublas/lib/libcublas.so.12' });
  assert.match(validateSummaryRuntimeArtifact(wrongMajor), /must not load CUDA 12 libraries: libcublas\.so\.12/);
  const wrongMajorDeclared = structuredClone(AI_MODEL_CATALOG.summary.currentRuntimeArtifacts['linux-x64']);
  wrongMajorDeclared.cudaMajor = 12;
  assert.match(validateSummaryRuntimeArtifact(wrongMajorDeclared), /CUDA/);

  const missingCuda13Lib = structuredClone(AI_MODEL_CATALOG.summary.currentRuntimeArtifacts['linux-x64']);
  const cuda13Archive = missingCuda13Lib.artifacts.find((archive) => archive.kind === 'cuda-runtime-archive');
  cuda13Archive.requiredFiles = cuda13Archive.requiredFiles.filter((file) => !file.path.endsWith('/libcublasLt.so.13'));
  assert.match(validateSummaryRuntimeArtifact(missingCuda13Lib), /libcublasLt\.so\.13/);

  // The pre-H-6 Linux default (ai-dock v0.3.0, CUDA 12 + NCCL) stays valid for legacy continuity only.
  const legacyLinux = AI_MODEL_CATALOG.summary.runtimeArtifacts['linux-x64'];
  assert.equal(legacyLinux.id, 'llama-cpp-v0.3.0-linux-x64-cuda-12.8');
  assert.equal(validateSummaryRuntimeArtifact(legacyLinux), null);
  const missingNccl = structuredClone(legacyLinux);
  missingNccl.artifacts = missingNccl.artifacts.filter((archive) => archive.kind !== 'nccl-wheel');
  assert.match(validateSummaryRuntimeArtifact(missingNccl), /NCCL/);
});

test('checkSummaryRuntimeCache keeps an installed CUDA 12 runtime working as a legacy install until the CUDA 13.5 runtime is installed', async () => {
  const { AI_MODEL_CATALOG } = require('../../src/ai-addon-state');
  const fsModule = createMemoryFs();
  const userDataDir = '/tmp/AvaNevis';
  const runtimeRoot = path.join(userDataDir, 'ai-addons', 'runtimes', 'llama-cpp');
  const legacyB12631Dir = path.join(runtimeRoot, 'llama-cpp-b12631-win32-x64-cuda-12.4', 'extract');
  fsModule.mkdirSync(legacyB12631Dir, { recursive: true });
  fsModule.writeFileSync(path.join(legacyB12631Dir, 'llama-cli.exe'), 'legacy-b12631-bin');
  const check = () => checkSummaryRuntimeCache({
    userDataDir, platform: 'win32', arch: 'x64', modelId: 'gemma-4-e4b', fsModule, catalog: AI_MODEL_CATALOG, verifyChecksum: true,
  });

  // With only legacy b12631 on disk, gemma-4-e4b stays valid (no forced re-download) and is flagged for Repair.
  const fallbackCache = await check();
  assert.equal(fallbackCache.installed, true);
  assert.equal(fallbackCache.valid, true);
  assert.equal(fallbackCache.legacyRuntimeFallback, true);
  assert.equal(fallbackCache.runtimeOutdated, true);
  assert.equal(fallbackCache.legacyCudaMajor, 12);
  assert.match(fallbackCache.repairMessage, /older CUDA 12 runtime\. Run Repair to move it to CUDA 13\./);
  assert.equal(fallbackCache.runtimeArtifact.id, 'llama-cpp-b12631-win32-x64-cuda-12.4');

  // The pre-H-6 b13023 CUDA 12.4 build is preferred over b12631, and is still legacy.
  const b13023Cuda12Dir = path.join(runtimeRoot, 'llama-cpp-b13023-win32-x64-cuda-12.4', 'extract');
  fsModule.mkdirSync(b13023Cuda12Dir, { recursive: true });
  fsModule.writeFileSync(path.join(b13023Cuda12Dir, 'llama-cli.exe'), 'b13023-cuda12-bin');
  const b13023Cuda12 = await check();
  assert.equal(b13023Cuda12.valid, true);
  assert.equal(b13023Cuda12.runtimeArtifact.id, 'llama-cpp-b13023-win32-x64-cuda-12.4');
  assert.equal(b13023Cuda12.runtimeOutdated, true);

  // v0.5.0's b13023 CUDA 13.5 build is preferred next. It is outdated, but it is not CUDA 12.
  const b13023Cuda13Dir = path.join(runtimeRoot, 'llama-cpp-b13023-win32-x64-cuda-13.5', 'extract');
  fsModule.mkdirSync(b13023Cuda13Dir, { recursive: true });
  fsModule.writeFileSync(path.join(b13023Cuda13Dir, 'llama-cli.exe'), 'b13023-cuda13-bin');
  const b13023Cuda13 = await check();
  assert.equal(b13023Cuda13.valid, true);
  assert.equal(b13023Cuda13.runtimeArtifact.id, 'llama-cpp-b13023-win32-x64-cuda-13.5');
  assert.equal(b13023Cuda13.runtimeOutdated, true);
  assert.equal(b13023Cuda13.legacyCudaMajor, undefined);
  assert.equal(b13023Cuda13.repairMessage, 'This model uses an older runtime. Run Repair to upgrade to the shared llama.cpp b13171 runtime.');

  // A CUDA 13.5 folder whose files are not the pinned build is flagged, never trusted.
  const cuda13Dir = path.join(runtimeRoot, 'llama-cpp-b13171-win32-x64-cuda-13.5', 'extract');
  fsModule.mkdirSync(cuda13Dir, { recursive: true });
  fsModule.writeFileSync(path.join(cuda13Dir, 'llama-cli.exe'), 'cuda13-bin');
  const unpinnedCache = await check();
  assert.equal(unpinnedCache.installed, true);
  assert.equal(unpinnedCache.valid, false);
  assert.equal(unpinnedCache.runtimeArtifact.id, 'llama-cpp-b13171-win32-x64-cuda-13.5');

  // Once the pinned CUDA 13.5 primary is installed it takes precedence and nothing is flagged.
  const tinyPinnedCatalog = structuredClone(AI_MODEL_CATALOG);
  const [cuda13Archive, cudartArchive] = tinyPinnedCatalog.summary.currentRuntimeArtifacts['win32-x64'].artifacts;
  cuda13Archive.requiredFiles = [{ path: 'llama-cli.exe', sha256: sha256Text('cuda13-bin'), sizeBytes: 10 }];
  cudartArchive.requiredFiles = [];
  const upgradedCache = await checkSummaryRuntimeCache({
    userDataDir, platform: 'win32', arch: 'x64', modelId: 'gemma-4-e4b', fsModule, catalog: tinyPinnedCatalog, verifyChecksum: true,
  });
  assert.equal(upgradedCache.installed, true);
  assert.equal(upgradedCache.valid, true);
  assert.equal(upgradedCache.legacyRuntimeFallback, undefined);
  assert.equal(upgradedCache.runtimeOutdated, undefined);
  assert.equal(upgradedCache.runtimeArtifact.id, 'llama-cpp-b13171-win32-x64-cuda-13.5');
  assert.equal(upgradedCache.runtimeArtifact.cudaMajor, 13);

  // Qwen3.5 (default) legacy install on b9173 CUDA 12.4 is recognised the same way.
  const qwenFs = createMemoryFs();
  const b9173Dir = path.join(runtimeRoot, 'llama-cpp-b9173-win32-x64-cuda-12.4', 'extract');
  qwenFs.mkdirSync(b9173Dir, { recursive: true });
  qwenFs.writeFileSync(path.join(b9173Dir, 'llama-cli.exe'), 'b9173-bin');
  const qwen = await checkSummaryRuntimeCache({
    userDataDir, platform: 'win32', arch: 'x64', modelId: 'qwen3.5-9b-q4-k-m', fsModule: qwenFs, catalog: AI_MODEL_CATALOG, verifyChecksum: true,
  });
  assert.equal(qwen.valid, true);
  assert.equal(qwen.runtimeArtifact.id, 'llama-cpp-b9173-win32-x64-cuda-12.4');
  assert.equal(qwen.runtimeOutdated, true);
});

// Linux profile with the shared legacy b12631 CUDA 12 runtime installed, pinned with
// tiny real payloads so verification hashes real bytes quickly.
function createLinuxB12631LegacyFixture() {
  const { AI_MODEL_CATALOG } = require('../../src/ai-addon-state');
  const baseFs = createMemoryFs();
  const statSyncImpl = (targetPath) => {
    if (!baseFs.existsSync(targetPath)) {
      throw Object.assign(new Error(`ENOENT: ${targetPath}`), { code: 'ENOENT' });
    }
    const stat = baseFs.statSync(targetPath);
    const isDir = stat.isDirectory();
    return {
      ...stat,
      mode: isDir ? 0o040755 : 0o100644,
      isFile: () => !isDir,
      isSymbolicLink: () => false,
    };
  };
  const fsModule = {
    ...baseFs,
    statSync: statSyncImpl,
    lstatSync: statSyncImpl,
    realpathSync(targetPath) {
      if (!baseFs.existsSync(targetPath)) {
        throw Object.assign(new Error(`ENOENT: ${targetPath}`), { code: 'ENOENT' });
      }
      return path.resolve(targetPath);
    },
  };
  const userDataDir = path.resolve('/tmp/AvaNevisLinuxLegacy');
  fsModule.mkdirSync(path.join(userDataDir, 'ai-addons', 'cuda', 'python', 'nvidia', 'cublas', 'lib'), { recursive: true });
  fsModule.mkdirSync(path.join(userDataDir, 'ai-addons', 'cuda', 'python', 'nvidia', 'cudnn', 'lib'), { recursive: true });
  const legacyRuntime = AI_MODEL_CATALOG.summary.b12631RuntimeArtifacts['linux-x64'];
  for (const library of legacyRuntime.requiredDynamicLibraries || []) {
    if (library.source === 'nvidia-driver' || library.source === 'system') {
      fsModule.writeFileSync(path.resolve('/usr/lib', library.fileName), 'mock-system-lib');
    }
  }

  // Build a fast-hashing catalog with real b12631 Linux runtime ID and tiny pinned payloads.
  const catalog = structuredClone(AI_MODEL_CATALOG);
  const tinyPayload = (text) => {
    const buf = Buffer.from(text);
    return {
      buf,
      sizeBytes: buf.length,
      sha256: crypto.createHash('sha256').update(buf).digest('hex'),
    };
  };
  const customLegacy = catalog.summary.b12631RuntimeArtifacts['linux-x64'];
  const libDir = path.join(userDataDir, 'ai-addons', 'runtimes', 'llama-cpp', customLegacy.id, 'extract');
  for (const archive of customLegacy.artifacts) {
    archive.requiredFiles = archive.requiredFiles.map((file) => {
      const content = tinyPayload(`tiny-${file.path}`);
      const diskPath = path.join(libDir, ...file.path.split('/'));
      fsModule.mkdirSync(path.dirname(diskPath), { recursive: true });
      fsModule.writeFileSync(diskPath, content.buf);
      return { path: file.path, sizeBytes: content.sizeBytes, sha256: content.sha256 };
    });
  }
  return { fsModule, userDataDir, catalog, legacyRuntime, libDir, tinyPayload };
}

test('a Linux per-model runtime folder holding a pinned legacy CUDA 12 build is a legacy runtime that needs Repair', async () => {
  const { getLegacySummaryRuntimeDir } = require('../../src/ai-addon/manifest-store');
  const { fsModule, userDataDir, catalog, libDir } = createLinuxB12631LegacyFixture();
  const modelId = 'gemma-4-12b';
  const legacyRuntime = catalog.summary.b12631RuntimeArtifacts['linux-x64'];
  const perModelDir = getLegacySummaryRuntimeDir(userDataDir, getSummaryArtifactForPlatform(modelId, 'linux', 'x64', catalog));
  for (const archive of legacyRuntime.artifacts) {
    for (const file of archive.requiredFiles) {
      const source = path.join(libDir, ...file.path.split('/'));
      const target = path.join(perModelDir, 'extract', ...file.path.split('/'));
      fsModule.mkdirSync(path.dirname(target), { recursive: true });
      fsModule.writeFileSync(target, fsModule.readFileSync(source));
    }
  }
  fsModule.rmSync(path.dirname(libDir), { recursive: true, force: true });
  for (const verifyChecksum of [false, true]) {
    const runtimeCache = await checkSummaryRuntimeCache({ userDataDir, platform: 'linux', arch: 'x64', modelId, fsModule, catalog, verifyChecksum });
    assert.equal(runtimeCache.runtimeDir, perModelDir);
    assert.equal(runtimeCache.valid, true, runtimeCache.reason);
    assert.equal(runtimeCache.runtimeOutdated, true);
    assert.equal(runtimeCache.legacyCudaMajor, 12);
    assert.equal(runtimeCache.runtimeArtifact.id, legacyRuntime.id);
  }
  // A changed pinned file is not that build: the folder fails validation as before.
  const cli = path.join(perModelDir, 'extract', 'llama-b12631', 'llama-cli');
  fsModule.writeFileSync(cli, Buffer.alloc(fsModule.statSync(cli).size, 0x41));
  const tampered = await checkSummaryRuntimeCache({ userDataDir, platform: 'linux', arch: 'x64', modelId, fsModule, catalog, verifyChecksum: true });
  assert.equal(tampered.valid, false);
  assert.notEqual(tampered.runtimeOutdated, true);
});

test('Linux b12631 legacy continuity verifies pinned files, builds runtime env, and preserves/cleans up shared runtime across models', async () => {
  const { buildSummaryRuntimeEnv, saveAiAddonManifest, getSummaryModelCacheDir } = require('../../src/ai-addon/manifest-store');
  const { fsModule, userDataDir, catalog, legacyRuntime, libDir, tinyPayload } = createLinuxB12631LegacyFixture();
  const b12631Cli = path.join(libDir, 'llama-b12631', 'llama-cli');
  const b12631CliPayload = tinyPayload('tiny-llama-b12631/llama-cli');
  assert.equal(fsModule.existsSync(b12631Cli), true);
  assert.equal(fsModule.statSync(b12631Cli).size, b12631CliPayload.sizeBytes);

  const linuxFallback = await checkSummaryRuntimeCache({
    userDataDir,
    platform: 'linux',
    arch: 'x64',
    modelId: 'gemma-4-e4b',
    fsModule,
    catalog,
    verifyChecksum: true,
  });
  assert.equal(linuxFallback.installed, true);
  assert.equal(linuxFallback.valid, true);
  assert.equal(linuxFallback.legacyRuntimeFallback, true);
  assert.equal(linuxFallback.runtimeArtifact.id, legacyRuntime.id);

  const artifact = getSummaryArtifactForPlatform('gemma-4-e4b', 'linux', 'x64', catalog);
  const runtimeEnv = buildSummaryRuntimeEnv({
    userDataDir,
    artifact,
    runtimeArtifact: linuxFallback.runtimeArtifact,
    platform: 'linux',
    arch: 'x64',
    fsModule,
    catalog,
    driverLibraryDirs: ['/usr/lib'],
  });
  assert.ok(runtimeEnv.LD_LIBRARY_PATH.includes(path.join(libDir, 'llama-b12631')));
  assert.ok(runtimeEnv.LD_LIBRARY_PATH.includes(path.join(libDir, 'cudart-llama-b12631-bin-ubuntu-cuda-12.8-x64')));

  // Two unified models share legacy b12631; removing the first preserves it, removing the second cleans it up.
  const gemmaArtifact = getSummaryArtifactForPlatform('gemma-4-e4b', 'linux', 'x64', catalog);
  const inklingArtifact = getSummaryArtifactForPlatform('inkling-2-mini', 'linux', 'x64', catalog);
  const gemmaPath = path.join(getSummaryModelCacheDir(userDataDir, 'gemma-4-e4b'), gemmaArtifact.fileName);
  const inklingPath = path.join(getSummaryModelCacheDir(userDataDir, 'inkling-2-mini'), inklingArtifact.fileName);
  fsModule.mkdirSync(path.dirname(gemmaPath), { recursive: true });
  fsModule.mkdirSync(path.dirname(inklingPath), { recursive: true });
  fsModule.writeFileSync(gemmaPath, 'gemma-weights');
  fsModule.writeFileSync(inklingPath, 'inkling-weights');
  saveAiAddonManifest({
    userDataDir,
    fsModule,
    catalog,
    manifest: {
      version: 1,
      features: { summary: { status: 'ready', modelId: 'gemma-4-e4b' } },
      summaryLibrary: {
        defaultModelId: 'gemma-4-e4b',
        models: {
          'gemma-4-e4b': { status: 'ready', modelId: 'gemma-4-e4b' },
          'inkling-2-mini': { status: 'ready', modelId: 'inkling-2-mini' },
        },
      },
    },
  });

  await removeSummaryModel({
    userDataDir,
    platform: 'linux',
    arch: 'x64',
    modelId: 'gemma-4-e4b',
    replacementModelId: 'inkling-2-mini',
    safeStorage: createSafeStorage(),
    fsModule,
    catalog,
  });
  assert.equal(fsModule.existsSync(path.dirname(libDir)), true, 'shared b12631 runtime must stay for remaining model');

  await removeSummaryModel({
    userDataDir,
    platform: 'linux',
    arch: 'x64',
    modelId: 'inkling-2-mini',
    safeStorage: createSafeStorage(),
    fsModule,
    catalog,
  });
  assert.equal(fsModule.existsSync(path.dirname(libDir)), false, 'shared b12631 runtime must be cleaned up after last model removal');
});

test('a missing model does not inherit the default model status through a shared Linux legacy runtime', async () => {
  const { saveAiAddonManifest, getSummaryModelCacheDir } = require('../../src/ai-addon/manifest-store');
  const { fsModule, userDataDir, catalog, legacyRuntime } = createLinuxB12631LegacyFixture();
  const gemmaArtifact = getSummaryArtifactForPlatform('gemma-4-e4b', 'linux', 'x64', catalog);
  const gemmaPath = path.join(getSummaryModelCacheDir(userDataDir, 'gemma-4-e4b'), gemmaArtifact.fileName);
  fsModule.mkdirSync(path.dirname(gemmaPath), { recursive: true });
  fsModule.writeFileSync(gemmaPath, 'gemma-weights');
  saveAiAddonManifest({
    userDataDir,
    fsModule,
    catalog,
    manifest: {
      version: 1,
      features: { summary: { status: 'ready', modelId: 'gemma-4-e4b' } },
      summaryLibrary: {
        defaultModelId: 'gemma-4-e4b',
        models: { 'gemma-4-e4b': { status: 'ready', modelId: 'gemma-4-e4b' } },
      },
    },
  });
  const options = {
    userDataDir,
    platform: 'linux',
    arch: 'x64',
    fsModule,
    catalog,
    cudaStatus: {
      statusCode: 'ready', installed: true, deviceAvailable: true, runtimeLoadable: true,
      missingLibraries: [], matchedProfile: 'cuda12',
    },
  };

  // inkling-2-mini was never set up, but its runtime check finds gemma's shared b12631 runtime.
  const inkling = await checkAiAddonSetupStatus({ ...options, summaryModelId: 'inkling-2-mini' });
  assert.equal(inkling.features.summary.runtimeCache.runtimeArtifact.id, legacyRuntime.id);
  assert.equal(inkling.features.summary.modelId, 'inkling-2-mini');
  assert.equal(inkling.features.summary.status, 'notConfigured');
  assert.equal(inkling.features.summary.error ?? null, null);
  assert.equal(inkling.features.summary.setupComplete, false);
  assert.equal(inkling.features.summary.cache.installed, false);
  const inklingRow = inkling.summaryLibrary.models.find((m) => m.modelId === 'inkling-2-mini');
  assert.equal(inklingRow.installed, false);
  assert.notEqual(inklingRow.status, 'ready');
  assert.equal(inklingRow.setupComplete, false);

  // A weights file left without a setup record (setup never finished) is not ready either.
  const inklingArtifact = getSummaryArtifactForPlatform('inkling-2-mini', 'linux', 'x64', catalog);
  const inklingPath = path.join(getSummaryModelCacheDir(userDataDir, 'inkling-2-mini'), inklingArtifact.fileName);
  fsModule.mkdirSync(path.dirname(inklingPath), { recursive: true });
  fsModule.writeFileSync(inklingPath, 'inkling-weights');
  const unfinished = await checkAiAddonSetupStatus({ ...options, summaryModelId: 'inkling-2-mini' });
  assert.equal(unfinished.features.summary.status, 'notConfigured');
  assert.equal(unfinished.features.summary.setupComplete, false);
  fsModule.unlinkSync(inklingPath);

  // The default model that owns the runtime keeps its persisted ready status.
  const gemma = await checkAiAddonSetupStatus(options);
  assert.equal(gemma.features.summary.modelId, 'gemma-4-e4b');
  assert.equal(gemma.features.summary.status, 'ready');
});

test('validateSummaryRuntimeArtifact requires the audited Linux CUDA archive and library closure', () => {
  const { validateSummaryRuntimeArtifact } = require('../../src/ai-addon/manifest-store');
  const { AI_MODEL_CATALOG } = require('../../src/ai-addon-state');
  const cuda13 = getSummaryRuntimeArtifactForPlatform('linux', 'x64', undefined, 'gemma-4-e4b');
  assert.equal(cuda13.id, 'llama-cpp-b13171-linux-x64-cuda-13.5');
  const cuda13MissingArchive = structuredClone(cuda13);
  cuda13MissingArchive.artifacts = cuda13MissingArchive.artifacts.filter((archive) => archive.kind !== 'cuda-runtime-archive');
  assert.match(validateSummaryRuntimeArtifact(cuda13MissingArchive), /pinned archives|CUDA 13\.5 archive/);
  for (const fileName of ['libcudart.so.13', 'libcublasLt.so.13']) {
    const wrongSource13 = structuredClone(cuda13);
    wrongSource13.requiredDynamicLibraries.find((library) => library.fileName === fileName).source = 'system';
    assert.match(validateSummaryRuntimeArtifact(wrongSource13), new RegExp(fileName.replace(/\./g, '\\.')));
  }
  const cuda13MissingDriver = structuredClone(cuda13);
  cuda13MissingDriver.requiredDynamicLibraries = cuda13MissingDriver.requiredDynamicLibraries.filter((library) => library.source !== 'nvidia-driver');
  assert.match(validateSummaryRuntimeArtifact(cuda13MissingDriver), /NVIDIA driver/);

  // Legacy b13023 CUDA 12.8 closure (pre-H-6 installs) keeps its own checks.
  const candidate = AI_MODEL_CATALOG.summary.b13023RuntimeArtifacts['linux-x64'];

  const missingArchive = structuredClone(candidate);
  missingArchive.artifacts = missingArchive.artifacts.filter((archive) => archive.kind !== 'cuda-runtime-archive');
  missingArchive.requiredDynamicLibraries = [{ fileName: 'libm.so.6', source: 'system' }];
  assert.match(validateSummaryRuntimeArtifact(missingArchive), /CUDA 12\.8 archive/);

  const missingPin = structuredClone(candidate);
  const cudaArchive = missingPin.artifacts.find((archive) => archive.kind === 'cuda-runtime-archive');
  cudaArchive.requiredFiles = cudaArchive.requiredFiles.filter((file) => !file.path.endsWith('/libcublasLt.so.12'));
  assert.match(validateSummaryRuntimeArtifact(missingPin), /libcublasLt\.so\.12/);

  const wrongSource = structuredClone(candidate);
  wrongSource.requiredDynamicLibraries.find((library) => library.fileName === 'libcudart.so.12').source = 'system';
  assert.match(validateSummaryRuntimeArtifact(wrongSource), /libcudart\.so\.12/);

  const missingDriver = structuredClone(candidate);
  missingDriver.requiredDynamicLibraries = missingDriver.requiredDynamicLibraries.filter((library) => library.source !== 'nvidia-driver');
  assert.match(validateSummaryRuntimeArtifact(missingDriver), /NVIDIA driver/);

  assert.match(validateSummaryRuntimeArtifact({ ...candidate, commit: '0'.repeat(40) }), /NCCL/);
});

test('retired bonsai-2-27b-q2-0 is hidden on fresh profiles, stays valid when installed, blocks setup, and cleans up safely', async () => {
  const { saveAiAddonManifest, getSharedSummaryRuntimeDir, getSummaryModelCacheDir } = require('../../src/ai-addon/manifest-store');
  const { AI_MODEL_CATALOG } = require('../../src/ai-addon-state');

  const freshFs = createMemoryFs();
  const userDataDir = '/tmp/AvaNevis';
  const freshStatus = await checkAiAddonSetupStatus({
    userDataDir,
    platform: 'win32',
    arch: 'x64',
    fsModule: freshFs,
    catalog: AI_MODEL_CATALOG,
  });
  assert.equal(freshStatus.summaryLibrary.models.some((m) => m.modelId === 'bonsai-2-27b-q2-0'), false);
  assert.equal(freshStatus.summaryLibrary.models.some((m) => m.modelId === 'bonsai-2.5-27b-q2-0'), true);

  // Build a fast-hashing catalog preserving real retiredModels / b12631 structure.
  const fsModule = createMemoryFs();
  const baseCatalog = createCatalogWithPinnedSummaryArtifact({ sha256: CHECKSUM_TARGET_SHA256 });
  const baseModel = baseCatalog.summary.models[0];
  const bonsai25 = {
    ...structuredClone(baseModel),
    id: 'bonsai-2.5-27b-q2-0',
    label: 'Bonsai 2.5 27B',
    artifact: {
      ...structuredClone(baseModel.artifact),
      fileName: 'Ternary-Bonsai-2.5-27B-Q2_0.gguf',
      platformArtifacts: {
        ...structuredClone(baseModel.artifact.platformArtifacts),
        'win32-x64': {
          ...structuredClone(baseModel.artifact.platformArtifacts['win32-x64']),
          id: 'bonsai-2.5-27b-q2-0-gguf-win32-x64-cuda',
          fileName: 'Ternary-Bonsai-2.5-27B-Q2_0.gguf',
        },
      },
    },
  };
  const retiredBonsai2 = {
    ...structuredClone(baseModel),
    id: 'bonsai-2-27b-q2-0',
    label: 'Bonsai 2 27B',
    retired: true,
    replacedByModelId: 'bonsai-2.5-27b-q2-0',
    replacedByLabel: 'Bonsai 2.5 27B',
    artifact: {
      ...structuredClone(baseModel.artifact),
      fileName: 'Ternary-Bonsai-2-27B-Q2_0.gguf',
      platformArtifacts: {
        ...structuredClone(baseModel.artifact.platformArtifacts),
        'win32-x64': {
          ...structuredClone(baseModel.artifact.platformArtifacts['win32-x64']),
          id: 'bonsai-2-27b-q2-0-gguf-win32-x64-cuda',
          fileName: 'Ternary-Bonsai-2-27B-Q2_0.gguf',
        },
      },
    },
  };
  const catalog = {
    ...baseCatalog,
    summary: {
      ...baseCatalog.summary,
      models: [baseModel, bonsai25],
      retiredModels: [retiredBonsai2],
    },
  };

  // Install Bonsai 2.5 27B and pre-populate an existing ready Bonsai 2 27B install sharing the same runtime.
  await setupSummaryModel({
    userDataDir,
    platform: 'win32',
    arch: 'x64',
    modelId: 'bonsai-2.5-27b-q2-0',
    fsModule,
    catalog,
    downloader: async ({ url, destinationPath }) => fsModule.writeFileSync(destinationPath, url.endsWith('/runtime.zip') ? 'runtime archive\n' : 'checksum target\n'),
    extractor: async (_archive, extractDir) => fsModule.writeFileSync(path.join(extractDir, 'llama-cli.exe'), 'bin'),
  });
  const retiredArtifact = getSummaryArtifactForPlatform('bonsai-2-27b-q2-0', 'win32', 'x64', catalog);
  fsModule.writeFileSync(getSummaryArtifactPath(userDataDir, retiredArtifact), 'checksum target\n');
  saveAiAddonManifest({
    userDataDir,
    fsModule,
    catalog,
    manifest: {
      features: { summary: { status: 'ready', modelId: 'bonsai-2-27b-q2-0' } },
      summaryLibrary: {
        defaultModelId: 'bonsai-2-27b-q2-0',
        models: {
          'bonsai-2-27b-q2-0': { status: 'ready', modelId: 'bonsai-2-27b-q2-0' },
          'bonsai-2.5-27b-q2-0': { status: 'ready', modelId: 'bonsai-2.5-27b-q2-0' },
        },
      },
    },
  });

  const installedStatus = await checkAiAddonSetupStatus({
    userDataDir,
    platform: 'win32',
    arch: 'x64',
    fsModule,
    catalog,
    verifyChecksums: true,
  });
  assert.equal(installedStatus.summaryLibrary.defaultModelId, 'bonsai-2-27b-q2-0');
  const retiredEntry = installedStatus.summaryLibrary.models.find((m) => m.modelId === 'bonsai-2-27b-q2-0');
  assert.ok(retiredEntry);
  assert.equal(retiredEntry.retired, true);
  assert.equal(retiredEntry.replacedByModelId, 'bonsai-2.5-27b-q2-0');
  assert.equal(retiredEntry.setupComplete, true);

  // Check setup works for existing retired install.
  const validated = await validateSummaryModel({
    userDataDir,
    platform: 'win32',
    arch: 'x64',
    modelId: 'bonsai-2-27b-q2-0',
    fsModule,
    catalog,
    runtimeValidator: async () => ({ ok: true }),
  });
  assert.equal(validated.summaryLibrary.models.find((m) => m.modelId === 'bonsai-2-27b-q2-0').status, 'ready');

  // New downloads of retired model are blocked without touching disk or manifest.
  await assert.rejects(
    () => setupSummaryModel({
      userDataDir,
      platform: 'win32',
      arch: 'x64',
      modelId: 'bonsai-2-27b-q2-0',
      fsModule,
      catalog,
    }),
    /replaced by Bonsai 2\.5 27B/i,
  );

  // Uninstalled retired ID cannot be validated onto disk/manifest.
  await assert.rejects(
    () => validateSummaryModel({
      userDataDir,
      platform: 'win32',
      arch: 'x64',
      modelId: 'bonsai-2-27b-q2-0',
      fsModule: createMemoryFs(),
      catalog,
    }),
    /Unknown summary model/i,
  );

  // Removing retired model with replacement preserves shared runtime and omits retired card afterward.
  const sharedRuntimeDir = getSharedSummaryRuntimeDir(userDataDir, retiredArtifact, catalog);
  const afterRemove = await removeSummaryModel({
    userDataDir,
    platform: 'win32',
    arch: 'x64',
    modelId: 'bonsai-2-27b-q2-0',
    replacementModelId: 'bonsai-2.5-27b-q2-0',
    fsModule,
    catalog,
  });
  assert.equal(afterRemove.summaryLibrary.defaultModelId, 'bonsai-2.5-27b-q2-0');
  assert.equal(afterRemove.summaryLibrary.models.some((m) => m.modelId === 'bonsai-2-27b-q2-0'), false);
  assert.equal(fsModule.existsSync(getSummaryModelCacheDir(userDataDir, 'bonsai-2-27b-q2-0')), false);
  assert.equal(fsModule.existsSync(path.join(sharedRuntimeDir, 'extract', 'llama-cli.exe')), true);
});

function createRetiredSummaryFixtureModel(baseModel, id, label, extra = {}) {
  return {
    ...structuredClone(baseModel),
    id,
    label,
    ...extra,
    artifact: {
      ...structuredClone(baseModel.artifact),
      fileName: `${id}.gguf`,
      platformArtifacts: {
        'win32-x64': {
          ...structuredClone(baseModel.artifact.platformArtifacts['win32-x64']),
          id: `${id}-gguf-win32-x64-cuda`,
          fileName: `${id}.gguf`,
        },
      },
    },
  };
}

function createSummaryFixtureRuntime(baseRuntime, id) {
  return { ...structuredClone(baseRuntime), id, label: id };
}

const fixtureSetupDownloader = (fsModule, urls) => async ({ url, destinationPath }) => {
  urls.push(url);
  fsModule.writeFileSync(destinationPath, url.endsWith('/runtime.zip') ? 'runtime archive\n' : 'checksum target\n');
};
const fixtureSetupExtractor = (fsModule) => async (_archive, extractDir) => fsModule.writeFileSync(path.join(extractDir, 'llama-cli.exe'), 'bin');

test('runtime-only Repair brings a retired model on a stale private runtime back without downloading weights or deleting anything else', async () => {
  const { saveAiAddonManifest, getLegacySummaryRuntimeDir, getSummaryModelCacheDir } = require('../../src/ai-addon/manifest-store');
  const userDataDir = '/tmp/AvaNevisRetiredRepair';
  const baseCatalog = createCatalogWithPinnedSummaryArtifact({ sha256: CHECKSUM_TARGET_SHA256 });
  const baseModel = baseCatalog.summary.models[0];
  const runtime = baseCatalog.summary.runtimeArtifacts['win32-x64'];
  const binPayload = Buffer.from('bin');
  runtime.artifacts[0].requiredFiles = [{
    path: 'llama-cli.exe',
    sha256: require('node:crypto').createHash('sha256').update(binPayload).digest('hex'),
    sizeBytes: binPayload.length,
  }];
  const replacement = createRetiredSummaryFixtureModel(baseModel, 'bonsai-2-9b-q2-0', 'Bonsai 2 9B');
  const retired = createRetiredSummaryFixtureModel(baseModel, 'qwen3.5-4b-q4-k-m', 'Qwen3.5 4B', {
    retired: true,
    replacedByModelId: 'bonsai-2-9b-q2-0',
    replacedByLabel: 'Bonsai 2 9B',
  });
  const catalog = {
    ...baseCatalog,
    summary: { ...baseCatalog.summary, defaultModelId: replacement.id, models: [replacement], retiredModels: [retired] },
  };
  const seed = ({ retiredWeights = 'checksum target\n' } = {}) => {
    const fsModule = createMemoryFs();
    const retiredArtifact = getSummaryArtifactForPlatform(retired.id, 'win32', 'x64', catalog);
    const replacementArtifact = getSummaryArtifactForPlatform(replacement.id, 'win32', 'x64', catalog);
    for (const [artifact, content] of [[retiredArtifact, retiredWeights], [replacementArtifact, 'checksum target\n']]) {
      fsModule.mkdirSync(path.dirname(getSummaryArtifactPath(userDataDir, artifact)), { recursive: true });
      fsModule.writeFileSync(getSummaryArtifactPath(userDataDir, artifact), content);
    }
    // An install from before shared runtimes: the private runtime folder holds an old build.
    const privateRuntimeDir = getLegacySummaryRuntimeDir(userDataDir, retiredArtifact);
    fsModule.mkdirSync(path.join(privateRuntimeDir, 'extract'), { recursive: true });
    fsModule.writeFileSync(path.join(privateRuntimeDir, 'extract', 'llama-cli.exe'), 'old b9173 build');
    saveAiAddonManifest({
      userDataDir,
      fsModule,
      catalog,
      manifest: {
        features: { summary: { status: 'ready', modelId: retired.id } },
        summaryLibrary: {
          defaultModelId: retired.id,
          models: {
            [retired.id]: { status: 'ready', modelId: retired.id },
            [replacement.id]: { status: 'ready', modelId: replacement.id },
          },
        },
      },
    });
    return { fsModule, retiredArtifact, replacementArtifact, privateRuntimeDir };
  };
  const options = { userDataDir, platform: 'win32', arch: 'x64', catalog };

  const { fsModule, retiredArtifact, replacementArtifact } = seed();
  const before = await checkAiAddonSetupStatus({ ...options, fsModule, verifyChecksums: true });
  const beforeRow = before.summaryLibrary.models.find((m) => m.modelId === retired.id);
  assert.equal(beforeRow.retired, true);
  assert.equal(beforeRow.modelWeightsValid, true);
  assert.equal(beforeRow.status, 'error');
  assert.equal(beforeRow.setupComplete, false);

  // A plain setup of a retired model stays refused.
  const urls = [];
  await assert.rejects(
    () => setupSummaryModel({ ...options, fsModule, modelId: retired.id, downloader: fixtureSetupDownloader(fsModule, urls), extractor: fixtureSetupExtractor(fsModule) }),
    /replaced by Bonsai 2 9B/,
  );
  assert.deepEqual(urls, []);

  const repaired = await setupSummaryModel({
    ...options,
    fsModule,
    modelId: retired.id,
    runtimeOnlyRepair: true,
    downloader: fixtureSetupDownloader(fsModule, urls),
    extractor: fixtureSetupExtractor(fsModule),
  });
  assert.deepEqual(urls, ['https://github.com/example/runtime.zip'], 'only the runtime is downloaded');
  const row = repaired.summaryLibrary.models.find((m) => m.modelId === retired.id);
  assert.equal(row.status, 'ready');
  assert.equal(row.setupComplete, true);
  assert.equal(row.retired, true);
  assert.equal(repaired.summaryLibrary.defaultModelId, retired.id, 'an existing default is kept');
  assert.equal(fsModule.readFileSync(getSummaryArtifactPath(userDataDir, retiredArtifact), 'utf8'), 'checksum target\n');
  assert.equal(fsModule.readFileSync(getSummaryArtifactPath(userDataDir, replacementArtifact), 'utf8'), 'checksum target\n');
  assert.equal(fsModule.existsSync(getSummaryModelCacheDir(userDataDir, replacement.id)), true);

  // Damaged weights: Repair refuses before any download and deletes nothing.
  const damaged = seed({ retiredWeights: 'damaged\n' });
  const damagedUrls = [];
  await assert.rejects(
    () => setupSummaryModel({
      ...options,
      fsModule: damaged.fsModule,
      modelId: retired.id,
      runtimeOnlyRepair: true,
      downloader: fixtureSetupDownloader(damaged.fsModule, damagedUrls),
      extractor: fixtureSetupExtractor(damaged.fsModule),
    }),
    (error) => /cannot be downloaded again/.test(error.message) && /download Bonsai 2 9B/.test(error.message) && error.code !== 'SUMMARY_MODEL_DOWNLOAD_CONSENT_REQUIRED',
  );
  assert.deepEqual(damagedUrls, []);
  assert.equal(damaged.fsModule.readFileSync(getSummaryArtifactPath(userDataDir, damaged.retiredArtifact), 'utf8'), 'damaged\n');
  assert.equal(damaged.fsModule.existsSync(path.join(damaged.privateRuntimeDir, 'extract', 'llama-cli.exe')), true);

  // A retired model that is not installed cannot use runtime-only Repair to come back.
  const empty = createMemoryFs();
  await assert.rejects(
    () => setupSummaryModel({ ...options, fsModule: empty, modelId: retired.id, runtimeOnlyRepair: true, downloader: fixtureSetupDownloader(empty, urls) }),
    /replaced by Bonsai 2 9B/,
  );
});

test('a retired model is listed only with files on disk, a ready record or a pending removal', async () => {
  const { AI_MODEL_CATALOG } = require('../../src/ai-addon-state');
  const { saveAiAddonManifest, getSummaryModelCacheDir } = require('../../src/ai-addon/manifest-store');
  const userDataDir = '/tmp/AvaNevisRetiredListing';
  const modelId = 'ministral-3-14b';
  const listed = async (entry, { withFiles = false } = {}) => {
    const fsModule = createMemoryFs();
    if (withFiles) fsModule.writeFileSync(path.join(getSummaryModelCacheDir(userDataDir, modelId), 'partial.gguf'), 'leftover');
    saveAiAddonManifest({ userDataDir, fsModule, catalog: AI_MODEL_CATALOG, manifest: {
      features: { summary: { status: 'notConfigured', modelId: 'qwen3.5-9b-q4-k-m' } },
      summaryLibrary: { defaultModelId: null, models: entry ? { [modelId]: { modelId, ...entry } } : {} },
    } });
    const status = await checkAiAddonSetupStatus({ userDataDir, platform: 'win32', arch: 'x64', fsModule, catalog: AI_MODEL_CATALOG });
    return status.summaryLibrary.models.find((row) => row.modelId === modelId) || null;
  };
  assert.equal(await listed({ status: 'error', error: 'Download failed.' }), null, 'a leftover error record with no files');
  assert.equal(await listed(null), null);
  const withFiles = await listed({ status: 'error', error: 'Download failed.' }, { withFiles: true });
  assert.equal(withFiles?.retired, true);
  assert.equal(withFiles.installed, true, 'files on disk put it under Installed, where it can be removed');
  assert.ok(await listed(null, { withFiles: true }));
  assert.ok(await listed({ status: 'ready' }));
  assert.ok(await listed({ status: 'error', removalPending: true }));
});

test('Check setup never runs an active model on a per-model legacy runtime while Repair is reachable', async () => {
  const { getLegacySummaryRuntimeDir, saveAiAddonManifest, loadManifest } = require('../../src/ai-addon/manifest-store');
  const userDataDir = '/tmp/AvaNevisPerModelValidate';
  const catalog = addCuda13PrimaryRuntime(createCatalogWithPinnedSummaryArtifact({ sha256: CHECKSUM_TARGET_SHA256 }));
  catalog.summary.currentRuntimeArtifacts['win32-x64'].artifacts[0].requiredFiles = [
    { path: 'llama-cli.exe', sha256: sha256Text('cuda13-bin'), sizeBytes: Buffer.byteLength('cuda13-bin') },
  ];
  catalog.summary.retiredModels = [createRetiredSummaryFixtureModel(catalog.summary.models[0], 'retired-model', 'Retired Model', {
    retired: true, replacedByModelId: 'summary-model', replacedByLabel: 'Summary Model',
  })];
  const cases = [
    { modelId: 'summary-model', deviceMemory: undefined, validates: false, label: 'active, Repair reachable' },
    { modelId: 'retired-model', deviceMemory: undefined, validates: true, label: 'retired' },
    { modelId: 'summary-model', deviceMemory: { gpuCompatibility: 'incompatible' }, validates: true, label: 'active, Repair unavailable on this device' },
  ];
  for (const { modelId, deviceMemory, validates, label } of cases) {
    const fsModule = createMemoryFs();
    const artifact = getSummaryArtifactForPlatform(modelId, 'win32', 'x64', catalog);
    fsModule.writeFileSync(getSummaryArtifactPath(userDataDir, artifact), 'checksum target\n');
    fsModule.writeFileSync(path.join(getLegacySummaryRuntimeDir(userDataDir, artifact), 'extract', 'llama-cli.exe'), 'b9173-bin');
    saveAiAddonManifest({ userDataDir, fsModule, catalog, manifest: {
      features: { summary: { status: 'notConfigured', modelId } },
      summaryLibrary: { defaultModelId: null, models: { [modelId]: { status: 'error', modelId } } },
    } });
    let validatorRuns = 0;
    await validateSummaryModel({
      userDataDir, platform: 'win32', arch: 'x64', modelId, fsModule, catalog, deviceMemory,
      runtimeValidator: async () => { validatorRuns += 1; },
    });
    const manifest = loadManifest({ userDataDir, fsModule, catalog });
    assert.equal(validatorRuns, validates ? 1 : 0, label);
    assert.equal(manifest.summaryLibrary.models[modelId].status, validates ? 'ready' : 'error', label);
    if (!validates) {
      assert.match(manifest.summaryLibrary.models[modelId].error, /needs Repair/, label);
      assert.equal(manifest.summaryLibrary.defaultModelId, null, `${label}: never becomes the default`);
    }
  }
});

test('a hidden retired record is not the default and does not report its error', async () => {
  const { AI_MODEL_CATALOG } = require('../../src/ai-addon-state');
  const { saveAiAddonManifest, getSummaryModelCacheDir, loadManifest, updateManifestFeature } = require('../../src/ai-addon/manifest-store');
  const userDataDir = '/tmp/AvaNevisHiddenRetired';
  const retiredId = 'ministral-3-14b';
  const activeId = 'qwen3.5-9b-q4-k-m';
  for (const withFiles of [false, true]) {
    const label = withFiles ? 'with files' : 'without files';
    const fsModule = createMemoryFs();
    const leftover = path.join(getSummaryModelCacheDir(userDataDir, retiredId), 'partial.gguf');
    if (withFiles) fsModule.writeFileSync(leftover, 'leftover');
    saveAiAddonManifest({ userDataDir, fsModule, catalog: AI_MODEL_CATALOG, manifest: {
      features: { summary: { status: 'error', modelId: retiredId, error: 'Download failed.' } },
      summaryLibrary: { defaultModelId: retiredId, models: { [retiredId]: { status: 'error', modelId: retiredId, error: 'Download failed.' } } },
    } });
    const status = await checkAiAddonSetupStatus({ userDataDir, platform: 'win32', arch: 'x64', fsModule, catalog: AI_MODEL_CATALOG });
    if (withFiles) {
      assert.equal(status.summaryLibrary.defaultModelId, retiredId, label);
      assert.ok(status.summaryLibrary.models.some((row) => row.modelId === retiredId), label);
      continue;
    }
    assert.equal(status.summaryLibrary.defaultModelId, null, label);
    assert.notEqual(status.features.summary.modelId, retiredId, label);
    assert.notEqual(status.features.summary.status, 'error', label);
    assert.equal(status.features.summary.error ?? null, null, label);
    // Another model that becomes ready takes the default.
    updateManifestFeature({ userDataDir, feature: 'summary', fsModule, catalog: AI_MODEL_CATALOG, updates: { status: 'ready', modelId: activeId } });
    assert.equal(loadManifest({ userDataDir, fsModule, catalog: AI_MODEL_CATALOG }).summaryLibrary.defaultModelId, activeId, label);
  }
});

test('a cancelled or failed runtime-only Repair keeps a retired or active default model and its weights', async () => {
  const { saveAiAddonManifest, loadManifest, getLegacySummaryRuntimeDir } = require('../../src/ai-addon/manifest-store');
  const userDataDir = '/tmp/AvaNevisRetiredRepairCancel';
  const baseCatalog = createCatalogWithPinnedSummaryArtifact({ sha256: CHECKSUM_TARGET_SHA256 });
  const baseModel = baseCatalog.summary.models[0];
  baseCatalog.summary.runtimeArtifacts['win32-x64'].artifacts[0].requiredFiles = [
    { path: 'llama-cli.exe', sha256: sha256Text('bin'), sizeBytes: 3 },
  ];
  const replacement = createRetiredSummaryFixtureModel(baseModel, 'bonsai-2-9b-q2-0', 'Bonsai 2 9B');
  const retired = createRetiredSummaryFixtureModel(baseModel, 'ministral-3-14b', 'Ministral 3 14B', {
    retired: true, replacedByModelId: replacement.id, replacedByLabel: replacement.label,
  });
  const catalog = {
    ...baseCatalog,
    summary: { ...baseCatalog.summary, defaultModelId: replacement.id, models: [replacement], retiredModels: [retired] },
  };
  for (const modelId of [retired.id, replacement.id]) {
    for (const mode of ['cancel', 'fail', 'cancel-validate', 'fail-validate']) {
      const label = `${modelId} ${mode}`;
      const fsModule = createMemoryFs();
      const artifact = getSummaryArtifactForPlatform(modelId, 'win32', 'x64', catalog);
      const weights = getSummaryArtifactPath(userDataDir, artifact);
      fsModule.writeFileSync(weights, 'checksum target\n');
      // The installed runtime fails its pins, so Repair downloads the pinned build.
      fsModule.writeFileSync(path.join(getLegacySummaryRuntimeDir(userDataDir, artifact), 'extract', 'llama-cli.exe'), 'damaged');
      saveAiAddonManifest({ userDataDir, fsModule, catalog, manifest: {
        features: { summary: { status: 'ready', modelId } },
        summaryLibrary: { defaultModelId: modelId, models: { [modelId]: { status: 'ready', modelId } } },
      } });
      const status = await setupSummaryModel({
        userDataDir, platform: 'win32', arch: 'x64', fsModule, catalog, modelId, runtimeOnlyRepair: true,
        downloader: async ({ url, destinationPath }) => {
          if (mode.endsWith('-validate')) return fixtureSetupDownloader(fsModule, [])({ url, destinationPath });
          const error = new Error(mode === 'cancel' ? 'canceled' : 'network down');
          if (mode === 'cancel') error.code = AI_ADDON_CANCEL_CODE;
          throw error;
        },
        extractor: fixtureSetupExtractor(fsModule),
        runtimeValidator: async () => {
          const error = new Error(mode === 'cancel-validate' ? 'canceled' : 'smoke failed');
          if (mode === 'cancel-validate') error.code = AI_ADDON_CANCEL_CODE;
          throw error;
        },
      }).catch((error) => {
        if (mode !== 'fail-validate') throw error;
        return checkAiAddonSetupStatus({ userDataDir, platform: 'win32', arch: 'x64', fsModule, catalog });
      });
      const manifest = loadManifest({ userDataDir, fsModule, catalog });
      assert.equal(manifest.summaryLibrary.defaultModelId, modelId, label);
      assert.ok(manifest.summaryLibrary.models[modelId], label);
      assert.equal(manifest.features.summary.modelId, modelId, label);
      assert.equal(status.summaryLibrary.defaultModelId, modelId, label);
      assert.ok(status.summaryLibrary.models.some((row) => row.modelId === modelId), label);
      if (mode.startsWith('cancel') && modelId === retired.id) {
        assert.equal(manifest.summaryLibrary.models[modelId].status, 'ready', `${label}: keeps its previous status`);
      }
      assert.equal(fsModule.readFileSync(weights, 'utf8'), 'checksum target\n', label);
    }
  }
});

test('a cancelled or failed Repair of a retired model keeps its error text, and with a legacy runtime present keeps it running', async () => {
  const { saveAiAddonManifest, loadManifest, getLegacySummaryRuntimeDir } = require('../../src/ai-addon/manifest-store');
  const userDataDir = '/tmp/AvaNevisRetiredRepairText';
  for (const legacy of ['absent', 'present']) {
    const baseCatalog = createCatalogWithPinnedSummaryArtifact({ sha256: CHECKSUM_TARGET_SHA256 });
    const catalog = legacy === 'present' ? addCuda13PrimaryRuntime(baseCatalog) : baseCatalog;
    const pinned = legacy === 'present' ? catalog.summary.currentRuntimeArtifacts['win32-x64'] : catalog.summary.runtimeArtifacts['win32-x64'];
    pinned.artifacts[0].requiredFiles = [{ path: 'llama-cli.exe', sha256: sha256Text('bin'), sizeBytes: 3 }];
    const replacement = createRetiredSummaryFixtureModel(catalog.summary.models[0], 'bonsai-2-9b-q2-0', 'Bonsai 2 9B');
    const retired = createRetiredSummaryFixtureModel(catalog.summary.models[0], 'ministral-3-14b', 'Ministral 3 14B', {
      retired: true, replacedByModelId: replacement.id, replacedByLabel: replacement.label,
    });
    catalog.summary = { ...catalog.summary, defaultModelId: replacement.id, models: [replacement], retiredModels: [retired] };
    for (const mode of ['cancel', 'fail', 'cancel-validate']) {
      const label = `legacy ${legacy} ${mode}`;
      const fsModule = createMemoryFs();
      const artifact = getSummaryArtifactForPlatform(retired.id, 'win32', 'x64', catalog);
      fsModule.writeFileSync(getSummaryArtifactPath(userDataDir, artifact), 'checksum target\n');
      if (legacy === 'present') {
        fsModule.writeFileSync(path.join(userDataDir, 'ai-addons', 'runtimes', 'llama-cpp', 'summary-runtime-win32-x64-cuda-12.4', 'extract', 'llama-cli.exe'), 'cuda12-bin');
      } else {
        fsModule.writeFileSync(path.join(getLegacySummaryRuntimeDir(userDataDir, artifact), 'extract', 'llama-cli.exe'), 'damaged');
      }
      saveAiAddonManifest({ userDataDir, fsModule, catalog, manifest: {
        features: { summary: { status: 'error', modelId: retired.id, error: 'Earlier failure.' } },
        summaryLibrary: { defaultModelId: retired.id, models: { [retired.id]: { status: 'error', modelId: retired.id, error: 'Earlier failure.' } } },
      } });
      const before = await checkSummaryRuntimeCache({ userDataDir, platform: 'win32', arch: 'x64', modelId: retired.id, fsModule, catalog });
      assert.equal(before.runtimeOutdated === true, legacy === 'present', `${label}: fixture`);
      await setupSummaryModel({
        userDataDir, platform: 'win32', arch: 'x64', fsModule, catalog, modelId: retired.id, runtimeOnlyRepair: true,
        downloader: async ({ url, destinationPath }) => {
          if (mode === 'cancel-validate') return fixtureSetupDownloader(fsModule, [])({ url, destinationPath });
          const error = new Error(mode === 'cancel' ? 'canceled' : 'network down');
          if (mode === 'cancel') error.code = AI_ADDON_CANCEL_CODE;
          throw error;
        },
        extractor: fixtureSetupExtractor(fsModule),
        runtimeValidator: async () => { throw Object.assign(new Error('canceled'), { code: AI_ADDON_CANCEL_CODE }); },
      });
      const manifest = loadManifest({ userDataDir, fsModule, catalog });
      const entry = manifest.summaryLibrary.models[retired.id];
      assert.equal(manifest.summaryLibrary.defaultModelId, retired.id, label);
      if (mode === 'cancel-validate' && legacy === 'present') {
        // Cancelled after the new runtime was set up: the legacy runtime is kept and still runs it.
        assert.equal(entry.status, 'ready', label);
      } else if (mode.startsWith('cancel')) {
        assert.equal(entry.status, 'error', `${label}: keeps its status`);
        assert.equal(entry.error, 'Earlier failure.', `${label}: keeps its error text`);
      } else if (legacy === 'present') {
        // The legacy runtime still works, so the model stays ready and the failure is shown.
        assert.equal(entry.status, 'ready', label);
        assert.match(entry.error, /Repair failed: network down/, label);
      } else {
        assert.equal(entry.status, 'error', label);
        assert.match(entry.error, /network down/, label);
      }
    }
  }
});

test('Repair of one model keeps a legacy runtime that another installed model, retired or not, still runs on', async () => {
  const { saveAiAddonManifest, getSharedSummaryRuntimeDir } = require('../../src/ai-addon/manifest-store');
  const baseCatalog = createCatalogWithPinnedSummaryArtifact({ sha256: CHECKSUM_TARGET_SHA256 });
  const baseModel = baseCatalog.summary.models[0];
  const baseRuntime = baseCatalog.summary.runtimeArtifacts['win32-x64'];
  // Without a single current runtime each model has its own pinned runtime:
  // 'repaired-model' is pinned to rt-current and 'other-model' to rt-other-pinned.
  // Both can fall back to the shared rt-legacy build.
  const runtimes = {
    runtimeArtifacts: { 'win32-x64': createSummaryFixtureRuntime(baseRuntime, 'rt-oldest') },
    gemmaRuntimeArtifacts: { 'win32-x64': createSummaryFixtureRuntime(baseRuntime, 'rt-other-pinned') },
    b13023RuntimeArtifacts: { 'win32-x64': createSummaryFixtureRuntime(baseRuntime, 'rt-current') },
    b12631RuntimeArtifacts: { 'win32-x64': createSummaryFixtureRuntime(baseRuntime, 'rt-legacy') },
  };
  const repairedModel = createRetiredSummaryFixtureModel(baseModel, 'repaired-model', 'Repaired', { runtimeCatalog: 'b13023' });
  const userDataDir = '/tmp/AvaNevisRetiredCleanup';
  const options = { userDataDir, platform: 'win32', arch: 'x64' };

  for (const variant of ['retired', 'active', 'not installed']) {
    const otherModel = createRetiredSummaryFixtureModel(baseModel, 'other-model', 'Other', {
      runtimeCatalog: 'gemma',
      ...(variant === 'retired' ? { retired: true, replacedByModelId: 'repaired-model', replacedByLabel: 'Repaired' } : {}),
    });
    const catalog = {
      ...baseCatalog,
      summary: {
        ...baseCatalog.summary,
        ...runtimes,
        defaultModelId: repairedModel.id,
        models: variant === 'active' ? [repairedModel, otherModel] : [repairedModel],
        retiredModels: variant === 'active' ? [] : [otherModel],
      },
    };
    const fsModule = createMemoryFs();
    const repairedArtifact = getSummaryArtifactForPlatform(repairedModel.id, 'win32', 'x64', catalog);
    const otherArtifact = getSummaryArtifactForPlatform(otherModel.id, 'win32', 'x64', catalog);
    const legacyDir = getSharedSummaryRuntimeDir(userDataDir, { ...repairedArtifact, runtimeArtifactId: 'rt-legacy' }, catalog);
    fsModule.mkdirSync(path.join(legacyDir, 'extract'), { recursive: true });
    fsModule.writeFileSync(path.join(legacyDir, 'extract', 'llama-cli.exe'), 'bin');
    const libraryModels = { [repairedModel.id]: { status: 'ready', modelId: repairedModel.id } };
    for (const [artifact, install] of [[repairedArtifact, true], [otherArtifact, variant !== 'not installed']]) {
      if (!install) continue;
      fsModule.mkdirSync(path.dirname(getSummaryArtifactPath(userDataDir, artifact)), { recursive: true });
      fsModule.writeFileSync(getSummaryArtifactPath(userDataDir, artifact), 'checksum target\n');
    }
    if (variant !== 'not installed') libraryModels[otherModel.id] = { status: 'ready', modelId: otherModel.id };
    saveAiAddonManifest({
      userDataDir,
      fsModule,
      catalog,
      manifest: {
        features: { summary: { status: 'ready', modelId: repairedModel.id } },
        summaryLibrary: { defaultModelId: repairedModel.id, models: libraryModels },
      },
    });
    const otherBefore = await checkSummaryRuntimeCache({ ...options, modelId: otherModel.id, fsModule, catalog });
    assert.equal(otherBefore.runtimeArtifact.id, 'rt-legacy', variant);
    const repairedBefore = await checkSummaryRuntimeCache({ ...options, modelId: repairedModel.id, fsModule, catalog });
    assert.equal(repairedBefore.runtimeOutdated, true, variant);

    const urls = [];
    const after = await setupSummaryModel({
      ...options,
      fsModule,
      catalog,
      modelId: repairedModel.id,
      runtimeOnlyRepair: true,
      downloader: fixtureSetupDownloader(fsModule, urls),
      extractor: fixtureSetupExtractor(fsModule),
    });
    assert.equal(after.summaryLibrary.models.find((m) => m.modelId === repairedModel.id).status, 'ready', variant);
    const repairedAfter = await checkSummaryRuntimeCache({ ...options, modelId: repairedModel.id, fsModule, catalog });
    assert.equal(repairedAfter.runtimeArtifact.id, 'rt-current', variant);
    if (variant === 'not installed') {
      assert.equal(fsModule.existsSync(legacyDir), false, 'a legacy runtime nobody needs is removed');
      continue;
    }
    assert.equal(fsModule.existsSync(path.join(legacyDir, 'extract', 'llama-cli.exe')), true, `${variant}: legacy runtime kept`);
    const otherAfter = await checkSummaryRuntimeCache({ ...options, modelId: otherModel.id, fsModule, catalog });
    assert.equal(otherAfter.valid, true, variant);
    assert.equal(otherAfter.runtimeArtifact.id, 'rt-legacy', `${variant}: stays on the runtime it had`);
  }
});

test('qwen4-35b-a3b setup keeps a verified shard when the other shard fails its pin and downloads only the bad shard again', async (t) => {
  const realFs = require('fs');
  const { AI_MODEL_CATALOG } = require('../../src/ai-addon-state');
  const { getSummaryModelCacheDir, getSharedSummaryRuntimeDir } = require('../../src/ai-addon/manifest-store');
  const tmpRoot = realFs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-qwen4-shards-'));
  t.after(() => realFs.rmSync(tmpRoot, { recursive: true, force: true }));
  const userDataDir = path.join(tmpRoot, 'profile');
  const modelId = 'qwen4-35b-a3b';

  // The real two-shard catalog entry, with each shard pinned to small real bytes.
  const shardBytes = [Buffer.from('qwen4-shard-one-real-bytes\n'), Buffer.from('qwen4-shard-two-real-bytes-longer\n')];
  const catalog = structuredClone(AI_MODEL_CATALOG);
  const model = catalog.summary.models.find((item) => item.id === modelId);
  const repin = (files) => files.forEach((file, index) => {
    file.sha256 = crypto.createHash('sha256').update(shardBytes[index]).digest('hex');
    file.sizeBytes = shardBytes[index].length;
  });
  const totalBytes = shardBytes[0].length + shardBytes[1].length;
  for (const holder of [model.artifact, ...Object.values(model.artifact.platformArtifacts)]) {
    if (holder.files) repin(holder.files);
    if (holder.source?.files) repin(holder.source.files);
    if (holder.files || holder.source?.files) {
      holder.sha256 = (holder.files || holder.source.files)[0].sha256;
    }
    if (holder.estimatedSizeBytes) holder.estimatedSizeBytes = totalBytes;
    if (holder.source) {
      holder.source.lfsSha256 = (holder.files || holder.source.files || model.artifact.files)[0].sha256;
      holder.source.sizeBytes = totalBytes;
    }
  }
  model.memoryGuidance = { ...model.memoryGuidance, minRuntimeBytes: totalBytes, residentWeightBytes: totalBytes };
  const artifact = getSummaryArtifactForPlatform(modelId, 'win32', 'x64', catalog);
  assert.equal(artifact.files.length, 2);
  assert.equal(artifact.files[0].fileName, 'Qwen4-35B-A3B-UD-IQ2_XXS-00001-of-00002.gguf');

  // The current shared runtime is already installed and pinned, so setup downloads only weights.
  const [llamaArchive, cudartArchive] = catalog.summary.currentRuntimeArtifacts['win32-x64'].artifacts;
  llamaArchive.requiredFiles = [{ path: 'llama-cli.exe', sha256: sha256Text('bin'), sizeBytes: 3 }];
  cudartArchive.requiredFiles = [];
  const runtimeExtractDir = path.join(getSharedSummaryRuntimeDir(userDataDir, artifact, catalog), 'extract');
  realFs.mkdirSync(runtimeExtractDir, { recursive: true });
  realFs.writeFileSync(path.join(runtimeExtractDir, 'llama-cli.exe'), 'bin');

  const downloadedUrls = [];
  let corruptShardTwo = true;
  const runSetup = () => setupSummaryModel({
    userDataDir,
    platform: 'win32',
    arch: 'x64',
    modelId,
    fsModule: realFs,
    catalog,
    deviceMemory: { totalBytes: 32 * 1024 ** 3, availableBytes: 30 * 1024 ** 3 },
    downloader: async ({ url, destinationPath }) => {
      downloadedUrls.push(url);
      if (url.includes('00001-of-00002')) {
        realFs.writeFileSync(destinationPath, shardBytes[0]);
        return;
      }
      realFs.writeFileSync(destinationPath, corruptShardTwo ? Buffer.from('qwen4-shard-two-wrong-bytes\n') : shardBytes[1]);
    },
    runtimeValidator: async () => ({ ok: true }),
  });

  const modelDir = getSummaryModelCacheDir(userDataDir, modelId);
  const [shard1Path, shard2Path] = artifact.files.map((file) => path.join(modelDir, file.fileName));
  const failed = await runSetup();
  assert.deepEqual(downloadedUrls, artifact.files.map((file) => file.downloadUrl));
  const failedRow = failed.summaryLibrary.models.find((item) => item.modelId === modelId);
  assert.equal(failedRow.status, 'error');
  assert.equal(failedRow.setupComplete, false);
  assert.equal(failedRow.modelWeightsValid, false);
  assert.equal(realFs.readFileSync(shard1Path).equals(shardBytes[0]), true, 'verified shard 1 is kept');
  assert.equal(realFs.existsSync(shard2Path), false);
  assert.equal(realFs.existsSync(`${shard2Path}.download`), false);
  const partialCache = await checkSummaryModelCache({
    userDataDir, platform: 'win32', arch: 'x64', modelId, fsModule: realFs, catalog, verifyChecksum: true,
  });
  assert.equal(partialCache.installed, false);
  assert.equal(partialCache.valid, false);

  // Retry: shard 1 is hashed again against its full pin and reused; only shard 2 is fetched.
  downloadedUrls.length = 0;
  corruptShardTwo = false;
  const recovered = await runSetup();
  assert.deepEqual(downloadedUrls, [artifact.files[1].downloadUrl]);
  const recoveredRow = recovered.summaryLibrary.models.find((item) => item.modelId === modelId);
  assert.equal(recoveredRow.status, 'ready');
  assert.equal(recoveredRow.setupComplete, true);
  const fullCache = await checkSummaryModelCache({
    userDataDir, platform: 'win32', arch: 'x64', modelId, fsModule: realFs, catalog, verifyChecksum: true,
  });
  assert.equal(fullCache.valid, true);
  assert.equal(fullCache.checksumStatus, 'match');

  // A shard 1 that no longer matches its pin is never kept: it is downloaded again.
  realFs.writeFileSync(shard1Path, Buffer.from('qwen4-shard-one-tampered\n'));
  downloadedUrls.length = 0;
  const repaired = await runSetup();
  assert.deepEqual(downloadedUrls, [artifact.files[0].downloadUrl]);
  assert.equal(repaired.summaryLibrary.models.find((item) => item.modelId === modelId).status, 'ready');
});

test('a cancelled multi-shard setup removes only what it downloaded and keeps shards from an earlier run that it verified again', async (t) => {
  const realFs = require('fs');
  const { AI_MODEL_CATALOG } = require('../../src/ai-addon-state');
  const { getSummaryModelCacheDir, getSharedSummaryRuntimeDir } = require('../../src/ai-addon/manifest-store');
  const modelId = 'qwen4-35b-a3b';
  const shardBytes = [Buffer.from('qwen4-shard-one-real-bytes\n'), Buffer.from('qwen4-shard-two-real-bytes-longer\n')];
  const catalog = structuredClone(AI_MODEL_CATALOG);
  const model = catalog.summary.models.find((item) => item.id === modelId);
  const repin = (files) => files.forEach((file, index) => {
    file.sha256 = crypto.createHash('sha256').update(shardBytes[index]).digest('hex');
    file.sizeBytes = shardBytes[index].length;
  });
  const totalBytes = shardBytes[0].length + shardBytes[1].length;
  for (const holder of [model.artifact, ...Object.values(model.artifact.platformArtifacts)]) {
    if (holder.files) repin(holder.files);
    if (holder.source?.files) repin(holder.source.files);
    if (holder.files || holder.source?.files) holder.sha256 = (holder.files || holder.source.files)[0].sha256;
    if (holder.estimatedSizeBytes) holder.estimatedSizeBytes = totalBytes;
    if (holder.source) {
      holder.source.lfsSha256 = (holder.files || holder.source.files || model.artifact.files)[0].sha256;
      holder.source.sizeBytes = totalBytes;
    }
  }
  model.memoryGuidance = { ...model.memoryGuidance, minRuntimeBytes: totalBytes, residentWeightBytes: totalBytes };
  const artifact = getSummaryArtifactForPlatform(modelId, 'win32', 'x64', catalog);
  const [llamaArchive, cudartArchive] = catalog.summary.currentRuntimeArtifacts['win32-x64'].artifacts;
  llamaArchive.requiredFiles = [{ path: 'llama-cli.exe', sha256: sha256Text('bin'), sizeBytes: 3 }];
  cudartArchive.requiredFiles = [];

  for (const cancelAt of ['shard-download', 'validation']) {
    const tmpRoot = realFs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-qwen4-cancel-'));
    t.after(() => realFs.rmSync(tmpRoot, { recursive: true, force: true }));
    const userDataDir = path.join(tmpRoot, 'profile');
    const runtimeExtractDir = path.join(getSharedSummaryRuntimeDir(userDataDir, artifact, catalog), 'extract');
    realFs.mkdirSync(runtimeExtractDir, { recursive: true });
    realFs.writeFileSync(path.join(runtimeExtractDir, 'llama-cli.exe'), 'bin');
    const modelDir = getSummaryModelCacheDir(userDataDir, modelId);
    const [shard1Path, shard2Path] = artifact.files.map((file) => path.join(modelDir, file.fileName));
    let run = 1;
    const downloadedUrls = [];
    const runSetup = () => setupSummaryModel({
      userDataDir, platform: 'win32', arch: 'x64', modelId, fsModule: realFs, catalog,
      deviceMemory: { totalBytes: 32 * 1024 ** 3, availableBytes: 30 * 1024 ** 3 },
      downloader: async ({ url, destinationPath }) => {
        downloadedUrls.push(url);
        if (url.includes('00001-of-00002')) {
          realFs.writeFileSync(destinationPath, shardBytes[0]);
          return;
        }
        if (run === 1) {
          realFs.writeFileSync(destinationPath, Buffer.from('qwen4-shard-two-wrong-bytes\n'));
          return;
        }
        if (cancelAt === 'shard-download') {
          realFs.writeFileSync(destinationPath, shardBytes[1].subarray(0, 5));
          throw Object.assign(new Error('canceled'), { code: AI_ADDON_CANCEL_CODE });
        }
        realFs.writeFileSync(destinationPath, shardBytes[1]);
      },
      runtimeValidator: async () => {
        if (run === 2 && cancelAt === 'validation') throw Object.assign(new Error('canceled'), { code: AI_ADDON_CANCEL_CODE });
        return { ok: true };
      },
    });
    await runSetup();
    assert.equal(realFs.readFileSync(shard1Path).equals(shardBytes[0]), true, `${cancelAt}: run 1 keeps verified shard 1`);
    assert.equal(realFs.existsSync(shard2Path), false);

    run = 2;
    downloadedUrls.length = 0;
    await runSetup();
    assert.deepEqual(downloadedUrls, [artifact.files[1].downloadUrl], `${cancelAt}: shard 1 was verified again, not fetched`);
    assert.equal(realFs.readFileSync(shard1Path).equals(shardBytes[0]), true, `${cancelAt}: the cancel keeps shard 1 from the earlier run`);
    assert.equal(realFs.existsSync(shard2Path), false, `${cancelAt}: the shard this run downloaded is removed`);
    assert.equal(realFs.existsSync(`${shard2Path}.download`), false, `${cancelAt}: no partial file survives`);
  }
});

test('a cancel that lands while an earlier shard is being verified keeps it only when the hash matches, and keeps its setup record', async (t) => {
  const realFs = require('fs');
  const { AI_MODEL_CATALOG } = require('../../src/ai-addon-state');
  const { getSummaryModelCacheDir, getSharedSummaryRuntimeDir, loadManifest } = require('../../src/ai-addon/manifest-store');
  const modelId = 'qwen4-35b-a3b';
  const shardBytes = [Buffer.from('qwen4-shard-one-real-bytes\n'), Buffer.from('qwen4-shard-two-real-bytes-longer\n')];
  const catalog = structuredClone(AI_MODEL_CATALOG);
  const model = catalog.summary.models.find((item) => item.id === modelId);
  const repin = (files) => files.forEach((file, index) => {
    file.sha256 = crypto.createHash('sha256').update(shardBytes[index]).digest('hex');
    file.sizeBytes = shardBytes[index].length;
  });
  const totalBytes = shardBytes[0].length + shardBytes[1].length;
  for (const holder of [model.artifact, ...Object.values(model.artifact.platformArtifacts)]) {
    if (holder.files) repin(holder.files);
    if (holder.source?.files) repin(holder.source.files);
    if (holder.files || holder.source?.files) holder.sha256 = (holder.files || holder.source.files)[0].sha256;
    if (holder.estimatedSizeBytes) holder.estimatedSizeBytes = totalBytes;
    if (holder.source) {
      holder.source.lfsSha256 = (holder.files || holder.source.files || model.artifact.files)[0].sha256;
      holder.source.sizeBytes = totalBytes;
    }
  }
  model.memoryGuidance = { ...model.memoryGuidance, minRuntimeBytes: totalBytes, residentWeightBytes: totalBytes };
  const artifact = getSummaryArtifactForPlatform(modelId, 'win32', 'x64', catalog);
  const [llamaArchive, cudartArchive] = catalog.summary.currentRuntimeArtifacts['win32-x64'].artifacts;
  llamaArchive.requiredFiles = [{ path: 'llama-cli.exe', sha256: sha256Text('bin'), sizeBytes: 3 }];
  cudartArchive.requiredFiles = [];

  for (const shardOne of ['matches', 'tampered']) {
    const tmpRoot = realFs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-qwen4-hash-cancel-'));
    t.after(() => realFs.rmSync(tmpRoot, { recursive: true, force: true }));
    const userDataDir = path.join(tmpRoot, 'profile');
    const runtimeExtractDir = path.join(getSharedSummaryRuntimeDir(userDataDir, artifact, catalog), 'extract');
    realFs.mkdirSync(runtimeExtractDir, { recursive: true });
    realFs.writeFileSync(path.join(runtimeExtractDir, 'llama-cli.exe'), 'bin');
    const modelDir = getSummaryModelCacheDir(userDataDir, modelId);
    const [shard1Path, shard2Path] = artifact.files.map((file) => path.join(modelDir, file.fileName));
    let controller = null;
    // The cancel arrives while shard 1 is being read for its hash; the hash still completes.
    const fsModule = {
      ...realFs,
      createReadStream(filePath, ...rest) {
        if (controller && filePath === shard1Path) controller.abort();
        return realFs.createReadStream(filePath, ...rest);
      },
    };
    const downloadedUrls = [];
    const runSetup = (cancelSignal) => setupSummaryModel({
      userDataDir, platform: 'win32', arch: 'x64', modelId, fsModule, catalog, cancelSignal,
      deviceMemory: { totalBytes: 32 * 1024 ** 3, availableBytes: 30 * 1024 ** 3 },
      downloader: async ({ url, destinationPath }) => {
        downloadedUrls.push(url);
        realFs.writeFileSync(destinationPath, url.includes('00001-of-00002') ? shardBytes[0] : Buffer.from('qwen4-shard-two-wrong-bytes\n'));
      },
      runtimeValidator: async () => ({ ok: true }),
    });
    await runSetup();
    assert.equal(realFs.readFileSync(shard1Path).equals(shardBytes[0]), true, `${shardOne}: run 1 keeps verified shard 1`);
    const recordAfterFailure = loadManifest({ userDataDir, fsModule: realFs, catalog }).summaryLibrary.models[modelId];
    assert.equal(recordAfterFailure?.status, 'error', `${shardOne}: the failed run keeps an error record`);
    if (shardOne === 'tampered') realFs.writeFileSync(shard1Path, Buffer.from('qwen4-shard-one-tampered!!\n'));

    controller = new AbortController();
    downloadedUrls.length = 0;
    await runSetup(controller.signal);
    assert.deepEqual(downloadedUrls, [], `${shardOne}: nothing is downloaded after the cancel`);
    const record = loadManifest({ userDataDir, fsModule: realFs, catalog }).summaryLibrary.models[modelId];
    if (shardOne === 'matches') {
      assert.equal(realFs.readFileSync(shard1Path).equals(shardBytes[0]), true, 'a shard whose hash matched before the cancel is kept');
      assert.equal(record?.status, 'error', 'its setup record stays while a verified shard is kept');
    } else {
      assert.equal(realFs.existsSync(shard1Path), false, 'a shard that failed its hash is not kept');
      assert.equal(record, undefined);
    }
    assert.equal(realFs.existsSync(shard2Path), false);
  }
});

test('multi-shard GGUF setup verifies all shards, aggregates progress/storage, and cleans up on cancel, corruption, and removal', async (t) => {
  const realFs = require('fs');
  const os = require('os');
  const crypto = require('crypto');
  const { getSummaryModelCacheDir } = require('../../src/ai-addon/manifest-store');

  const tmpRoot = realFs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-multishard-'));
  t.after(() => realFs.rmSync(tmpRoot, { recursive: true, force: true }));

  const shard1Bytes = Buffer.from('GGUF-shard-one-weights-payload\n');
  const shard2Bytes = Buffer.from('GGUF-shard-two-ple-engram-payload-extra\n');
  const shard1Sha = crypto.createHash('sha256').update(shard1Bytes).digest('hex');
  const shard2Sha = crypto.createHash('sha256').update(shard2Bytes).digest('hex');
  const totalBytes = shard1Bytes.length + shard2Bytes.length;

  const baseCatalog = createCatalogWithPinnedSummaryArtifact({ sha256: CHECKSUM_TARGET_SHA256 });
  const baseModel = baseCatalog.summary.models[0];
  const files = [
    {
      fileName: 'Qwen4-Test-00001-of-00002.gguf',
      repoPath: 'UD-IQ2_XXS/Qwen4-Test-00001-of-00002.gguf',
      sha256: shard1Sha,
      sizeBytes: shard1Bytes.length,
      downloadUrl: 'https://huggingface.co/unsloth/Qwen4-35B-A3B-GGUF/resolve/3260a77d6f04ad2a5b227b1915b6a1d148140fad/UD-IQ2_XXS/Qwen4-Test-00001-of-00002.gguf',
    },
    {
      fileName: 'Qwen4-Test-00002-of-00002.gguf',
      repoPath: 'UD-IQ2_XXS/Qwen4-Test-00002-of-00002.gguf',
      sha256: shard2Sha,
      sizeBytes: shard2Bytes.length,
      downloadUrl: 'https://huggingface.co/unsloth/Qwen4-35B-A3B-GGUF/resolve/3260a77d6f04ad2a5b227b1915b6a1d148140fad/UD-IQ2_XXS/Qwen4-Test-00002-of-00002.gguf',
    },
  ];
  const shardedModel = {
    ...structuredClone(baseModel),
    id: 'qwen4-test-sharded',
    label: 'Qwen 4 Sharded Test',
    tier: 'high-capability',
    memoryGuidance: { gpu: 24, unified: 32, minRuntimeBytes: shard1Bytes.length, residentWeightBytes: shard1Bytes.length },
    artifact: {
      ...structuredClone(baseModel.artifact),
      fileName: files[0].fileName,
      sha256: files[0].sha256,
      downloadUrl: files[0].downloadUrl,
      estimatedSizeBytes: totalBytes,
      files,
      source: {
        provider: 'huggingface',
        repo: 'unsloth/Qwen4-35B-A3B-GGUF',
        revision: '3260a77d6f04ad2a5b227b1915b6a1d148140fad',
        fileName: files[0].fileName,
        repoPath: files[0].repoPath,
        gated: false,
        license: 'apache-2.0',
        lfsSha256: files[0].sha256,
        sizeBytes: totalBytes,
        downloadUrl: files[0].downloadUrl,
        files,
      },
      platformArtifacts: {
        ...structuredClone(baseModel.artifact.platformArtifacts),
        'win32-x64': {
          ...structuredClone(baseModel.artifact.platformArtifacts['win32-x64']),
          id: 'qwen4-test-sharded-win32-x64-cuda',
          fileName: files[0].fileName,
          sha256: files[0].sha256,
          downloadUrl: files[0].downloadUrl,
          files,
        },
      },
    },
  };
  const catalog = {
    ...baseCatalog,
    summary: {
      ...baseCatalog.summary,
      models: [baseModel, shardedModel],
    },
  };

  // 1. Successful multi-shard download, combined progress, full-hash, storage, and removal.
  const userDataDir = path.join(tmpRoot, 'profile-ok');
  const progressEvents = [];
  const downloadedUrls = [];
  const okStatus = await setupSummaryModel({
    userDataDir,
    platform: 'win32',
    arch: 'x64',
    modelId: 'qwen4-test-sharded',
    fsModule: realFs,
    catalog,
    deviceMemory: { totalBytes: 24 * 1024 ** 3, availableBytes: 23 * 1024 ** 3 },
    emitProgress: (event) => progressEvents.push(event),
    downloader: async ({ url, destinationPath, onProgress }) => {
      downloadedUrls.push(url);
      if (url.endsWith('.tar.gz') || url.endsWith('.zip')) {
        realFs.writeFileSync(destinationPath, 'runtime archive\n');
        return;
      }
      const payload = url.includes('00001-of-00002') ? shard1Bytes : shard2Bytes;
      onProgress?.({ downloaded: Math.floor(payload.length / 2), total: payload.length, percent: 50, speedBytesPerSec: 100 });
      realFs.writeFileSync(destinationPath, payload);
      onProgress?.({ downloaded: payload.length, total: payload.length, percent: 100, speedBytesPerSec: 100 });
    },
    extractor: async (_archive, extractDir) => {
      realFs.mkdirSync(extractDir, { recursive: true });
      realFs.writeFileSync(path.join(extractDir, 'llama-cli.exe'), 'bin');
    },
    runtimeValidator: async () => ({ ok: true }),
  });

  assert.equal(okStatus.features.summary.status, 'ready');
  assert.equal(okStatus.features.summary.setupComplete, true);
  assert.ok(downloadedUrls.some((u) => u.includes('00001-of-00002.gguf')));
  assert.ok(downloadedUrls.some((u) => u.includes('00002-of-00002.gguf')));
  const modelDownloadEvents = progressEvents.filter((e) => e.phase === 'downloading' && e.totalBytes === totalBytes);
  assert.ok(modelDownloadEvents.length >= 2, 'should emit combined totalBytes across shards');
  assert.ok(modelDownloadEvents.some((e) => e.downloadedBytes > shard1Bytes.length), 'second shard progress should aggregate bytes');

  const modelDir = getSummaryModelCacheDir(userDataDir, 'qwen4-test-sharded');
  const shard1Path = path.join(modelDir, files[0].fileName);
  const shard2Path = path.join(modelDir, files[1].fileName);
  assert.equal(realFs.existsSync(shard1Path), true);
  assert.equal(realFs.existsSync(shard2Path), true);

  const statusWithSizes = await checkAiAddonSetupStatus({
    userDataDir,
    platform: 'win32',
    arch: 'x64',
    fsModule: realFs,
    catalog,
    verifyChecksums: true,
    includeStorageSizes: true,
  });
  assert.equal(statusWithSizes.features.summary.storage.modelBytes, totalBytes);
  const libEntry = statusWithSizes.summaryLibrary.models.find((m) => m.modelId === 'qwen4-test-sharded');
  assert.equal(libEntry.installedBytes, totalBytes);
  assert.equal(libEntry.setupComplete, true);

  // 2. Corrupting shard 2 fails checkSummaryModelCache with checksum mismatch.
  realFs.writeFileSync(shard2Path, Buffer.from('corrupt-shard-two-bytes'));
  const corruptCache = await checkSummaryModelCache({
    userDataDir,
    platform: 'win32',
    arch: 'x64',
    modelId: 'qwen4-test-sharded',
    fsModule: realFs,
    catalog,
    verifyChecksum: true,
  });
  assert.equal(corruptCache.valid, false);
  assert.equal(corruptCache.checksumStatus, 'mismatch');

  // 3. Removing shard 2 marks cache as not installed (partial).
  realFs.unlinkSync(shard2Path);
  const missingShardCache = await checkSummaryModelCache({
    userDataDir,
    platform: 'win32',
    arch: 'x64',
    modelId: 'qwen4-test-sharded',
    fsModule: realFs,
    catalog,
    verifyChecksum: true,
  });
  assert.equal(missingShardCache.installed, false);
  assert.equal(missingShardCache.partial, true);
  assert.equal(missingShardCache.valid, false);

  // 4. Full removal deletes the entire model directory and all shards.
  realFs.writeFileSync(shard2Path, shard2Bytes);
  const afterRemove = await removeSummaryModel({
    userDataDir,
    platform: 'win32',
    arch: 'x64',
    modelId: 'qwen4-test-sharded',
    fsModule: realFs,
    catalog,
  });
  assert.equal(realFs.existsSync(modelDir), false);
  assert.equal(afterRemove.summaryLibrary.models.find((m) => m.modelId === 'qwen4-test-sharded').installed, false);

  // 5. Canceling during shard 2 removes shard 1 and all partial downloads cleanly.
  const cancelProfile = path.join(tmpRoot, 'profile-cancel');
  const controller = new AbortController();
  const cancelStatus = await setupSummaryModel({
    userDataDir: cancelProfile,
    platform: 'win32',
    arch: 'x64',
    modelId: 'qwen4-test-sharded',
    fsModule: realFs,
    catalog,
    deviceMemory: { totalBytes: 24 * 1024 ** 3, availableBytes: 23 * 1024 ** 3 },
    cancelSignal: controller.signal,
    downloader: async ({ url, destinationPath }) => {
      if (url.endsWith('.tar.gz') || url.endsWith('.zip')) {
        realFs.writeFileSync(destinationPath, 'runtime archive\n');
        return;
      }
      if (url.includes('00001-of-00002')) {
        realFs.writeFileSync(destinationPath, shard1Bytes);
        return;
      }
      realFs.writeFileSync(destinationPath, Buffer.from('partial-shard-2'));
      controller.abort();
      const err = new Error('Summaries & Chat setup was cancelled.');
      err.code = AI_ADDON_CANCEL_CODE;
      throw err;
    },
    extractor: async (_archive, extractDir) => {
      realFs.mkdirSync(extractDir, { recursive: true });
      realFs.writeFileSync(path.join(extractDir, 'llama-cli.exe'), 'bin');
    },
  });
  const cancelModelDir = getSummaryModelCacheDir(cancelProfile, 'qwen4-test-sharded');
  assert.equal(realFs.existsSync(path.join(cancelModelDir, files[0].fileName)), false);
  assert.equal(realFs.existsSync(path.join(cancelModelDir, `${files[1].fileName}.download`)), false);
  assert.equal(cancelStatus.summaryLibrary.models.find((m) => m.modelId === 'qwen4-test-sharded').status, 'notConfigured');

  // 6. Transient failure on shard 2 preserves shard 1 + .hf-download for resume, and retry skips shard 1.
  const resumeProfile = path.join(tmpRoot, 'profile-resume');
  const resumeCalls = [];
  let failShard2Once = true;
  const runResumeSetup = () => setupSummaryModel({
    userDataDir: resumeProfile,
    platform: 'win32',
    arch: 'x64',
    modelId: 'qwen4-test-sharded',
    fsModule: realFs,
    catalog,
    deviceMemory: { totalBytes: 24 * 1024 ** 3, availableBytes: 23 * 1024 ** 3 },
    downloader: async ({ url, destinationPath }) => {
      resumeCalls.push(url);
      if (url.endsWith('.tar.gz') || url.endsWith('.zip')) {
        realFs.writeFileSync(destinationPath, 'runtime archive\n');
        return;
      }
      if (url.includes('00001-of-00002')) {
        realFs.writeFileSync(destinationPath, shard1Bytes);
        return;
      }
      if (failShard2Once) {
        failShard2Once = false;
        realFs.mkdirSync(`${destinationPath}.hf-download`, { recursive: true });
        realFs.writeFileSync(path.join(`${destinationPath}.hf-download`, 'blob.incomplete'), Buffer.from('partial'));
        throw new Error('transient network reset');
      }
      realFs.rmSync(`${destinationPath}.hf-download`, { recursive: true, force: true });
      realFs.writeFileSync(destinationPath, shard2Bytes);
    },
    extractor: async (_archive, extractDir) => {
      realFs.mkdirSync(extractDir, { recursive: true });
      realFs.writeFileSync(path.join(extractDir, 'llama-cli.exe'), 'bin');
    },
    runtimeValidator: async () => ({ valid: true, message: 'OK' }),
  });

  const failedResumeStatus = await runResumeSetup();
  const resumeModelDir = getSummaryModelCacheDir(resumeProfile, 'qwen4-test-sharded');
  assert.equal(failedResumeStatus.summaryLibrary.models.find((m) => m.modelId === 'qwen4-test-sharded').status, 'error');
  assert.equal(realFs.existsSync(path.join(resumeModelDir, files[0].fileName)), true);
  assert.equal(realFs.existsSync(path.join(resumeModelDir, `${files[1].fileName}.download.hf-download`)), true);

  resumeCalls.length = 0;
  const recoveredStatus = await runResumeSetup();
  assert.equal(recoveredStatus.summaryLibrary.models.find((m) => m.modelId === 'qwen4-test-sharded').status, 'ready');
  assert.equal(resumeCalls.some((u) => u.includes('00001-of-00002')), false, 'shard 1 reused without re-download');
  assert.equal(resumeCalls.some((u) => u.includes('00002-of-00002')), true);

  // 7. Shard-2 CHECKSUM_MISMATCH keeps the verified shard 1 and removes .download.hf-download.
  const checksumProfile = path.join(tmpRoot, 'profile-checksum');
  const checksumStatus = await setupSummaryModel({
    userDataDir: checksumProfile,
    platform: 'win32',
    arch: 'x64',
    modelId: 'qwen4-test-sharded',
    fsModule: realFs,
    catalog,
    deviceMemory: { totalBytes: 24 * 1024 ** 3, availableBytes: 23 * 1024 ** 3 },
    downloader: async ({ url, destinationPath }) => {
      if (url.endsWith('.tar.gz') || url.endsWith('.zip')) {
        realFs.writeFileSync(destinationPath, 'runtime archive\n');
        return;
      }
      if (url.includes('00001-of-00002')) {
        realFs.writeFileSync(destinationPath, shard1Bytes);
        return;
      }
      realFs.mkdirSync(`${destinationPath}.hf-download`, { recursive: true });
      const err = new Error('Hugging Face download checksum does not match the pinned checksum.');
      err.code = 'CHECKSUM_MISMATCH';
      throw err;
    },
    extractor: async (_archive, extractDir) => {
      realFs.mkdirSync(extractDir, { recursive: true });
      realFs.writeFileSync(path.join(extractDir, 'llama-cli.exe'), 'bin');
    },
  });
  const checksumModelDir = getSummaryModelCacheDir(checksumProfile, 'qwen4-test-sharded');
  assert.equal(checksumStatus.summaryLibrary.models.find((m) => m.modelId === 'qwen4-test-sharded').status, 'error');
  assert.equal(realFs.existsSync(path.join(checksumModelDir, files[0].fileName)), true);
  assert.equal(realFs.existsSync(path.join(checksumModelDir, files[1].fileName)), false);
  assert.equal(realFs.existsSync(path.join(checksumModelDir, `${files[1].fileName}.download.hf-download`)), false);

  // 8. Removing a sharded model preserves the shared runtime while another model using the same runtime stays installed.
  const siblingModel = {
    ...structuredClone(baseModel),
    id: 'sibling-single',
    label: 'Sibling Single',
    artifact: {
      ...structuredClone(baseModel.artifact),
      fileName: 'sibling.gguf',
      sha256: shard1Sha,
      downloadUrl: files[0].downloadUrl,
      estimatedSizeBytes: shard1Bytes.length,
      platformArtifacts: {
        ...structuredClone(baseModel.artifact.platformArtifacts),
        'win32-x64': {
          ...structuredClone(baseModel.artifact.platformArtifacts['win32-x64']),
          id: 'sibling-single-win32-x64-cuda',
          fileName: 'sibling.gguf',
          sha256: shard1Sha,
          downloadUrl: files[0].downloadUrl,
        },
      },
    },
  };
  const sharedCatalog = {
    ...catalog,
    summary: {
      ...catalog.summary,
      models: [...catalog.summary.models, siblingModel],
    },
  };
  await setupSummaryModel({
    userDataDir: resumeProfile,
    platform: 'win32',
    arch: 'x64',
    modelId: 'sibling-single',
    fsModule: realFs,
    catalog: sharedCatalog,
    deviceMemory: { totalBytes: 24 * 1024 ** 3, availableBytes: 23 * 1024 ** 3 },
    downloader: async ({ destinationPath }) => {
      realFs.writeFileSync(destinationPath, shard1Bytes);
    },
    runtimeValidator: async () => ({ valid: true, message: 'OK' }),
  });
  await removeSummaryModel({
    userDataDir: resumeProfile,
    platform: 'win32',
    arch: 'x64',
    modelId: 'qwen4-test-sharded',
    replacementModelId: 'sibling-single',
    fsModule: realFs,
    catalog: sharedCatalog,
  });
  assert.equal(realFs.existsSync(resumeModelDir), false);
  const { getSharedSummaryRuntimeDir } = require('../../src/ai-addon/manifest-store');
  const sharedRuntimeDir = getSharedSummaryRuntimeDir(
    resumeProfile,
    getSummaryArtifactForPlatform('sibling-single', 'win32', 'x64', sharedCatalog),
    sharedCatalog,
  );
  assert.equal(
    realFs.existsSync(path.join(sharedRuntimeDir, 'extract', 'llama-cli.exe')),
    true,
    'shared runtime preserved while sibling model remains installed',
  );
});

test('validateSummarySetupArtifact rejects unsafe, duplicate, inconsistent, or unallowed multi-shard pins', () => {
  const { validateSummarySetupArtifact, getSummaryArtifactPath } = require('../../src/ai-addon/manifest-store');
  const sha1 = 'a'.repeat(64);
  const sha2 = 'b'.repeat(64);
  const baseUrl = 'https://huggingface.co/unsloth/Qwen4-35B-A3B-GGUF/resolve/3260a77d6f04ad2a5b227b1915b6a1d148140fad';
  const validArtifact = {
    modelId: 'qwen4-test',
    fileName: 'shard1.gguf',
    sha256: sha1,
    estimatedSizeBytes: 200,
    downloadUrl: `${baseUrl}/UD-IQ2_XXS/shard1.gguf`,
    files: [
      { fileName: 'shard1.gguf', repoPath: 'UD-IQ2_XXS/shard1.gguf', sha256: sha1, sizeBytes: 100, downloadUrl: `${baseUrl}/UD-IQ2_XXS/shard1.gguf` },
      { fileName: 'shard2.gguf', repoPath: 'UD-IQ2_XXS/shard2.gguf', sha256: sha2, sizeBytes: 100, downloadUrl: `${baseUrl}/UD-IQ2_XXS/shard2.gguf` },
    ],
  };
  assert.equal(validateSummarySetupArtifact(validArtifact), null);
  assert.equal(getSummaryArtifactPath('/tmp/ud', { modelId: 'q', fileName: '../escape.gguf' }), null);
  assert.equal(getSummaryArtifactPath('/tmp/ud', { modelId: 'q', fileName: 'C:drive.gguf' }), null);
  assert.ok(validateSummarySetupArtifact({ ...validArtifact, fileName: 'other.gguf' }));
  assert.ok(validateSummarySetupArtifact({ ...validArtifact, sha256: sha2 }));
  assert.ok(validateSummarySetupArtifact({
    ...validArtifact,
    files: [validArtifact.files[0], { ...validArtifact.files[1], fileName: 'shard1.gguf' }],
  }));
  assert.ok(validateSummarySetupArtifact({
    ...validArtifact,
    files: [validArtifact.files[0], { ...validArtifact.files[1], repoPath: '../escape/shard2.gguf' }],
  }));
  assert.ok(validateSummarySetupArtifact({
    ...validArtifact,
    files: [validArtifact.files[0], { ...validArtifact.files[1], sizeBytes: 0 }],
  }));
  assert.ok(validateSummarySetupArtifact({
    ...validArtifact,
    files: [validArtifact.files[0], { ...validArtifact.files[1], downloadUrl: 'https://evil.example.com/shard2.gguf' }],
  }));
});

test('H-18 hardening: post-download hash cancel/error, shard-2 pre-meta failure, unreadable shard reuse, additionalDownloadBytes, and b12631/macOS legacy gates', async (t) => {
  const realFs = require('node:fs');
  const os = require('node:os');
  const crypto = require('node:crypto');
  const { AI_MODEL_CATALOG, getCompatibleLegacySummaryRuntimes } = require('../../src/ai-addon-state');
  const { getSummaryModelCacheDir } = require('../../src/ai-addon/manifest-store');

  // 1. qwen4-35b-a3b never falls back to b12631 on any platform (requires b13023+ for qwen4exp / --lazy-mode).
  for (const [plat, arch] of [['darwin', 'arm64'], ['win32', 'x64'], ['linux', 'x64']]) {
    const legacyIds = getCompatibleLegacySummaryRuntimes(plat, arch, AI_MODEL_CATALOG, 'qwen4-35b-a3b').map((r) => r.id);
    assert.equal(legacyIds.some((id) => id.includes('b12631')), false, `${plat}/${arch} must exclude b12631 for qwen4-35b-a3b`);
  }

  // 2. macOS legacy b9173 and b12631 Metal runtimes report runtimeOutdated: true without legacyCudaMajor so Repair upgrades to b13171.
  const macFs = createMemoryFs();
  const macUserData = '/tmp/AvaNevisMacLegacy';
  const macB9173Dir = path.join(macUserData, 'ai-addons', 'runtimes', 'llama-cpp', 'llama-cpp-b9173-darwin-arm64-metal', 'extract');
  macFs.mkdirSync(macB9173Dir, { recursive: true });
  macFs.writeFileSync(path.join(macB9173Dir, 'llama-cli'), 'mac-b9173');
  const macLegacyCache = await checkSummaryRuntimeCache({
    userDataDir: macUserData,
    platform: 'darwin',
    arch: 'arm64',
    modelId: 'qwen3.5-9b-q4-k-m',
    fsModule: macFs,
    catalog: AI_MODEL_CATALOG,
    verifyChecksum: true,
  });
  assert.equal(macLegacyCache.valid, true);
  assert.equal(macLegacyCache.legacyRuntimeFallback, true);
  assert.equal(macLegacyCache.runtimeOutdated, true);
  assert.equal(macLegacyCache.legacyCudaMajor, undefined);
  assert.match(macLegacyCache.repairMessage, /macOS Metal runtime.*b13171/i);

  const tmpRoot = realFs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-h18-hardening-'));
  t.after(() => realFs.rmSync(tmpRoot, { recursive: true, force: true }));

  const shard1Bytes = Buffer.from('hardening-shard-one-bytes');
  const shard2Bytes = Buffer.from('hardening-shard-two-bytes-longer');
  const shard1Sha = crypto.createHash('sha256').update(shard1Bytes).digest('hex');
  const shard2Sha = crypto.createHash('sha256').update(shard2Bytes).digest('hex');
  const totalBytes = shard1Bytes.length + shard2Bytes.length;
  const runtimeSha = crypto.createHash('sha256').update('runtime archive\n').digest('hex');
  const baseUrl = 'https://huggingface.co/unsloth/Qwen4-35B-A3B-GGUF/resolve/3260a77d6f04ad2a5b227b1915b6a1d148140fad';
  const files = [
    { fileName: 'Qwen4-Test-00001-of-00002.gguf', repoPath: 'UD-IQ2_XXS/Qwen4-Test-00001-of-00002.gguf', sha256: shard1Sha, sizeBytes: shard1Bytes.length, downloadUrl: `${baseUrl}/UD-IQ2_XXS/Qwen4-Test-00001-of-00002.gguf` },
    { fileName: 'Qwen4-Test-00002-of-00002.gguf', repoPath: 'UD-IQ2_XXS/Qwen4-Test-00002-of-00002.gguf', sha256: shard2Sha, sizeBytes: shard2Bytes.length, downloadUrl: `${baseUrl}/UD-IQ2_XXS/Qwen4-Test-00002-of-00002.gguf` },
  ];
  const baseCatalog = createCatalogWithPinnedSummaryArtifact({ sha256: CHECKSUM_TARGET_SHA256 });
  const templateModel = baseCatalog.summary.models[0];
  const shardedModel = {
    ...structuredClone(templateModel),
    id: 'qwen4-hardening',
    label: 'Qwen 4 Hardening Test',
    tier: 'high-capability',
    memoryGuidance: { gpu: 24, unified: 32, minRuntimeBytes: shard1Bytes.length, residentWeightBytes: shard1Bytes.length },
    artifact: {
      ...structuredClone(templateModel.artifact),
      fileName: files[0].fileName,
      sha256: shard1Sha,
      downloadUrl: files[0].downloadUrl,
      estimatedSizeBytes: totalBytes,
      files,
      source: {
        provider: 'huggingface',
        repo: 'unsloth/Qwen4-35B-A3B-GGUF',
        revision: '3260a77d6f04ad2a5b227b1915b6a1d148140fad',
        fileName: files[0].fileName,
        repoPath: files[0].repoPath,
        gated: false,
        license: 'apache-2.0',
        lfsSha256: shard1Sha,
        sizeBytes: totalBytes,
        downloadUrl: files[0].downloadUrl,
        files,
      },
      platformArtifacts: {
        ...structuredClone(templateModel.artifact.platformArtifacts),
        'win32-x64': {
          ...structuredClone(templateModel.artifact.platformArtifacts['win32-x64']),
          id: 'qwen4-hardening-win32-x64-cuda',
          fileName: files[0].fileName,
          sha256: shard1Sha,
          downloadUrl: files[0].downloadUrl,
          files,
        },
      },
    },
  };
  const catalog = {
    ...baseCatalog,
    summary: { ...baseCatalog.summary, models: [templateModel, shardedModel] },
  };

  // 3. Cancellation during post-download hashFileSha256 cleans up cleanly without ReferenceError.
  const cancelHashProfile = path.join(tmpRoot, 'cancel-hash');
  const controller = new AbortController();
  const abortingFs = {
    ...realFs,
    createReadStream(targetPath, opts) {
      if (String(targetPath).endsWith('.gguf.download')) {
        controller.abort();
      }
      return realFs.createReadStream(targetPath, opts);
    },
  };
  const cancelHashStatus = await setupSummaryModel({
    userDataDir: cancelHashProfile,
    platform: 'win32',
    arch: 'x64',
    modelId: 'qwen4-hardening',
    fsModule: abortingFs,
    catalog,
    deviceMemory: { totalBytes: 24 * 1024 ** 3, availableBytes: 23 * 1024 ** 3 },
    cancelSignal: controller.signal,
    downloader: async ({ url, destinationPath }) => {
      if (url.endsWith('.zip')) {
        realFs.writeFileSync(destinationPath, 'runtime archive\n');
        return;
      }
      realFs.writeFileSync(destinationPath, url.includes('00001-of-00002') ? shard1Bytes : shard2Bytes);
    },
    extractor: async (_archive, extractDir) => {
      realFs.mkdirSync(extractDir, { recursive: true });
      realFs.writeFileSync(path.join(extractDir, 'llama-cli.exe'), 'bin');
    },
  });
  assert.equal(cancelHashStatus.summaryLibrary.models.find((m) => m.modelId === 'qwen4-hardening').status, 'notConfigured');
  assert.equal(realFs.existsSync(path.join(getSummaryModelCacheDir(cancelHashProfile, 'qwen4-hardening'), files[0].fileName)), false);

  // 4. Transient error at start of shard 2 (before .hf-download/.meta.json exists) preserves shard 1 and runtime, and additionalDownloadBytes credits shard 1.
  const preMetaProfile = path.join(tmpRoot, 'pre-meta');
  const preMetaStatus = await setupSummaryModel({
    userDataDir: preMetaProfile,
    platform: 'win32',
    arch: 'x64',
    modelId: 'qwen4-hardening',
    fsModule: realFs,
    catalog,
    deviceMemory: { totalBytes: 24 * 1024 ** 3, availableBytes: 23 * 1024 ** 3 },
    downloader: async ({ url, destinationPath }) => {
      if (url.endsWith('.zip')) {
        realFs.writeFileSync(destinationPath, 'runtime archive\n');
        return;
      }
      if (url.includes('00001-of-00002')) {
        realFs.writeFileSync(destinationPath, shard1Bytes);
        return;
      }
      throw new Error('DNS lookup failed before partial created');
    },
    extractor: async (_archive, extractDir) => {
      realFs.mkdirSync(extractDir, { recursive: true });
      realFs.writeFileSync(path.join(extractDir, 'llama-cli.exe'), 'bin');
    },
  });
  const preMetaEntry = preMetaStatus.summaryLibrary.models.find((m) => m.modelId === 'qwen4-hardening');
  assert.equal(preMetaEntry.status, 'error');
  assert.equal(realFs.existsSync(path.join(getSummaryModelCacheDir(preMetaProfile, 'qwen4-hardening'), files[0].fileName)), true, 'shard 1 preserved');
  assert.equal(preMetaEntry.additionalDownloadBytes, shard2Bytes.length, 'additionalDownloadBytes credits committed shard 1 and verified runtime');

  // 5. Unreadable existing shard during reuse check transitions cleanly to manifest error instead of unhandled rejection.
  const dirShardProfile = path.join(tmpRoot, 'dir-shard');
  const dirShardModelDir = getSummaryModelCacheDir(dirShardProfile, 'qwen4-hardening');
  realFs.mkdirSync(path.join(dirShardModelDir, files[0].fileName), { recursive: true });
  const dirShardStatus = await setupSummaryModel({
    userDataDir: dirShardProfile,
    platform: 'win32',
    arch: 'x64',
    modelId: 'qwen4-hardening',
    fsModule: realFs,
    catalog,
    deviceMemory: { totalBytes: 24 * 1024 ** 3, availableBytes: 23 * 1024 ** 3 },
    downloader: async ({ url, destinationPath }) => {
      if (url.endsWith('.zip')) {
        realFs.writeFileSync(destinationPath, 'runtime archive\n');
      }
    },
    extractor: async (_archive, extractDir) => {
      realFs.mkdirSync(extractDir, { recursive: true });
      realFs.writeFileSync(path.join(extractDir, 'llama-cli.exe'), 'bin');
    },
  });
  assert.equal(dirShardStatus.summaryLibrary.models.find((m) => m.modelId === 'qwen4-hardening').status, 'error');
});

test('macOS legacy Metal runtime Repair cancel/failure reports macOS Metal copy (never CUDA 12/13) and preserves legacy runtime', async () => {
  const { AI_ADDON_CANCEL_CODE } = require('../../src/ai-addon/progress-events');
  const { loadManifest, saveAiAddonManifest } = require('../../src/ai-addon/manifest-store');
  const crypto = require('node:crypto');
  const b13171Archive = 'mac-b13171-archive\n';
  const b13171Sha = crypto.createHash('sha256').update(b13171Archive).digest('hex');

  const buildMacLegacyCatalog = () => {
    const catalog = createCatalogWithPinnedSummaryArtifact({ sha256: CHECKSUM_TARGET_SHA256 });
    catalog.summary.currentRuntimeArtifacts = {};
    catalog.summary.models[0].family = 'Qwen3.5';
    catalog.summary.models[0].runtimeCatalog = 'b13023';
    catalog.summary.models[0].supportedPlatforms = { darwin: { status: 'enabled' } };
    catalog.summary.models[0].artifact.platformArtifacts['darwin-arm64'] = {
      ...structuredClone(catalog.summary.models[0].artifact.platformArtifacts['win32-x64']),
      id: 'summary-model-darwin-arm64',
      platform: 'darwin',
      arch: 'arm64',
      acceleration: 'metal',
    };
    const b9173 = {
      id: 'llama-cpp-b9173-darwin-arm64-metal',
      label: 'llama.cpp b9173 for macOS Metal',
      runtime: 'llama.cpp',
      version: 'b9173',
      platform: 'darwin',
      arch: 'arm64',
      acceleration: 'metal',
      executableName: 'llama-cli',
      runtimeFamilies: ['llama-cpp-metal'],
      artifacts: [{
        fileName: 'llama-b9173-bin-macos-arm64.tar.gz',
        archiveFormat: 'tar.gz',
        sha256: CHECKSUM_TARGET_SHA256,
        sizeBytes: 19,
        downloadUrl: 'https://github.com/ggml-org/llama.cpp/releases/download/b9173/llama-b9173-bin-macos-arm64.tar.gz',
      }],
      validationStatus: 'ready',
    };
    const b13171 = {
      ...b9173,
      id: 'llama-cpp-b13171-darwin-arm64-metal',
      label: 'llama.cpp b13171 for macOS Metal',
      version: 'b13171',
      artifacts: [{
        fileName: 'llama-b13171-bin-macos-arm64.tar.gz',
        archiveFormat: 'tar.gz',
        sha256: b13171Sha,
        sizeBytes: Buffer.byteLength(b13171Archive),
        downloadUrl: 'https://github.com/ggml-org/llama.cpp/releases/download/b13171/llama-b13171-bin-macos-arm64.tar.gz',
      }],
    };
    catalog.summary.runtimeArtifacts = { 'darwin-arm64': b9173 };
    catalog.summary.currentRuntimeArtifacts = { 'darwin-arm64': b13171 };
    return catalog;
  };

  for (const mode of ['cancel-download', 'fail-download', 'cancel-validate', 'fail-validate', 'success']) {
    const fsModule = createMemoryFs();
    const userDataDir = '/tmp/AvaNevisMacRepair';
    const catalog = buildMacLegacyCatalog();
    const artifact = getSummaryArtifactForPlatform('summary-model', 'darwin', 'arm64', catalog);
    const modelPath = getSummaryArtifactPath(userDataDir, artifact);
    fsModule.mkdirSync(path.dirname(modelPath), { recursive: true });
    fsModule.writeFileSync(modelPath, 'checksum target\n');
    const legacyDir = path.join(userDataDir, 'ai-addons', 'runtimes', 'llama-cpp', 'llama-cpp-b9173-darwin-arm64-metal');
    const b13171Dir = path.join(userDataDir, 'ai-addons', 'runtimes', 'llama-cpp', 'llama-cpp-b13171-darwin-arm64-metal');
    fsModule.mkdirSync(path.join(legacyDir, 'extract'), { recursive: true });
    fsModule.writeFileSync(path.join(legacyDir, 'extract', 'llama-cli'), 'b9173-metal-bin');
    const manifest = loadManifest({ userDataDir, fsModule, catalog });
    manifest.summaryLibrary.defaultModelId = 'summary-model';
    manifest.summaryLibrary.models['summary-model'] = { status: 'ready', modelId: 'summary-model', artifactId: artifact.artifactId };
    manifest.features.summary = { status: 'ready', modelId: 'summary-model', artifactId: artifact.artifactId };
    saveAiAddonManifest({ userDataDir, fsModule, catalog, manifest });

    const progressEvents = [];
    const status = await setupSummaryModel({
      userDataDir,
      platform: 'darwin',
      arch: 'arm64',
      modelId: 'summary-model',
      fsModule,
      catalog,
      emitProgress: (ev) => progressEvents.push(ev),
      downloader: async ({ destinationPath }) => {
        if (mode === 'cancel-download') {
          const err = new Error('canceled');
          err.code = AI_ADDON_CANCEL_CODE;
          throw err;
        }
        fsModule.writeFileSync(destinationPath, mode === 'fail-download' ? 'corrupt\n' : b13171Archive);
      },
      extractor: async (_archive, extractDir) => {
        fsModule.mkdirSync(extractDir, { recursive: true });
        fsModule.writeFileSync(path.join(extractDir, 'llama-cli'), 'b13171-metal-bin');
      },
      runtimeValidator: mode.endsWith('-validate')
        ? async () => {
          const err = new Error(mode === 'cancel-validate' ? 'canceled' : 'metal smoke failed');
          if (mode === 'cancel-validate') err.code = AI_ADDON_CANCEL_CODE;
          throw err;
        }
        : async ({ runtimeDir }) => {
          assert.equal(runtimeDir, b13171Dir);
          assert.equal(fsModule.existsSync(legacyDir), true, 'legacy runtime stays intact until validation completes');
        },
    });

    assert.equal(status.features.summary.status, 'ready', mode);
    assert.equal(status.features.summary.setupComplete, true, mode);
    const persisted = loadManifest({ userDataDir, fsModule, catalog });
    const persistedModel = persisted.summaryLibrary.models['summary-model'];
    const terminalEvent = progressEvents[progressEvents.length - 1];
    const messages = [
      status.features.summary.error || '',
      ...progressEvents.map((e) => e.message || ''),
    ].join('\n');
    assert.doesNotMatch(messages, /CUDA 12|CUDA 13/, `${mode}: macOS Metal repair must never mention CUDA 12/13`);

    if (mode === 'success') {
      assert.equal(terminalEvent.phase, 'ready', mode);
      assert.equal(terminalEvent.status, 'ready', mode);
      assert.equal(persistedModel.status, 'ready', mode);
      assert.equal(persistedModel.error, null, mode);
      assert.equal(status.features.summary.error, null, mode);
      assert.equal(status.features.summary.runtimeCache.runtimeArtifact.id, 'llama-cpp-b13171-darwin-arm64-metal');
      assert.notEqual(status.features.summary.runtimeOutdated, true);
      assert.equal(fsModule.existsSync(legacyDir), false, 'old b9173 runtime pruned after b13171 validation');
      assert.equal(fsModule.existsSync(path.join(b13171Dir, 'extract', 'llama-cli')), true);
    } else if (mode.startsWith('cancel-')) {
      assert.equal(terminalEvent.phase, 'cancelled', mode);
      assert.equal(terminalEvent.status, 'ready', mode);
      assert.match(terminalEvent.message, /^Repair was cancelled\. The model keeps using its older macOS Metal runtime until Repair finishes\.$/, mode);
      assert.doesNotMatch(messages, /Repair failed/, `${mode}: cancellation must not emit failure copy`);
      assert.equal(persistedModel.status, 'ready', mode);
      assert.equal(persistedModel.error ?? null, null, `${mode}: cancellation must not persist an error`);
      assert.equal(status.features.summary.error ?? null, null, mode);
      assert.equal(status.features.summary.runtimeCache.runtimeArtifact.id, 'llama-cpp-b9173-darwin-arm64-metal', mode);
      assert.equal(status.features.summary.runtimeOutdated, true, mode);
      assert.equal(status.features.summary.runtimeCache.legacyCudaMajor, undefined, mode);
      assert.equal(fsModule.existsSync(path.join(legacyDir, 'extract', 'llama-cli')), true, mode);
      assert.equal(fsModule.existsSync(b13171Dir), false, mode);
    } else {
      assert.equal(terminalEvent.phase, 'error', mode);
      assert.equal(terminalEvent.status, 'ready', mode);
      assert.match(terminalEvent.message, /^Repair failed:.*The model keeps using its older macOS Metal runtime\.$/, mode);
      assert.doesNotMatch(messages, /Repair was cancelled/, `${mode}: failure must not emit cancellation copy`);
      assert.equal(persistedModel.status, 'ready', mode);
      assert.match(persistedModel.error || '', /^Repair failed:.*The model keeps using its older macOS Metal runtime\.$/, mode);
      assert.match(status.features.summary.error || '', /^Repair failed:.*The model keeps using its older macOS Metal runtime\.$/, mode);
      if (mode === 'fail-validate') {
        assert.match(persistedModel.error || '', /metal smoke failed/, mode);
      }
      assert.equal(status.features.summary.runtimeCache.runtimeArtifact.id, 'llama-cpp-b9173-darwin-arm64-metal', mode);
      assert.equal(status.features.summary.runtimeOutdated, true, mode);
      assert.equal(status.features.summary.runtimeCache.legacyCudaMajor, undefined, mode);
      assert.equal(fsModule.existsSync(path.join(legacyDir, 'extract', 'llama-cli')), true, mode);
      assert.equal(fsModule.existsSync(b13171Dir), false, mode);
    }
  }

  // Artifact-validation failure / invalid target pin preserves legacy Metal install and derives target label from catalog.
  {
    const fsModule = createMemoryFs();
    const userDataDir = '/tmp/AvaNevisMacRepairInvalidPin';
    const catalog = buildMacLegacyCatalog();
    catalog.summary.currentRuntimeArtifacts['darwin-arm64'].version = 'b14000';
    catalog.summary.currentRuntimeArtifacts['darwin-arm64'].label = 'llama.cpp b14000 for macOS Metal';
    catalog.summary.currentRuntimeArtifacts['darwin-arm64'].artifacts[0].sha256 = '';
    const artifact = getSummaryArtifactForPlatform('summary-model', 'darwin', 'arm64', catalog);
    const modelPath = getSummaryArtifactPath(userDataDir, artifact);
    fsModule.mkdirSync(path.dirname(modelPath), { recursive: true });
    fsModule.writeFileSync(modelPath, 'checksum target\n');
    const legacyDir = path.join(userDataDir, 'ai-addons', 'runtimes', 'llama-cpp', 'llama-cpp-b9173-darwin-arm64-metal');
    fsModule.mkdirSync(path.join(legacyDir, 'extract'), { recursive: true });
    fsModule.writeFileSync(path.join(legacyDir, 'extract', 'llama-cli'), 'b9173-metal-bin');
    const manifest = loadManifest({ userDataDir, fsModule, catalog });
    manifest.summaryLibrary.defaultModelId = 'summary-model';
    manifest.summaryLibrary.models['summary-model'] = { status: 'ready', modelId: 'summary-model', artifactId: artifact.artifactId };
    manifest.features.summary = { status: 'ready', modelId: 'summary-model', artifactId: artifact.artifactId };
    saveAiAddonManifest({ userDataDir, fsModule, catalog, manifest });

    const before = await checkAiAddonSetupStatus({ userDataDir, platform: 'darwin', arch: 'arm64', fsModule, catalog });
    const beforeEntry = before.summaryLibrary.models.find((m) => m.modelId === 'summary-model');
    assert.match(beforeEntry.repairMessage, /shared llama\.cpp b14000 runtime/);
    assert.doesNotMatch(beforeEntry.repairMessage, /b13171/);

    const progressEvents = [];
    const status = await setupSummaryModel({
      userDataDir, platform: 'darwin', arch: 'arm64', modelId: 'summary-model', fsModule, catalog,
      emitProgress: (ev) => progressEvents.push(ev),
    });
    const terminal = progressEvents[progressEvents.length - 1];
    assert.equal(terminal.phase, 'error');
    assert.equal(terminal.status, 'ready');
    assert.equal(status.features.summary.status, 'ready');
    assert.equal(status.features.summary.runtimeOutdated, true);
    assert.match(status.features.summary.error || '', /^Repair failed:.*The model keeps using its older macOS Metal runtime\.$/);
  }

  // Missing runtime-error message uses catalog-derived target label (no hardcoded b13171), and unknown runtime metadata uses generic wording.
  for (const variant of ['metal-custom-pin', 'unknown-metadata']) {
    const fsModule = createMemoryFs();
    const userDataDir = `/tmp/AvaNevisRepairFallback-${variant}`;
    const catalog = buildMacLegacyCatalog();
    catalog.summary.currentRuntimeArtifacts['darwin-arm64'].version = 'b14000';
    catalog.summary.currentRuntimeArtifacts['darwin-arm64'].label = 'llama.cpp b14000';
    if (variant === 'unknown-metadata') {
      catalog.summary.runtimeArtifacts['darwin-arm64'].id = 'custom-legacy-runtime';
      catalog.summary.runtimeArtifacts['darwin-arm64'].acceleration = 'custom';
      catalog.summary.runtimeArtifacts['darwin-arm64'].platform = 'custom';
      catalog.summary.currentRuntimeArtifacts['darwin-arm64'].id = 'custom-target-runtime';
      catalog.summary.currentRuntimeArtifacts['darwin-arm64'].acceleration = 'custom';
      catalog.summary.currentRuntimeArtifacts['darwin-arm64'].platform = 'custom';
    }
    const artifact = getSummaryArtifactForPlatform('summary-model', 'darwin', 'arm64', catalog);
    const modelPath = getSummaryArtifactPath(userDataDir, artifact);
    fsModule.mkdirSync(path.dirname(modelPath), { recursive: true });
    fsModule.writeFileSync(modelPath, 'checksum target\n');
    const legacyId = catalog.summary.runtimeArtifacts['darwin-arm64'].id;
    const legacyDir = path.join(userDataDir, 'ai-addons', 'runtimes', 'llama-cpp', legacyId);
    fsModule.mkdirSync(path.join(legacyDir, 'extract'), { recursive: true });
    fsModule.writeFileSync(path.join(legacyDir, 'extract', 'llama-cli'), 'legacy-bin');
    const manifest = loadManifest({ userDataDir, fsModule, catalog });
    manifest.summaryLibrary.defaultModelId = 'summary-model';
    manifest.summaryLibrary.models['summary-model'] = { status: 'ready', modelId: 'summary-model', artifactId: artifact.artifactId };
    manifest.features.summary = { status: 'ready', modelId: 'summary-model', artifactId: artifact.artifactId };
    saveAiAddonManifest({ userDataDir, fsModule, catalog, manifest });

    const progressEvents = [];
    const status = await setupSummaryModel({
      userDataDir, platform: 'darwin', arch: 'arm64', modelId: 'summary-model', fsModule, catalog,
      emitProgress: (ev) => progressEvents.push(ev),
      downloader: async () => { throw new Error(''); },
    });
    const terminal = progressEvents[progressEvents.length - 1];
    assert.equal(terminal.phase, 'error', variant);
    assert.equal(terminal.status, 'ready', variant);
    assert.match(status.features.summary.error || '', /the llama\.cpp b14000 runtime could not be set up/, variant);
    assert.doesNotMatch(status.features.summary.error || '', /b13171/, variant);
    if (variant === 'unknown-metadata') {
      assert.match(status.features.summary.error || '', /keeps using its older runtime\./);
      assert.doesNotMatch(status.features.summary.error || '', /macOS Metal/);
    } else {
      assert.match(status.features.summary.error || '', /keeps using its older macOS Metal runtime\./);
    }
  }
});

test('repairing a non-default model rolls back unvalidated runtime and keeps default model intact', async () => {
  const { loadManifest, saveAiAddonManifest } = require('../../src/ai-addon/manifest-store');
  const crypto = require('node:crypto');
  const b13171Archive = 'mac-b13171-nondefault\n';
  const b13171Sha = crypto.createHash('sha256').update(b13171Archive).digest('hex');

  const fsModule = createMemoryFs();
  const userDataDir = '/tmp/AvaNevisNonDefaultRollback';
  const catalog = createCatalogWithPinnedSummaryArtifact({ sha256: CHECKSUM_TARGET_SHA256 });
  catalog.summary.currentRuntimeArtifacts = {};
  catalog.summary.models[0].family = 'Qwen3.5';
  catalog.summary.models[0].runtimeCatalog = 'b13023';
  catalog.summary.models[0].supportedPlatforms = { darwin: { status: 'enabled' } };
  catalog.summary.models[0].artifact.platformArtifacts['darwin-arm64'] = {
    ...structuredClone(catalog.summary.models[0].artifact.platformArtifacts['win32-x64']),
    id: 'summary-model-darwin-arm64',
    platform: 'darwin',
    arch: 'arm64',
    acceleration: 'metal',
  };
  const modelB = structuredClone(catalog.summary.models[0]);
  modelB.id = 'summary-model-b';
  modelB.label = 'Summary Model B';
  modelB.artifact.fileName = 'summary-model-b.gguf';
  modelB.artifact.platformArtifacts['darwin-arm64'].id = 'summary-model-b-darwin-arm64';
  modelB.artifact.platformArtifacts['darwin-arm64'].fileName = 'summary-model-b.gguf';
  catalog.summary.models.push(modelB);

  const b9173 = {
    id: 'llama-cpp-b9173-darwin-arm64-metal',
    label: 'llama.cpp b9173 for macOS Metal',
    runtime: 'llama.cpp',
    version: 'b9173',
    platform: 'darwin',
    arch: 'arm64',
    acceleration: 'metal',
    executableName: 'llama-cli',
    runtimeFamilies: ['llama-cpp-metal'],
    artifacts: [{
      fileName: 'llama-b9173-bin-macos-arm64.tar.gz',
      archiveFormat: 'tar.gz',
      sha256: CHECKSUM_TARGET_SHA256,
      sizeBytes: 19,
      downloadUrl: 'https://github.com/ggml-org/llama.cpp/releases/download/b9173/llama-b9173-bin-macos-arm64.tar.gz',
    }],
    validationStatus: 'ready',
  };
  const b13171 = {
    ...b9173,
    id: 'llama-cpp-b13171-darwin-arm64-metal',
    label: 'llama.cpp b13171 for macOS Metal',
    version: 'b13171',
    artifacts: [{
      fileName: 'llama-b13171-bin-macos-arm64.tar.gz',
      archiveFormat: 'tar.gz',
      sha256: b13171Sha,
      sizeBytes: Buffer.byteLength(b13171Archive),
      downloadUrl: 'https://github.com/ggml-org/llama.cpp/releases/download/b13171/llama-b13171-bin-macos-arm64.tar.gz',
    }],
  };
  catalog.summary.runtimeArtifacts = { 'darwin-arm64': b9173 };
  catalog.summary.currentRuntimeArtifacts = { 'darwin-arm64': b13171 };

  const artA = getSummaryArtifactForPlatform('summary-model', 'darwin', 'arm64', catalog);
  const artB = getSummaryArtifactForPlatform('summary-model-b', 'darwin', 'arm64', catalog);
  for (const art of [artA, artB]) {
    const p = getSummaryArtifactPath(userDataDir, art);
    fsModule.mkdirSync(path.dirname(p), { recursive: true });
    fsModule.writeFileSync(p, 'checksum target\n');
  }
  const legacyDir = path.join(userDataDir, 'ai-addons', 'runtimes', 'llama-cpp', b9173.id);
  const b13171Dir = path.join(userDataDir, 'ai-addons', 'runtimes', 'llama-cpp', b13171.id);
  fsModule.mkdirSync(path.join(legacyDir, 'extract'), { recursive: true });
  fsModule.writeFileSync(path.join(legacyDir, 'extract', 'llama-cli'), 'b9173-bin');
  const manifest = loadManifest({ userDataDir, fsModule, catalog });
  manifest.summaryLibrary.defaultModelId = 'summary-model';
  manifest.summaryLibrary.models['summary-model'] = { status: 'ready', modelId: 'summary-model', artifactId: artA.artifactId, error: null };
  manifest.summaryLibrary.models['summary-model-b'] = { status: 'ready', modelId: 'summary-model-b', artifactId: artB.artifactId, error: null };
  manifest.features.summary = manifest.summaryLibrary.models['summary-model'];
  saveAiAddonManifest({ userDataDir, fsModule, catalog, manifest });

  const progressEvents = [];
  const status = await setupSummaryModel({
    userDataDir,
    platform: 'darwin',
    arch: 'arm64',
    modelId: 'summary-model-b',
    fsModule,
    catalog,
    emitProgress: (ev) => progressEvents.push(ev),
    downloader: async ({ destinationPath }) => fsModule.writeFileSync(destinationPath, b13171Archive),
    extractor: async (_archive, extractDir) => {
      fsModule.mkdirSync(extractDir, { recursive: true });
      fsModule.writeFileSync(path.join(extractDir, 'llama-cli'), 'b13171-bin');
    },
    runtimeValidator: async ({ modelId }) => {
      assert.equal(modelId, 'summary-model-b');
      throw new Error('model B smoke failed');
    },
  });

  // Unvalidated b13171 runtime must be rolled back; legacy runtime stays active.
  assert.equal(fsModule.existsSync(b13171Dir), false, 'unvalidated runtime must not shadow legacy runtime');
  assert.equal(fsModule.existsSync(path.join(legacyDir, 'extract', 'llama-cli')), true);

  // Default model A remains default, ready, and error-free on legacy runtime.
  assert.equal(status.summaryLibrary.defaultModelId, 'summary-model');
  assert.equal(status.features.summary.modelId, 'summary-model');
  assert.equal(status.features.summary.status, 'ready');
  assert.equal(status.features.summary.setupComplete, true);
  assert.equal(status.features.summary.error, null);
  assert.equal(status.features.summary.runtimeCache.runtimeArtifact.id, b9173.id);
  assert.equal(status.features.summary.runtimeOutdated, true);

  // Non-default model B rolls back to ready on legacy runtime with repair error recorded.
  const entryB = status.summaryLibrary.models.find((m) => m.modelId === 'summary-model-b');
  assert.equal(entryB.status, 'ready');
  assert.equal(entryB.setupComplete, true);
  assert.equal(entryB.runtimeOutdated, true);
  assert.match(entryB.error || '', /^Repair failed:.*model B smoke failed.*older macOS Metal runtime\.$/);
  const terminal = progressEvents[progressEvents.length - 1];
  assert.equal(terminal.phase, 'error');
  assert.equal(terminal.status, 'ready');
  assert.equal(terminal.modelId, 'summary-model-b');
});

test('Repair restores an existing partial primary runtime directory on validation failure or cancel and cleans backup on success', async () => {
  const { AI_ADDON_CANCEL_CODE } = require('../../src/ai-addon/progress-events');
  const { loadManifest, saveAiAddonManifest } = require('../../src/ai-addon/manifest-store');
  const crypto = require('node:crypto');
  const b13171Archive = 'mac-b13171-partial-dest\n';
  const b13171Sha = crypto.createHash('sha256').update(b13171Archive).digest('hex');

  for (const mode of ['fail-validate', 'cancel-validate', 'success']) {
    const fsModule = createMemoryFs();
    const userDataDir = `/tmp/AvaNevisPartialDest-${mode}`;
    const catalog = createCatalogWithPinnedSummaryArtifact({ sha256: CHECKSUM_TARGET_SHA256 });
    catalog.summary.currentRuntimeArtifacts = {};
    catalog.summary.models[0].family = 'Qwen3.5';
    catalog.summary.models[0].runtimeCatalog = 'b13023';
    catalog.summary.models[0].supportedPlatforms = { darwin: { status: 'enabled' } };
    catalog.summary.models[0].artifact.platformArtifacts['darwin-arm64'] = {
      ...structuredClone(catalog.summary.models[0].artifact.platformArtifacts['win32-x64']),
      id: 'summary-model-darwin-arm64',
      platform: 'darwin',
      arch: 'arm64',
      acceleration: 'metal',
    };
    const b9173 = {
      id: 'llama-cpp-b9173-darwin-arm64-metal',
      label: 'llama.cpp b9173 for macOS Metal',
      runtime: 'llama.cpp',
      version: 'b9173',
      platform: 'darwin',
      arch: 'arm64',
      acceleration: 'metal',
      executableName: 'llama-cli',
      runtimeFamilies: ['llama-cpp-metal'],
      artifacts: [{
        fileName: 'llama-b9173-bin-macos-arm64.tar.gz',
        archiveFormat: 'tar.gz',
        sha256: CHECKSUM_TARGET_SHA256,
        sizeBytes: 19,
        downloadUrl: 'https://github.com/ggml-org/llama.cpp/releases/download/b9173/llama-b9173-bin-macos-arm64.tar.gz',
      }],
      validationStatus: 'ready',
    };
    const b13171 = {
      ...b9173,
      id: 'llama-cpp-b13171-darwin-arm64-metal',
      label: 'llama.cpp b13171 for macOS Metal',
      version: 'b13171',
      artifacts: [{
        fileName: 'llama-b13171-bin-macos-arm64.tar.gz',
        archiveFormat: 'tar.gz',
        sha256: b13171Sha,
        sizeBytes: Buffer.byteLength(b13171Archive),
        downloadUrl: 'https://github.com/ggml-org/llama.cpp/releases/download/b13171/llama-b13171-bin-macos-arm64.tar.gz',
      }],
    };
    catalog.summary.runtimeArtifacts = { 'darwin-arm64': b9173 };
    catalog.summary.currentRuntimeArtifacts = { 'darwin-arm64': b13171 };

    const artifact = getSummaryArtifactForPlatform('summary-model', 'darwin', 'arm64', catalog);
    const modelPath = getSummaryArtifactPath(userDataDir, artifact);
    fsModule.mkdirSync(path.dirname(modelPath), { recursive: true });
    fsModule.writeFileSync(modelPath, 'checksum target\n');

    // Seed working legacy runtime AND an incomplete primary runtime directory (no executable).
    const legacyDir = path.join(userDataDir, 'ai-addons', 'runtimes', 'llama-cpp', b9173.id);
    const b13171Dir = path.join(userDataDir, 'ai-addons', 'runtimes', 'llama-cpp', b13171.id);
    fsModule.mkdirSync(path.join(legacyDir, 'extract'), { recursive: true });
    fsModule.writeFileSync(path.join(legacyDir, 'extract', 'llama-cli'), 'b9173-bin');
    fsModule.mkdirSync(b13171Dir, { recursive: true });
    fsModule.writeFileSync(path.join(b13171Dir, 'partial.tmp'), 'leftover-partial');

    const manifest = loadManifest({ userDataDir, fsModule, catalog });
    manifest.summaryLibrary.defaultModelId = 'summary-model';
    manifest.summaryLibrary.models['summary-model'] = { status: 'ready', modelId: 'summary-model', artifactId: artifact.artifactId };
    manifest.features.summary = { status: 'ready', modelId: 'summary-model', artifactId: artifact.artifactId };
    saveAiAddonManifest({ userDataDir, fsModule, catalog, manifest });

    const status = await setupSummaryModel({
      userDataDir,
      platform: 'darwin',
      arch: 'arm64',
      modelId: 'summary-model',
      fsModule,
      catalog,
      downloader: async ({ destinationPath }) => fsModule.writeFileSync(destinationPath, b13171Archive),
      extractor: async (_archive, extractDir) => {
        fsModule.mkdirSync(extractDir, { recursive: true });
        fsModule.writeFileSync(path.join(extractDir, 'llama-cli'), 'b13171-bin');
      },
      runtimeValidator: mode === 'success'
        ? async () => {
          // Backup must remain preserved until validation succeeds.
          assert.equal(fsModule.existsSync(`${b13171Dir}.backup`), true, 'backup stays until validation commits');
        }
        : async () => {
          const err = new Error(mode === 'cancel-validate' ? 'canceled' : 'smoke failed');
          if (mode === 'cancel-validate') err.code = AI_ADDON_CANCEL_CODE;
          throw err;
        },
    });

    assert.equal(fsModule.existsSync(`${b13171Dir}.backup`), false, `${mode}: backup must not linger`);
    if (mode === 'success') {
      assert.equal(status.features.summary.runtimeCache.runtimeArtifact.id, b13171.id);
      assert.notEqual(status.features.summary.runtimeOutdated, true);
      assert.equal(fsModule.existsSync(path.join(b13171Dir, 'extract', 'llama-cli')), true);
      assert.equal(fsModule.existsSync(legacyDir), false);
    } else {
      assert.equal(status.features.summary.status, 'ready', mode);
      assert.equal(status.features.summary.setupComplete, true, mode);
      assert.equal(status.features.summary.runtimeCache.runtimeArtifact.id, b9173.id, mode);
      assert.equal(status.features.summary.runtimeOutdated, true, mode);
      assert.equal(fsModule.existsSync(path.join(b13171Dir, 'extract', 'llama-cli')), false, `${mode}: unvalidated runtime must not shadow legacy`);
      assert.equal(fsModule.existsSync(path.join(b13171Dir, 'partial.tmp')), true, `${mode}: prior partial dir restored from backup`);
      assert.equal(fsModule.existsSync(path.join(legacyDir, 'extract', 'llama-cli')), true, mode);
    }
  }
});

test('runtime-only Repair fails closed without downloading when model weights are corrupted or incomplete', async () => {
  const { loadManifest, saveAiAddonManifest } = require('../../src/ai-addon/manifest-store');
  const fsModule = createMemoryFs();
  const userDataDir = '/tmp/AvaNevisRuntimeOnlyConsent';
  const { catalog, legacyDir } = await installLegacyCuda12Summary(fsModule, userDataDir);
  const cuda13Dir = path.join(userDataDir, 'ai-addons', 'runtimes', 'llama-cpp', 'summary-runtime-win32-x64-cuda-13.5');
  const artifact = getSummaryArtifactForPlatform('summary-model', 'win32', 'x64', catalog);
  const modelPath = getSummaryArtifactPath(userDataDir, artifact);

  // 1. Corrupt weights on disk while manifest still reports ready: runtimeOnlyRepair must fail closed before any download.
  fsModule.writeFileSync(modelPath, 'corrupted-weights\n');
  let downloadCalls = 0;
  const progressEvents = [];
  await assert.rejects(
    () => setupSummaryModel({
      userDataDir,
      platform: 'win32',
      arch: 'x64',
      modelId: 'summary-model',
      runtimeOnlyRepair: true,
      fsModule,
      catalog,
      emitProgress: (ev) => progressEvents.push(ev),
      downloader: async () => { downloadCalls += 1; },
    }),
    (err) => err && err.code === 'SUMMARY_MODEL_DOWNLOAD_CONSENT_REQUIRED' && /Confirm Repair again to download replacement model weights/.test(err.message),
  );
  assert.equal(downloadCalls, 0, 'must not download runtime or model weights without model download consent');
  assert.equal(fsModule.existsSync(cuda13Dir), false);
  assert.equal(fsModule.existsSync(path.join(legacyDir, 'extract', 'llama-cli.exe')), true);
  const afterCorrupt = loadManifest({ userDataDir, fsModule, catalog });
  assert.equal(afterCorrupt.summaryLibrary.models['summary-model'].status, 'error');
  assert.equal(progressEvents[progressEvents.length - 1].phase, 'error');

  // 2. Partial/residual model files report remainingModelDownloadBytes > 0 and modelWeightsValid: false.
  fsModule.rmSync(modelPath, { force: true });
  fsModule.writeFileSync(`${modelPath}.download`, 'partial-bytes');
  const partialStatus = await checkAiAddonSetupStatus({ userDataDir, platform: 'win32', arch: 'x64', fsModule, catalog });
  const partialEntry = partialStatus.summaryLibrary.models.find((m) => m.modelId === 'summary-model');
  assert.equal(partialEntry.installed, true);
  assert.equal(partialEntry.modelWeightsValid, false);
  assert.equal(partialEntry.setupComplete, false);
  assert.equal(partialEntry.remainingModelDownloadBytes > 0, true);
  assert.equal(partialEntry.additionalDownloadBytes, partialEntry.remainingModelDownloadBytes + partialEntry.runtimeDownloadBytes);

  // 3. Re-running without runtimeOnlyRepair after explicit user confirmation downloads replacement weights and upgrades cleanly.
  const manifest = loadManifest({ userDataDir, fsModule, catalog });
  saveAiAddonManifest({ userDataDir, fsModule, catalog, manifest });
  const repaired = await setupSummaryModel({
    userDataDir,
    platform: 'win32',
    arch: 'x64',
    modelId: 'summary-model',
    runtimeOnlyRepair: false,
    fsModule,
    catalog,
    downloader: async ({ url, destinationPath }) => {
      downloadCalls += 1;
      fsModule.writeFileSync(destinationPath, url.endsWith('runtime13.zip') ? 'runtime archive 13\n' : 'checksum target\n');
    },
    extractor: async (_archive, extractDir) => {
      fsModule.mkdirSync(extractDir, { recursive: true });
      fsModule.writeFileSync(path.join(extractDir, 'llama-cli.exe'), 'cuda13-bin');
    },
  });
  assert.equal(downloadCalls, 2);
  assert.equal(repaired.features.summary.status, 'ready');
  assert.equal(repaired.features.summary.setupComplete, true);
  assert.notEqual(repaired.features.summary.runtimeOutdated, true);
});

test('Linux Repair evaluates CUDA 13 replacement eligibility independently of legacy CUDA 12 usability', async () => {
  const { AI_MODEL_CATALOG } = require('../../src/ai-addon-state');
  const { loadManifest, saveAiAddonManifest } = require('../../src/ai-addon/manifest-store');
  const crypto = require('node:crypto');
  const MiB = 1024 ** 2;

  const tinyPayload = (text) => {
    const buf = Buffer.from(text);
    return {
      buf,
      sizeBytes: buf.length,
      sha256: crypto.createHash('sha256').update(buf).digest('hex'),
    };
  };

  const cuda12Ready = {
    statusCode: 'ready', installed: true, deviceAvailable: true, runtimeLoadable: true,
    missingLibraries: [], matchedProfile: 'cuda12',
  };
  const cuda12Broken = {
    statusCode: 'missing', installed: false, deviceAvailable: true, runtimeLoadable: false,
    missingLibraries: ['libcublas.so.12'], matchedProfile: null,
    error: 'Managed CUDA 12 libraries are missing.',
  };
  const cuda13Ready = {
    feature: 'summary', profile: 'cuda13', statusCode: 'ready', installed: true, deviceAvailable: true,
    runtimeLoadable: true, missingLibraries: [], matchedProfile: 'cuda13',
  };
  const cuda13TooOld = {
    feature: 'summary', profile: 'cuda13', statusCode: 'driverTooOld', installed: true, deviceAvailable: true,
    runtimeLoadable: false, missingLibraries: [], matchedProfile: null,
    error: 'NVIDIA driver 570.10 is older than 580.65.06.',
  };
  const deviceMemory = { totalBytes: 12282 * MiB, availableBytes: 12000 * MiB };

  const seedLinuxLegacy = (userDataDir) => {
    const baseFs = createMemoryFs();
    const statSyncImpl = (targetPath) => {
      if (!baseFs.existsSync(targetPath)) {
        throw Object.assign(new Error(`ENOENT: ${targetPath}`), { code: 'ENOENT' });
      }
      const stat = baseFs.statSync(targetPath);
      const isDir = stat.isDirectory();
      return {
        ...stat,
        mode: isDir ? 0o040755 : 0o100644,
        isFile: () => !isDir,
        isSymbolicLink: () => false,
      };
    };
    const fsModule = {
      ...baseFs,
      statSync: statSyncImpl,
      lstatSync: statSyncImpl,
      realpathSync(targetPath) {
        if (!baseFs.existsSync(targetPath)) {
          throw Object.assign(new Error(`ENOENT: ${targetPath}`), { code: 'ENOENT' });
        }
        return path.resolve(targetPath);
      },
    };
    const catalog = structuredClone(AI_MODEL_CATALOG);
    const modelEntry = catalog.summary.models.find((m) => m.id === 'gemma-4-12b');
    const modelPayload = tinyPayload('gemma-linux-weights\n');
    modelEntry.artifact.platformArtifacts['linux-x64'].sha256 = modelPayload.sha256;
    modelEntry.artifact.platformArtifacts['linux-x64'].estimatedSizeBytes = modelPayload.sizeBytes;
    modelEntry.artifact.platformArtifacts['linux-x64'].source.lfsSha256 = modelPayload.sha256;
    modelEntry.artifact.platformArtifacts['linux-x64'].source.sizeBytes = modelPayload.sizeBytes;

    const cuda12 = catalog.summary.b12631RuntimeArtifacts['linux-x64'];
    const cuda13 = catalog.summary.currentRuntimeArtifacts['linux-x64'];
    for (const library of [...(cuda12.requiredDynamicLibraries || []), ...(cuda13.requiredDynamicLibraries || [])]) {
      if (library.source === 'nvidia-driver' || library.source === 'system') {
        fsModule.writeFileSync(path.resolve('/usr/lib', library.fileName), 'mock-system-lib');
      }
    }
    const legacyDir = path.join(userDataDir, 'ai-addons', 'runtimes', 'llama-cpp', cuda12.id);
    const cuda13Dir = path.join(userDataDir, 'ai-addons', 'runtimes', 'llama-cpp', cuda13.id);
    const legacyExtractDir = path.join(legacyDir, 'extract');
    for (const archive of cuda12.artifacts) {
      archive.requiredFiles = archive.requiredFiles.map((file) => {
        const content = tinyPayload(`tiny-${file.path}`);
        const diskPath = path.join(legacyExtractDir, ...file.path.split('/'));
        fsModule.mkdirSync(path.dirname(diskPath), { recursive: true });
        fsModule.writeFileSync(diskPath, content.buf);
        return { path: file.path, sizeBytes: content.sizeBytes, sha256: content.sha256 };
      });
    }
    const artifact = getSummaryArtifactForPlatform('gemma-4-12b', 'linux', 'x64', catalog);
    const modelPath = getSummaryArtifactPath(userDataDir, artifact);
    fsModule.mkdirSync(path.dirname(modelPath), { recursive: true });
    fsModule.writeFileSync(modelPath, modelPayload.buf);

    const manifest = loadManifest({ userDataDir, fsModule, catalog });
    manifest.summaryLibrary.defaultModelId = 'gemma-4-12b';
    manifest.summaryLibrary.models['gemma-4-12b'] = { status: 'ready', modelId: 'gemma-4-12b', artifactId: artifact.artifactId };
    manifest.features.summary = { status: 'ready', modelId: 'gemma-4-12b', artifactId: artifact.artifactId };
    saveAiAddonManifest({ userDataDir, fsModule, catalog, manifest });
    return { fsModule, catalog, cuda12, cuda13, legacyDir, cuda13Dir };
  };

  // (a) CUDA 12 ready + CUDA 13 unavailable: installed model remains usable, Repair is blocked.
  {
    const userDataDir = path.resolve('/tmp/AvaNevisLinuxCuda12Only');
    const { fsModule, catalog } = seedLinuxLegacy(userDataDir);
    const status = await checkAiAddonSetupStatus({
      userDataDir, platform: 'linux', arch: 'x64', fsModule, catalog,
      cudaStatus: cuda12Ready, summaryCudaStatus: cuda13TooOld, deviceMemory,
    });
    const entry = status.summaryLibrary.models.find((m) => m.modelId === 'gemma-4-12b');
    assert.equal(status.features.summary.status, 'ready');
    assert.equal(status.features.summary.setupComplete, true);
    assert.equal(entry.status, 'ready');
    assert.equal(entry.setupComplete, true);
    assert.equal(entry.fit.blocked, false);
    assert.equal(entry.runtimeOutdated, true);
    assert.equal(entry.repairAvailable, false);
    assert.equal(entry.repairFit.blocked, true);
    assert.match(entry.repairBlockedReason || '', /580\.65\.06|CUDA 13/);

    // Uninstalled sibling models must evaluate against CUDA 13 (blocked here), not inherit legacy CUDA 12.
    const uninstalled = status.summaryLibrary.models.find((m) => m.modelId !== 'gemma-4-12b' && !m.installed && m.tier === 'compact');
    assert.ok(uninstalled, 'expected an uninstalled compact model in catalog');
    assert.equal(uninstalled.fit.blocked, true);
    assert.match(uninstalled.fit.reason || '', /580\.65\.06|CUDA 13/);

    await assert.rejects(
      () => setupSummaryModel({
        userDataDir, platform: 'linux', arch: 'x64', modelId: 'gemma-4-12b', fsModule, catalog,
        cudaStatus: cuda12Ready, summaryCudaStatus: cuda13TooOld, deviceMemory,
      }),
      /580\.65\.06|CUDA 13/,
    );
    assert.equal(loadManifest({ userDataDir, fsModule, catalog }).summaryLibrary.models['gemma-4-12b'].status, 'ready');
  }

  // (b) CUDA 12 broken + CUDA 13 ready: installed model is unsupported as-is, Repair IS enabled and succeeds.
  {
    const { AI_ADDON_CANCEL_CODE } = require('../../src/ai-addon/progress-events');
    const userDataDir = path.resolve('/tmp/AvaNevisLinuxCuda13Only');
    const { fsModule, catalog, cuda13, legacyDir, cuda13Dir } = seedLinuxLegacy(userDataDir);
    const before = await checkAiAddonSetupStatus({
      userDataDir, platform: 'linux', arch: 'x64', fsModule, catalog,
      cudaStatus: cuda12Broken, summaryCudaStatus: cuda13Ready, deviceMemory,
    });
    const entry = before.summaryLibrary.models.find((m) => m.modelId === 'gemma-4-12b');
    assert.equal(entry.status, 'unsupported');
    assert.equal(entry.setupComplete, false);
    assert.equal(entry.fit.blocked, true);
    assert.equal(entry.runtimeOutdated, true);
    assert.equal(entry.modelWeightsValid, true);
    assert.equal(entry.remainingModelDownloadBytes, 0);
    assert.equal(entry.repairAvailable, true);
    assert.equal(entry.repairFit.blocked, false);
    assert.equal(entry.repairBlockedReason, undefined);

    // Uninstalled sibling models must evaluate against ready CUDA 13 (not blocked by broken legacy CUDA 12).
    const uninstalled = before.summaryLibrary.models.find((m) => m.modelId !== 'gemma-4-12b' && !m.installed && m.tier === 'compact');
    assert.ok(uninstalled, 'expected an uninstalled compact model in catalog');
    assert.equal(uninstalled.fit.blocked, false);

    // setupSummaryModel must pass the CUDA 13 replacement gate and begin downloading the pinned CUDA 13 runtime despite broken CUDA 12.
    const requestedUrls = [];
    await setupSummaryModel({
      userDataDir, platform: 'linux', arch: 'x64', modelId: 'gemma-4-12b', runtimeOnlyRepair: true,
      fsModule, catalog, cudaStatus: cuda12Broken, summaryCudaStatus: cuda13Ready, deviceMemory,
      downloader: async ({ url }) => {
        requestedUrls.push(url);
        const err = new Error('canceled');
        err.code = AI_ADDON_CANCEL_CODE;
        throw err;
      },
    });
    assert.deepEqual(requestedUrls, [cuda13.artifacts[0].downloadUrl]);
    assert.equal(fsModule.existsSync(cuda13Dir), false);
    assert.equal(fsModule.existsSync(path.join(legacyDir, 'extract', 'llama-b12631', 'llama-cli')), true);
  }
});

test('non-default corrupted model on legacy runtime reports invalid weights passively after Repair consent refusal', async () => {
  const { AI_MODEL_CATALOG } = require('../../src/ai-addon-state');
  const { loadManifest, saveAiAddonManifest } = require('../../src/ai-addon/manifest-store');
  const crypto = require('node:crypto');
  const tinyPayload = (text) => {
    const buf = Buffer.from(text);
    return { buf, sizeBytes: buf.length, sha256: crypto.createHash('sha256').update(buf).digest('hex') };
  };
  const baseFs = createMemoryFs();
  const statSyncImpl = (targetPath) => {
    if (!baseFs.existsSync(targetPath)) {
      throw Object.assign(new Error(`ENOENT: ${targetPath}`), { code: 'ENOENT' });
    }
    const stat = baseFs.statSync(targetPath);
    const isDir = stat.isDirectory();
    return {
      ...stat,
      dev: 1,
      nlink: 1,
      blocks: Math.ceil((stat.size || 0) / 512),
      mode: isDir ? 0o040755 : 0o100644,
      isFile: () => !isDir,
      isSymbolicLink: () => false,
    };
  };
  const fsModule = {
    ...baseFs,
    statSync: statSyncImpl,
    lstatSync: statSyncImpl,
    realpathSync(targetPath) {
      if (!baseFs.existsSync(targetPath)) {
        throw Object.assign(new Error(`ENOENT: ${targetPath}`), { code: 'ENOENT' });
      }
      return path.resolve(targetPath);
    },
  };
  const userDataDir = path.resolve('/tmp/AvaNevisNonDefaultCorruptRepair');
  const catalog = structuredClone(AI_MODEL_CATALOG);
  const defaultPayload = tinyPayload('default-valid-gguf');
  const secondaryPayload = tinyPayload('secondary-valid-gguf');

  const defaultModel = catalog.summary.models.find((m) => m.id === 'gemma-4-12b');
  defaultModel.artifact.platformArtifacts['darwin-arm64'].sha256 = defaultPayload.sha256;
  defaultModel.artifact.platformArtifacts['darwin-arm64'].estimatedSizeBytes = defaultPayload.sizeBytes;
  defaultModel.artifact.platformArtifacts['darwin-arm64'].source.lfsSha256 = defaultPayload.sha256;
  defaultModel.artifact.platformArtifacts['darwin-arm64'].source.sizeBytes = defaultPayload.sizeBytes;

  const secondaryModel = catalog.summary.models.find((m) => m.id === 'qwen3.5-9b-q4-k-m');
  secondaryModel.artifact.estimatedSizeBytes = secondaryPayload.sizeBytes;
  secondaryModel.artifact.platformArtifacts['darwin-arm64'].sha256 = secondaryPayload.sha256;
  secondaryModel.artifact.platformArtifacts['darwin-arm64'].estimatedSizeBytes = secondaryPayload.sizeBytes;
  secondaryModel.artifact.platformArtifacts['darwin-arm64'].source.lfsSha256 = secondaryPayload.sha256;
  secondaryModel.artifact.platformArtifacts['darwin-arm64'].source.sizeBytes = secondaryPayload.sizeBytes;

  // Seed legacy b12631 Metal runtime on macOS.
  const legacyRuntime = catalog.summary.b12631RuntimeArtifacts['darwin-arm64'];
  const legacyExtractDir = path.join(userDataDir, 'ai-addons', 'runtimes', 'llama-cpp', legacyRuntime.id, 'extract');
  fsModule.mkdirSync(legacyExtractDir, { recursive: true });
  fsModule.writeFileSync(path.join(legacyExtractDir, 'llama-cli'), 'legacy-mac-bin');
  fsModule.writeFileSync(path.join(legacyExtractDir, 'llama-server'), 'legacy-mac-server');

  const defaultArt = getSummaryArtifactForPlatform('gemma-4-12b', 'darwin', 'arm64', catalog);
  const secondaryArt = getSummaryArtifactForPlatform('qwen3.5-9b-q4-k-m', 'darwin', 'arm64', catalog);
  const defaultPath = getSummaryArtifactPath(userDataDir, defaultArt);
  const secondaryPath = getSummaryArtifactPath(userDataDir, secondaryArt);
  fsModule.mkdirSync(path.dirname(defaultPath), { recursive: true });
  fsModule.mkdirSync(path.dirname(secondaryPath), { recursive: true });
  fsModule.writeFileSync(defaultPath, defaultPayload.buf);
  // Write corrupted bytes (same size) for the non-default model.
  fsModule.writeFileSync(secondaryPath, Buffer.alloc(secondaryPayload.sizeBytes, 0x58));

  const manifest = loadManifest({ userDataDir, fsModule, catalog });
  manifest.summaryLibrary.defaultModelId = 'gemma-4-12b';
  manifest.summaryLibrary.models['gemma-4-12b'] = { status: 'ready', modelId: 'gemma-4-12b', artifactId: defaultArt.artifactId };
  manifest.summaryLibrary.models['qwen3.5-9b-q4-k-m'] = { status: 'ready', modelId: 'qwen3.5-9b-q4-k-m', artifactId: secondaryArt.artifactId };
  manifest.features.summary = { status: 'ready', modelId: 'gemma-4-12b', artifactId: defaultArt.artifactId };
  saveAiAddonManifest({ userDataDir, fsModule, catalog, manifest });

  const deviceMemory = { totalMemoryBytes: 32 * 1024 ** 3, availableMemoryBytes: 24 * 1024 ** 3, memoryType: 'unified memory' };

  // First runtime-only Repair attempt on the non-default model must fail closed and persist error state.
  await assert.rejects(
    () => setupSummaryModel({
      userDataDir, platform: 'darwin', arch: 'arm64', modelId: 'qwen3.5-9b-q4-k-m', runtimeOnlyRepair: true,
      fsModule, catalog, deviceMemory,
    }),
    (err) => err && err.code === 'SUMMARY_MODEL_DOWNLOAD_CONSENT_REQUIRED',
  );

  // Passive status refresh (verifyChecksums: false) must NOT report modelWeightsValid: true or 0 B remaining.
  const after = await checkAiAddonSetupStatus({
    userDataDir, platform: 'darwin', arch: 'arm64', verifyChecksums: false, fsModule, catalog, deviceMemory,
  });
  const secondaryStatus = after.summaryLibrary.models.find((m) => m.modelId === 'qwen3.5-9b-q4-k-m');
  assert.equal(secondaryStatus.status, 'error');
  assert.equal(secondaryStatus.modelWeightsValid, false);
  assert.equal(secondaryStatus.remainingModelDownloadBytes, secondaryPayload.sizeBytes);
});

test('multi-shard model with checksum-mismatched shard reports full remaining download and storage requirement', async () => {
  const { AI_MODEL_CATALOG } = require('../../src/ai-addon-state');
  const { loadManifest, saveAiAddonManifest } = require('../../src/ai-addon/manifest-store');
  const crypto = require('node:crypto');
  const tinyPayload = (text) => {
    const buf = Buffer.from(text);
    return { buf, sizeBytes: buf.length, sha256: crypto.createHash('sha256').update(buf).digest('hex') };
  };
  const baseFs = createMemoryFs();
  const statSyncImpl = (targetPath) => {
    if (!baseFs.existsSync(targetPath)) {
      throw Object.assign(new Error(`ENOENT: ${targetPath}`), { code: 'ENOENT' });
    }
    const stat = baseFs.statSync(targetPath);
    const isDir = stat.isDirectory();
    return {
      ...stat,
      dev: 1,
      nlink: 1,
      blocks: Math.ceil((stat.size || 0) / 512),
      mode: isDir ? 0o040755 : 0o100644,
      isFile: () => !isDir,
      isSymbolicLink: () => false,
    };
  };
  const fsModule = {
    ...baseFs,
    statSync: statSyncImpl,
    lstatSync: statSyncImpl,
    statfsSync: () => ({ bavail: 1024 * 1024, bsize: 4096 }),
    realpathSync(targetPath) {
      if (!baseFs.existsSync(targetPath)) {
        throw Object.assign(new Error(`ENOENT: ${targetPath}`), { code: 'ENOENT' });
      }
      return path.resolve(targetPath);
    },
  };
  const userDataDir = path.resolve('/tmp/AvaNevisMultiShardMismatch');
  const catalog = structuredClone(AI_MODEL_CATALOG);
  const qwen4 = catalog.summary.models.find((m) => m.id === 'qwen4-35b-a3b');
  assert.ok(qwen4, 'expected qwen4-35b-a3b in catalog');
  const art = qwen4.artifact.platformArtifacts['darwin-arm64'];
  assert.ok(Array.isArray(art.files) && art.files.length >= 2, 'expected multi-shard files on qwen4-35b-a3b');

  const shardPayloads = art.files.map((_, idx) => tinyPayload(`qwen4-shard-${idx}-valid`));
  let totalBytes = 0;
  art.files.forEach((file, idx) => {
    file.sha256 = shardPayloads[idx].sha256;
    file.sizeBytes = shardPayloads[idx].sizeBytes;
    totalBytes += shardPayloads[idx].sizeBytes;
  });
  art.sha256 = shardPayloads[0].sha256;
  if (art.source) {
    art.source.lfsSha256 = shardPayloads[0].sha256;
    art.source.sizeBytes = totalBytes;
    if (Array.isArray(art.source.files)) {
      art.source.files.forEach((file, idx) => {
        file.sha256 = shardPayloads[idx].sha256;
        file.sizeBytes = shardPayloads[idx].sizeBytes;
      });
    }
  }
  qwen4.artifact.estimatedSizeBytes = totalBytes;
  art.estimatedSizeBytes = totalBytes;

  // Write valid shard 0 and same-size corrupted shard 1 on disk.
  const artifact = getSummaryArtifactForPlatform('qwen4-35b-a3b', 'darwin', 'arm64', catalog);
  const shardPaths = artifact.files.map((f) => path.join(userDataDir, 'ai-addons', 'models', 'summary', 'qwen4-35b-a3b', f.fileName));
  fsModule.mkdirSync(path.dirname(shardPaths[0]), { recursive: true });
  fsModule.writeFileSync(shardPaths[0], shardPayloads[0].buf);
  fsModule.writeFileSync(shardPaths[1], Buffer.alloc(shardPayloads[1].sizeBytes, 0x42));

  const manifest = loadManifest({ userDataDir, fsModule, catalog });
  manifest.summaryLibrary.models['qwen4-35b-a3b'] = {
    status: 'error',
    modelId: 'qwen4-35b-a3b',
    artifactId: artifact.artifactId,
    error: 'Summary model artifact checksum does not match the pinned checksum.',
  };
  saveAiAddonManifest({ userDataDir, fsModule, catalog, manifest });

  const deviceMemory = { totalMemoryBytes: 64 * 1024 ** 3, availableMemoryBytes: 48 * 1024 ** 3, memoryType: 'unified memory' };
  const status = await checkAiAddonSetupStatus({
    userDataDir, platform: 'darwin', arch: 'arm64', verifyChecksums: false, fsModule, catalog, deviceMemory,
  });
  const entry = status.summaryLibrary.models.find((m) => m.modelId === 'qwen4-35b-a3b');
  assert.equal(entry.modelWeightsValid, false);
  assert.equal(entry.remainingModelDownloadBytes, totalBytes);
  assert.ok(entry.storageFit && entry.storageFit.requiredBytes >= totalBytes);
});
