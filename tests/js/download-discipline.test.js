'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const { EventEmitter } = require('events');
const fs = require('fs');
const https = require('https');
const os = require('os');
const path = require('path');
const { PassThrough } = require('stream');

const { ROOT, readUtf8 } = require('./source-scan-helpers');
const {
  createAiAddonProgressEvent,
  createTransferSpeedTracker,
  formatBytesShort,
  formatDurationShort,
  formatTransferProgress,
} = require('../../src/ai-addon/progress-events');
const {
  assertEnoughDiskSpace,
  checkFreeDiskSpace,
  downloadFile,
  getDownloadMetaPath,
} = require('../../src/ai-addon/download-helpers');
const {
  estimateParakeetRequiredDiskBytes,
  setupParakeet,
} = require('../../src/main/parakeet-setup');
const { createTranscriptionService } = require('../../src/main/transcription-service');

function sha256Hex(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function makeTempDir(t, prefix = 'avanevis-dl-discipline-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// ---------------------------------------------------------------------------
// 1. Speed tracker, formatters, and progress event sanitization
// ---------------------------------------------------------------------------

test('createTransferSpeedTracker smooths speed with EMA, computes ETA, and ignores resume offset', () => {
  let nowMs = 10_000;
  const tracker = createTransferSpeedTracker({
    now: () => nowMs,
    alpha: 0.25,
    minSampleMs: 150,
    initialBytes: 5_000_000,
  });

  // First update establishes baseline at the resumed offset (no speed spike).
  const first = tracker.update(5_000_000, 10_000_000);
  assert.equal(first.speedBytesPerSec, null);
  assert.equal(first.etaSeconds, null);

  // 1 second later, 1 MB of *new* bytes downloaded -> 1 MB/s, 4 MB left -> 4s ETA.
  nowMs += 1000;
  const second = tracker.update(6_000_000, 10_000_000);
  assert.equal(second.speedBytesPerSec, 1_000_000);
  assert.equal(second.etaSeconds, 4);

  // Next second, 2 MB downloaded -> EMA = 0.25 * 2_000_000 + 0.75 * 1_000_000 = 1_250_000 B/s.
  // Remaining = 2_000_000 B -> ceil(2_000_000 / 1_250_000) = 2s.
  nowMs += 1000;
  const third = tracker.update(8_000_000, 10_000_000);
  assert.equal(third.speedBytesPerSec, 1_250_000);
  assert.equal(third.etaSeconds, 2);

  // Rollback (e.g. Range 200 restart) resets smoothed speed cleanly.
  nowMs += 500;
  const rollback = tracker.update(0, 10_000_000);
  assert.equal(rollback.speedBytesPerSec, null);
  assert.equal(rollback.etaSeconds, null);
});

test('createAiAddonProgressEvent preserves finite non-negative speedBytesPerSec and etaSeconds while stripping sensitive keys', () => {
  const event = createAiAddonProgressEvent({
    feature: 'summary',
    phase: 'downloading',
    message: 'Downloading model with token hf_secret12345',
    downloadedBytes: 500,
    totalBytes: 1000,
    speedBytesPerSec: 1024.6,
    etaSeconds: 12.2,
    token: 'should-be-stripped',
    hfToken: 'should-be-stripped',
  });

  assert.equal(event.speedBytesPerSec, 1025);
  assert.equal(event.etaSeconds, 12);
  assert.equal('token' in event, false);
  assert.equal('hfToken' in event, false);
  assert.ok(!event.message.includes('hf_secret12345'));

  const invalid = createAiAddonProgressEvent({
    feature: 'summary',
    phase: 'downloading',
    message: 'test',
    speedBytesPerSec: -5,
    etaSeconds: Number.NaN,
  });
  assert.equal('speedBytesPerSec' in invalid, false);
  assert.equal('etaSeconds' in invalid, false);
});

test('transfer progress formatting helpers format bytes, durations, and combined strings', () => {
  assert.equal(formatBytesShort(512), '512 B');
  assert.equal(formatBytesShort(1536), '1.50 KB');
  assert.equal(formatBytesShort(25 * 1024 * 1024), '25.0 MB');
  assert.equal(formatDurationShort(0.2), '<1s');
  assert.equal(formatDurationShort(42), '42s');
  assert.equal(formatDurationShort(95), '1m 35s');
  assert.equal(formatDurationShort(3665), '1h 01m');
  assert.equal(
    formatTransferProgress({
      downloadedBytes: 10 * 1024 * 1024,
      totalBytes: 100 * 1024 * 1024,
      speedBytesPerSec: 5 * 1024 * 1024,
      etaSeconds: 18,
    }),
    '10.0 MB / 100 MB · 5.00 MB/s · 18s left',
  );
});

// ---------------------------------------------------------------------------
// 2. Disk-space checks (statfsSync parent walk-up, bfree fallback, graceful errors)
// ---------------------------------------------------------------------------

test('checkFreeDiskSpace walks up to nearest existing parent and fails closed with Free X.XX GB and retry', (t) => {
  const dir = makeTempDir(t);
  const nestedTarget = path.join(dir, 'does', 'not', 'exist', 'yet');
  const queriedPaths = [];
  const fakeFs = {
    existsSync: (p) => fs.existsSync(p),
    statfsSync: (p) => {
      queriedPaths.push(p);
      return { bavail: 500_000_000, bsize: 1 }; // 0.50 GB free
    },
  };

  assert.throws(
    () => assertEnoughDiskSpace({
      targetPath: nestedTarget,
      requiredBytes: 2_000_000_000, // 2.00 GB needed -> 1.50 GB shortfall
      label: 'the test download',
      fsModule: fakeFs,
    }),
    (err) => {
      assert.equal(err.code, 'INSUFFICIENT_DISK_SPACE');
      assert.match(err.message, /Free 1\.50 GB and retry\./);
      return true;
    },
  );
  assert.equal(queriedPaths[0], dir);
});

test('checkFreeDiskSpace falls back to bfree and handles ENOSYS/unavailable statfsSync gracefully', (t) => {
  const dir = makeTempDir(t);
  const bfreeRes = checkFreeDiskSpace({
    targetPath: dir,
    requiredBytes: 1000,
    fsModule: {
      existsSync: () => true,
      statfsSync: () => ({ bfree: 200, bsize: 1 }),
    },
  });
  assert.equal(bfreeRes.ok, false);
  assert.equal(bfreeRes.availableBytes, 200);

  const enosysRes = checkFreeDiskSpace({
    targetPath: dir,
    requiredBytes: 1000,
    fsModule: {
      existsSync: () => true,
      statfsSync: () => {
        const err = new Error('not supported');
        err.code = 'ENOSYS';
        throw err;
      },
    },
  });
  assert.equal(enosysRes.ok, true);
  assert.equal(enosysRes.checked, false);

  const missingFnRes = checkFreeDiskSpace({
    targetPath: dir,
    requiredBytes: 1000,
    fsModule: { existsSync: () => true },
  });
  assert.equal(missingFnRes.ok, true);
  assert.equal(missingFnRes.checked, false);
});

// ---------------------------------------------------------------------------
// 3. downloadFile HTTP Range + If-Range resumability, 200 restart, 416, SHA-256, Cancel
// ---------------------------------------------------------------------------

test('downloadFile preserves partial on network drop with ETag and resumes via Range + If-Range 206 with full SHA-256', async (t) => {
  const dir = makeTempDir(t);
  const dest = path.join(dir, 'model.bin.download');
  const fullPayload = Buffer.from('0123456789abcdefghij'); // 20 bytes
  const expectedSha = sha256Hex(fullPayload);
  const url = 'https://huggingface.co/owner/repo/resolve/main/model.bin';
  const requests = [];

  // Attempt 1: 200 OK with ETag, drops after 10 bytes.
  t.mock.method(https, 'get', (reqUrl, options, callback) => {
    const cb = typeof options === 'function' ? options : callback;
    const headers = typeof options === 'function' ? undefined : options?.headers;
    requests.push({ href: reqUrl.href, headers });

    const res = new PassThrough();
    if (requests.length === 1) {
      res.statusCode = 200;
      res.headers = { 'content-length': String(fullPayload.length), etag: '"v1-etag"' };
      process.nextTick(() => {
        cb(res);
        res.write(fullPayload.subarray(0, 10));
        setImmediate(() => res.destroy(new Error('network reset')));
      });
    } else {
      res.statusCode = 206;
      res.headers = {
        'content-length': '10',
        'content-range': `bytes 10-19/${fullPayload.length}`,
        etag: '"v1-etag"',
      };
      process.nextTick(() => {
        cb(res);
        res.end(fullPayload.subarray(10));
      });
    }
    return { setTimeout() {}, on() {}, destroy() {} };
  });

  await assert.rejects(
    () => downloadFile({
      url,
      destinationPath: dest,
      expectedSizeBytes: fullPayload.length,
      expectedSha256: expectedSha,
    }),
    (error) => {
      assert.equal(error.message, 'Download failed: the connection was interrupted. Check your connection and try again.');
      assert.equal(error.cause.message, 'network reset');
      return true;
    },
  );

  // Partial file and metadata sidecar must be preserved after network drop.
  assert.equal(fs.existsSync(dest), true);
  assert.equal(fs.readFileSync(dest).length, 10);
  assert.equal(fs.existsSync(getDownloadMetaPath(dest)), true);

  // Attempt 2: resumes with Range + If-Range and finishes cleanly.
  await downloadFile({
    url,
    destinationPath: dest,
    expectedSizeBytes: fullPayload.length,
    expectedSha256: expectedSha,
  });

  assert.equal(requests.length, 2);
  assert.equal(requests[1].headers.Range, 'bytes=10-');
  assert.equal(requests[1].headers['If-Range'], '"v1-etag"');
  assert.deepEqual(fs.readFileSync(dest), fullPayload);
  assert.equal(fs.existsSync(getDownloadMetaPath(dest)), false);
});

test('downloadFile restarts cleanly from byte 0 on HTTP 200 when If-Range fails', async (t) => {
  const dir = makeTempDir(t);
  const dest = path.join(dir, 'artifact.bin.download');
  const newPayload = Buffer.from('NEW_VERSION_PAYLOAD_BYTES');
  const url = 'https://huggingface.co/owner/repo/resolve/main/artifact.bin';

  fs.writeFileSync(dest, Buffer.from('OLD_PARTIAL'));
  fs.writeFileSync(getDownloadMetaPath(dest), JSON.stringify({
    url,
    etag: '"old-etag"',
    totalBytes: 100,
  }));

  let seenHeaders = null;
  t.mock.method(https, 'get', (_reqUrl, options, callback) => {
    const cb = typeof options === 'function' ? options : callback;
    seenHeaders = typeof options === 'function' ? undefined : options?.headers;
    const res = new PassThrough();
    res.statusCode = 200;
    res.headers = { 'content-length': String(newPayload.length), etag: '"new-etag"' };
    process.nextTick(() => {
      cb(res);
      res.end(newPayload);
    });
    return { setTimeout() {}, on() {}, destroy() {} };
  });

  await downloadFile({
    url,
    destinationPath: dest,
    expectedSizeBytes: newPayload.length,
    expectedSha256: sha256Hex(newPayload),
  });

  assert.equal(seenHeaders.Range, 'bytes=11-');
  assert.equal(seenHeaders['If-Range'], '"old-etag"');
  assert.deepEqual(fs.readFileSync(dest), newPayload);
  assert.equal(fs.existsSync(getDownloadMetaPath(dest)), false);
});

test('downloadFile handles HTTP 416 already-complete file via SHA-256 verification and restarts on mismatched 416', async (t) => {
  const dir = makeTempDir(t);
  const url = 'https://huggingface.co/owner/repo/resolve/main/complete.bin';
  const payload = Buffer.from('COMPLETE_ALREADY');
  const expectedSha = sha256Hex(payload);

  // Case A: 416 bytes */16 matches existing size -> verify SHA-256 and succeed.
  const destA = path.join(dir, 'completeA.download');
  fs.writeFileSync(destA, payload);
  fs.writeFileSync(getDownloadMetaPath(destA), JSON.stringify({
    url,
    etag: '"etag-a"',
    totalBytes: payload.length,
  }));

  t.mock.method(https, 'get', (_reqUrl, options, callback) => {
    const cb = typeof options === 'function' ? options : callback;
    const res = new PassThrough();
    res.statusCode = 416;
    res.headers = { 'content-range': `bytes */${payload.length}` };
    process.nextTick(() => {
      cb(res);
      res.end();
    });
    return { setTimeout() {}, on() {}, destroy() {} };
  });

  await downloadFile({
    url,
    destinationPath: destA,
    expectedSizeBytes: payload.length,
    expectedSha256: expectedSha,
  });
  assert.deepEqual(fs.readFileSync(destA), payload);
  assert.equal(fs.existsSync(getDownloadMetaPath(destA)), false);

  // Case B: 416 with mismatched range -> deletes partial and cleanly restarts from byte 0.
  const destB = path.join(dir, 'completeB.download');
  fs.writeFileSync(destB, Buffer.from('TOO_BIG_STALE_PARTIAL_BYTES'));
  fs.writeFileSync(getDownloadMetaPath(destB), JSON.stringify({
    url,
    etag: '"etag-b"',
    totalBytes: 99,
  }));

  let callCount = 0;
  t.mock.method(https, 'get', (_reqUrl, options, callback) => {
    callCount += 1;
    const cb = typeof options === 'function' ? options : callback;
    const res = new PassThrough();
    if (callCount === 1) {
      res.statusCode = 416;
      res.headers = { 'content-range': `bytes */${payload.length}` };
      process.nextTick(() => {
        cb(res);
        res.end();
      });
    } else {
      res.statusCode = 200;
      res.headers = { 'content-length': String(payload.length), etag: '"etag-b2"' };
      process.nextTick(() => {
        cb(res);
        res.end(payload);
      });
    }
    return { setTimeout() {}, on() {}, destroy() {} };
  });

  await downloadFile({
    url,
    destinationPath: destB,
    expectedSizeBytes: payload.length,
    expectedSha256: expectedSha,
  });
  assert.equal(callCount, 2);
  assert.deepEqual(fs.readFileSync(destB), payload);
});

test('downloadFile fails closed and deletes partial + meta on SHA-256 mismatch', async (t) => {
  const dir = makeTempDir(t);
  const dest = path.join(dir, 'corrupt.download');
  const url = 'https://huggingface.co/owner/repo/resolve/main/corrupt.bin';

  t.mock.method(https, 'get', (_reqUrl, options, callback) => {
    const cb = typeof options === 'function' ? options : callback;
    const res = new PassThrough();
    res.statusCode = 200;
    res.headers = { 'content-length': '7', etag: '"etag-corrupt"' };
    process.nextTick(() => {
      cb(res);
      res.end(Buffer.from('corrupt'));
    });
    return { setTimeout() {}, on() {}, destroy() {} };
  });

  await assert.rejects(
    () => downloadFile({
      url,
      destinationPath: dest,
      expectedSizeBytes: 7,
      expectedSha256: '0'.repeat(64),
    }),
    (err) => err.code === 'CHECKSUM_MISMATCH',
  );
  assert.equal(fs.existsSync(dest), false);
  assert.equal(fs.existsSync(getDownloadMetaPath(dest)), false);
});

test('downloadFile explicit Cancel deletes partial + meta even with ETag and never disturbs prior Ready file', async (t) => {
  const dir = makeTempDir(t);
  const readyFile = path.join(dir, 'model.bin');
  const partialFile = `${readyFile}.download`;
  fs.writeFileSync(readyFile, 'PRIOR_READY_MODEL');

  const controller = new AbortController();
  const url = 'https://huggingface.co/owner/repo/resolve/main/model.bin';

  t.mock.method(https, 'get', (_reqUrl, options, callback) => {
    const cb = typeof options === 'function' ? options : callback;
    const res = new PassThrough();
    res.statusCode = 200;
    res.headers = { 'content-length': '100', etag: '"etag-cancel"' };
    process.nextTick(() => {
      cb(res);
      res.write(Buffer.from('PARTIAL_DATA'));
      setImmediate(() => controller.abort());
    });
    return { setTimeout() {}, on() {}, destroy() {} };
  });

  await assert.rejects(
    () => downloadFile({
      url,
      destinationPath: partialFile,
      expectedSizeBytes: 100,
      cancelSignal: controller.signal,
    }),
    /cancelled/i,
  );

  assert.equal(fs.existsSync(partialFile), false);
  assert.equal(fs.existsSync(getDownloadMetaPath(partialFile)), false);
  assert.equal(fs.readFileSync(readyFile, 'utf8'), 'PRIOR_READY_MODEL');
});

// ---------------------------------------------------------------------------
// 4. Parakeet & Whisper statfsSync low-space fail-closed
// ---------------------------------------------------------------------------

test('setupParakeet fails closed before download with Free X.XX GB and retry when disk space is insufficient', async (t) => {
  const dir = makeTempDir(t);
  const fakeLock = {
    lockDigest: 'a'.repeat(64),
    python: '3.14.0',
    model: {
      repository: 'org/parakeet',
      revision: 'rev1',
      files: [{ path: 'model.onnx', sha256: 'b'.repeat(64), sizeBytes: 1_000_000_000 }],
    },
    vad: {
      repository: 'org/vad',
      revision: 'v1',
      files: [{ path: 'vad.onnx', sha256: 'c'.repeat(64), sizeBytes: 50_000_000 }],
    },
    wheels: [],
  };

  let downloaderCalled = false;
  const lowSpaceFs = {
    ...fs,
    statfsSync: () => ({ bavail: 100_000_000, bsize: 1 }), // 0.10 GB free
  };

  const expectedRequired = estimateParakeetRequiredDiskBytes(fakeLock, { allowsRuntimeCodeDownload: true });
  assert.ok(expectedRequired > 1_050_000_000);

  await assert.rejects(
    () => setupParakeet({
      userDataDir: dir,
      operationId: 'op-low-space',
      platform: 'win32',
      arch: 'x64',
      lock: fakeLock,
      adapterId: 'parakeet-win32-x64',
      device: 'cuda',
      fsModule: lowSpaceFs,
      downloader: async () => {
        downloaderCalled = true;
      },
    }),
    (err) => {
      assert.equal(err.code, 'INSUFFICIENT_DISK_SPACE');
      assert.match(err.message, /Not enough free disk space for the Parakeet download and setup\. Free \d+\.\d{2} GB and retry\./);
      return true;
    },
  );
  assert.equal(downloaderCalled, false);
});

test('no Whisper model download IPC is registered (H-3)', (t) => {
  const dir = makeTempDir(t);
  const handlers = new Map();
  let pythonSpawned = false;

  const lowSpaceFs = {
    ...fs,
    statfsSync: () => ({ bavail: 50_000_000, bsize: 1 }),
  };

  const service = createTranscriptionService({
    app: { getPath: () => dir },
    path,
    fs: lowSpaceFs,
    os: { homedir: () => dir },
    pythonConfig: { backendPath: path.join(ROOT, 'backend') },
    spawnTrackedPython: () => {
      pythonSpawned = true;
      throw new Error('should not spawn');
    },
    getBackendModuleArgs: () => [],
    enqueueAiComputeAction: (fn) => fn(),
    getCachedCudaStatus: () => ({ available: false }),
    buildCudaRuntimeEnv: (extra) => ({ ...extra }),
    getAiAddonRuntimeOptions: () => ({}),
    collectPythonProcessOutput: async () => ({}),
    sendToRenderer: () => {},
    appendSpawnLogBuffer: () => '',
    appendSpawnJsonStdout: () => '',
    assertTrustedRendererSender: () => {},
    getRecordingsDir: () => dir,
    assertSafeExistingRecordingAudioPath: (p) => p,
    assertSafeExistingSegmentsPath: (p) => p,
    assertSafeExistingTranscriptPath: (p) => p,
    terminateProcessBestEffort: () => {},
    summarizeDiarizationError: (e) => String(e),
    sanitizeTranscriptionError: (e) => String(e),
    buildTranscriptionPlaceholderMarkdown: () => '',
  });

  service.registerIpc({
    handle: (channel, fn) => handlers.set(channel, fn),
  });

  for (const channel of ['download-model', 'cancel-download-model', 'check-model-downloaded']) {
    assert.equal(handlers.has(channel), false, `${channel} must not be registered`);
  }
  assert.equal(pythonSpawned, false);
});

// ---------------------------------------------------------------------------
// 5. Zero background/silent weight pulls on startup
// ---------------------------------------------------------------------------

test('main.js startup (app.whenReady) and transcription service init trigger zero silent model weight downloads', () => {
  const mainSource = readUtf8(path.join(ROOT, 'src/main.js')).replace(/\r\n/g, '\n');
  const readyStart = mainSource.indexOf('app.whenReady().then(async () => {');
  assert.notEqual(readyStart, -1, 'app.whenReady() block must exist in src/main.js');
  const readyEnd = mainSource.indexOf('\n});\n\n// Don\'t quit when all windows are closed', readyStart);
  assert.notEqual(readyEnd, -1, 'app.whenReady() closing boundary must exist');
  const whenReadyBody = mainSource.slice(readyStart, readyEnd);

  // Startup must never invoke any weight download or model setup directly.
  for (const forbidden of [
    'downloadFile(',
    'downloadHuggingFaceSummaryArtifact(',
    'setupSummaryModel(',
    'setupDiarizationAddon(',
    'setupParakeet(',
    '--preload',
  ]) {
    assert.equal(
      whenReadyBody.includes(forbidden),
      false,
      `src/main.js app.whenReady() must not call ${forbidden} on startup`,
    );
  }

  // Initializing transcription service and registering IPC handlers must not spawn Python or download anything.
  let spawnCalls = 0;
  const service = createTranscriptionService({
    app: { getPath: () => os.tmpdir() },
    path,
    fs,
    os,
    pythonConfig: { backendPath: path.join(ROOT, 'backend') },
    spawnTrackedPython: () => {
      spawnCalls += 1;
      throw new Error('unexpected startup spawn');
    },
    getBackendModuleArgs: () => [],
    enqueueAiComputeAction: (fn) => fn(),
    getCachedCudaStatus: () => ({ available: false }),
    buildCudaRuntimeEnv: (extra) => ({ ...extra }),
    getAiAddonRuntimeOptions: () => ({}),
    collectPythonProcessOutput: async () => ({}),
    sendToRenderer: () => {},
    appendSpawnLogBuffer: () => '',
    appendSpawnJsonStdout: () => '',
    assertTrustedRendererSender: () => {},
    getRecordingsDir: () => os.tmpdir(),
    assertSafeExistingRecordingAudioPath: (p) => p,
    assertSafeExistingSegmentsPath: (p) => p,
    assertSafeExistingTranscriptPath: (p) => p,
    terminateProcessBestEffort: () => {},
    summarizeDiarizationError: (e) => String(e),
    sanitizeTranscriptionError: (e) => String(e),
    buildTranscriptionPlaceholderMarkdown: () => '',
    formatDurationForTranscript: () => '0:00',
  });
  service.registerIpc({ handle: () => {} });
  assert.equal(spawnCalls, 0);
});

// ---------------------------------------------------------------------------
// 6. Adversarial review regression tests
// ---------------------------------------------------------------------------

test('checkFreeDiskSpace treats bsize === 0 as unchecked and never formats 0.00 GB for small shortfalls', () => {
  const zeroBlockSize = checkFreeDiskSpace({
    targetPath: os.tmpdir(),
    requiredBytes: 1_000_000_000,
    fsModule: { existsSync: () => true, statfsSync: () => ({ bavail: 100, bsize: 0 }) },
  });
  assert.equal(zeroBlockSize.ok, true);
  assert.equal(zeroBlockSize.checked, false);

  const tinyShortfall = checkFreeDiskSpace({
    targetPath: os.tmpdir(),
    requiredBytes: 1_000_000_000,
    fsModule: { existsSync: () => true, statfsSync: () => ({ bavail: 999_000_000, bsize: 1 }) },
  });
  assert.equal(tinyShortfall.ok, false);
  assert.equal(tinyShortfall.shortfallGb, '0.01');
  // Freeing exactly what is named must be enough.
  for (const [shortfall, text] of [[1_000_000_000, '1.00'], [1_004_000_000, '1.01'], [2_344_900_000, '2.35'], [1_100_000_000, '1.10']]) {
    const { shortfallGb } = checkFreeDiskSpace({
      targetPath: os.tmpdir(),
      requiredBytes: shortfall + 500,
      fsModule: { ...fs, statfsSync: () => ({ bavail: 500, bsize: 1 }) },
    });
    assert.equal(shortfallGb, text);
    assert.ok(Number(shortfallGb) * 1e9 >= shortfall);
  }
});

test('downloadFile skips weak ETags in If-Range and rejects premature EOF while preserving partial', async (t) => {
  const dir = makeTempDir(t);
  const dest = path.join(dir, 'weak-etag.bin.download');
  const fullPayload = Buffer.from('0123456789abcdefghij');
  fs.writeFileSync(dest, fullPayload.subarray(0, 5));
  fs.writeFileSync(`${dest}.meta.json`, JSON.stringify({
    url: 'https://huggingface.co/test/weak-etag.bin',
    etag: 'W/"weak-v1"',
    lastModified: null,
    totalBytes: fullPayload.length,
  }));

  const seenHeaders = [];
  const origGet = https.get;
  https.get = (_url, options, callback) => {
    const cb = typeof options === 'function' ? options : callback;
    const headers = typeof options === 'object' ? (options.headers || {}) : {};
    seenHeaders.push(headers);
    const req = new EventEmitter();
    req.setTimeout = () => {};
    req.destroy = () => {};
    process.nextTick(() => {
      const res = new PassThrough();
      res.statusCode = 200;
      res.headers = {
        'content-length': String(fullPayload.length),
        etag: '"strong-v2"',
      };
      cb(res);
      // End prematurely after only 8 of 20 bytes
      res.write(fullPayload.subarray(0, 8));
      res.end();
    });
    return req;
  };
  t.after(() => { https.get = origGet; });

  await assert.rejects(
    () => downloadFile({
      url: 'https://huggingface.co/test/weak-etag.bin',
      destinationPath: dest,
      expectedSizeBytes: fullPayload.length,
    }),
    (error) => {
      assert.match(error.message, /^Download failed: the connection was interrupted\./);
      assert.match(error.cause.message, /ended prematurely: 8 of 20 bytes/);
      return true;
    },
  );
  // Weak ETag must NOT have been sent in If-Range
  assert.equal(seenHeaders.length, 1);
  assert.equal(seenHeaders[0]['If-Range'], undefined);
  assert.equal(seenHeaders[0].Range, undefined);
  // Partial file with strong ETag from response is preserved for resume
  assert.equal(fs.existsSync(dest), true);
  assert.equal(fs.statSync(dest).size, 8);
  assert.equal(fs.existsSync(`${dest}.meta.json`), true);
});

test('downloadFile never resumes a partial whose sidecar has no recorded source URL', async (t) => {
  const dir = makeTempDir(t);
  const dest = path.join(dir, 'no-url.bin.download');
  const fullPayload = Buffer.from('0123456789abcdefghij');
  fs.writeFileSync(dest, Buffer.from('XXXXX'));
  fs.writeFileSync(`${dest}.meta.json`, JSON.stringify({
    url: '',
    etag: '"strong-v1"',
    lastModified: null,
    totalBytes: fullPayload.length,
  }));

  const seenHeaders = [];
  const origGet = https.get;
  https.get = (_url, options, callback) => {
    const cb = typeof options === 'function' ? options : callback;
    seenHeaders.push(typeof options === 'object' ? (options.headers || {}) : {});
    const req = new EventEmitter();
    req.setTimeout = () => {};
    req.destroy = () => {};
    process.nextTick(() => {
      const res = new PassThrough();
      res.statusCode = 200;
      res.headers = { 'content-length': String(fullPayload.length), etag: '"strong-v1"' };
      cb(res);
      res.end(fullPayload);
    });
    return req;
  };
  t.after(() => { https.get = origGet; });

  await downloadFile({
    url: 'https://huggingface.co/test/no-url.bin',
    destinationPath: dest,
    expectedSizeBytes: fullPayload.length,
  });
  assert.equal(seenHeaders.length, 1);
  assert.equal(seenHeaders[0].Range, undefined, 'Must not send a Range request for an unattributed partial');
  assert.equal(seenHeaders[0]['If-Range'], undefined);
  assert.deepEqual(fs.readFileSync(dest), fullPayload);
});

test('downloadFile reports the pinned hash it fully verified, and nothing when no pin was given', async (t) => {
  const { downloadResultVerifiedSha256 } = require('../../src/ai-addon/download-helpers');
  const dir = makeTempDir(t);
  const payload = Buffer.from('verified-payload-bytes');
  const pin = crypto.createHash('sha256').update(payload).digest('hex');

  const origGet = https.get;
  https.get = (_url, options, callback) => {
    const cb = typeof options === 'function' ? options : callback;
    const req = new EventEmitter();
    req.setTimeout = () => {};
    req.destroy = () => {};
    process.nextTick(() => {
      const res = new PassThrough();
      res.statusCode = 200;
      res.headers = { 'content-length': String(payload.length) };
      cb(res);
      res.end(payload);
    });
    return req;
  };
  t.after(() => { https.get = origGet; });

  const pinned = await downloadFile({
    url: 'https://huggingface.co/test/verified.bin',
    destinationPath: path.join(dir, 'a.bin'),
    expectedSizeBytes: payload.length,
    expectedSha256: pin.toUpperCase(),
  });
  assert.deepEqual(pinned, { verifiedSha256: pin });
  assert.equal(downloadResultVerifiedSha256(pinned, pin), true);

  const unpinned = await downloadFile({
    url: 'https://huggingface.co/test/verified.bin',
    destinationPath: path.join(dir, 'b.bin'),
    expectedSizeBytes: payload.length,
  });
  assert.equal(unpinned, undefined);
  assert.equal(downloadResultVerifiedSha256(unpinned, pin), false);

  // Anything other than an exact match against the caller's pin forces the caller's own hash.
  assert.equal(downloadResultVerifiedSha256({ verifiedSha256: 'f'.repeat(64) }, pin), false);
  assert.equal(downloadResultVerifiedSha256({ verifiedSha256: pin }, ''), false);
  assert.equal(downloadResultVerifiedSha256({ finalUrl: 'https://huggingface.co/x' }, pin), false);
});

test('transcription service busy gate reports in-flight Parakeet setup (and never throws)', async () => {
  let releaseSetup;
  const handlers = new Map();
  const service = createTranscriptionService({
    app: { getPath: () => os.tmpdir() },
    path,
    fs,
    os,
    pythonConfig: { backendPath: path.join(ROOT, 'backend') },
    spawnTrackedPython: () => { throw new Error('unexpected spawn'); },
    getBackendModuleArgs: () => [],
    enqueueAiComputeAction: (fn) => fn(),
    getCachedCudaStatus: () => ({ available: false }),
    buildCudaRuntimeEnv: (extra) => ({ ...extra }),
    getAiAddonRuntimeOptions: () => ({}),
    collectPythonProcessOutput: async () => ({}),
    sendToRenderer: () => {},
    appendSpawnLogBuffer: () => '',
    appendSpawnJsonStdout: () => '',
    assertTrustedRendererSender: () => {},
    getRecordingsDir: () => os.tmpdir(),
    assertSafeExistingRecordingAudioPath: (p) => p,
    assertSafeExistingSegmentsPath: (p) => p,
    assertSafeExistingTranscriptPath: (p) => p,
    terminateProcessBestEffort: () => {},
    summarizeDiarizationError: (e) => String(e),
    sanitizeTranscriptionError: (e) => String(e),
    buildTranscriptionPlaceholderMarkdown: () => '',
    formatDurationForTranscript: () => '0:00',
    setupParakeetImplementation: () => new Promise((resolve) => { releaseSetup = resolve; }),
  });
  service.registerIpc({ handle: (channel, fn) => handlers.set(channel, fn) });

  assert.equal(service.hasActiveDownloadsOrSetup(), false);
  const pending = handlers.get('setup-transcription-engine')({}, { engine: 'parakeet' });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(service.hasActiveDownloadsOrSetup(), true, 'A live Parakeet download must block cache clearing');
  releaseSetup({ status: 'ready' });
  await pending;
  assert.equal(service.hasActiveDownloadsOrSetup(), false);
});

test('downloadFile failures read the same for every feature and keep the technical detail on cause and in the log', async (t) => {
  const interrupted = 'Download failed: the connection was interrupted. Check your connection and try again.';
  const unreachable = 'Download failed: could not connect to the download server. Check your connection and try again.';
  const withCode = (message, code) => Object.assign(new Error(message), { code });
  const respond = (statusCode, headers, body) => (cb) => {
    const res = new PassThrough();
    res.on('error', () => {}); // A real response does not throw when nothing listens.
    res.statusCode = statusCode;
    res.headers = headers;
    cb(res);
    body?.(res);
  };
  const cases = [
    ['stream aborted', respond(200, { 'content-length': '20' }, (res) => {
      res.write('0123');
      setImmediate(() => res.destroy(withCode('aborted', 'ECONNRESET')));
    }), interrupted, /aborted/, 'ECONNRESET'],
    ['offline', (_cb, req) => req.emit('error', withCode('getaddrinfo ENOTFOUND huggingface.co', 'ENOTFOUND')), unreachable, /ENOTFOUND/, 'ENOTFOUND'],
    ['proxy closed', (_cb, req) => req.emit('error', new Error('Connection to establish proxy tunnel ended unexpectedly')), unreachable, /proxy tunnel/],
    ['server error', respond(503, {}), 'Download failed: huggingface.co returned HTTP 503. Try again later.', /503/],
    ['too large', respond(200, { 'content-length': '900' }), 'Download failed: the file is larger than expected. Try again later.', /900 bytes, expected 20/],
    ['wrong checksum', respond(200, { 'content-length': '20' }, (res) => res.end('x'.repeat(20))),
      'Download failed: the file checksum does not match the expected value. Try again.', /pinned checksum/],
  ];
  for (const [label, run, message, causePattern, causeCode] of cases) {
    const dest = path.join(makeTempDir(t), 'model.bin');
    const warnings = [];
    const warn = t.mock.method(console, 'warn', (...args) => warnings.push(args.join(' ')));
    const get = t.mock.method(https, 'get', (_url, options, callback) => {
      const req = new EventEmitter();
      req.setTimeout = () => {};
      req.destroy = () => {};
      process.nextTick(() => run(typeof options === 'function' ? options : callback, req));
      return req;
    });
    await assert.rejects(downloadFile({
      url: 'https://huggingface.co/owner/repo/resolve/main/model.bin?token=secret',
      destinationPath: dest,
      expectedSizeBytes: 20,
      expectedSha256: sha256Hex(Buffer.from('0123456789abcdefghij')),
    }), (error) => {
      assert.equal(error.message, message, label);
      assert.match(error.cause.message, causePattern, label);
      assert.equal(error.cause.code, causeCode, label);
      assert.equal(error.code, label === 'wrong checksum' ? 'CHECKSUM_MISMATCH' : undefined, label);
      return true;
    });
    get.mock.restore();
    warn.mock.restore();
    assert.equal(warnings.length, 1, label);
    assert.match(warnings[0], causePattern, label);
    assert.doesNotMatch(warnings[0], /secret/, label);
  }

  await assert.rejects(downloadFile({ url: 'https://example.com/a.bin', destinationPath: '/unused' }), {
    message: 'Download failed: example.com is not an approved download source.',
  });
  // Parakeet downloads go through the same function; this rejection once said "Summary setup artifact".
  await assert.rejects(downloadFile({ url: 'http://huggingface.co/a.bin', destinationPath: '/unused' }), {
    message: 'Download failed: the download source does not use HTTPS.',
  });
  // The shared downloader may not name one feature.
  const source = readUtf8(path.join(ROOT, 'src/ai-addon/download-helpers.js'));
  const shared = source.slice(source.indexOf('function createDownloadError('), source.indexOf('module.exports'));
  assert.doesNotMatch(shared, /summary|artifact downloads|setup artifact/i);
});
