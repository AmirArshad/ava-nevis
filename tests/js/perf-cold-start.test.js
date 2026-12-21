'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

const {
  createDeviceIpc,
  WARM_UP_DEVICE_CACHE_TTL_MS,
  AUDIO_OUTPUT_CACHE_TTL_MS,
} = require('../../src/main/device-ipc');
const { createAppState } = require('../../src/main/app-state');
const {
  ROOT,
  readUtf8,
  extractTopLevelFunctionSource,
} = require('./source-scan-helpers');
const { readAppSource } = require('./renderer-source-helpers');

function createDeferredChildProcess() {
  const proc = new EventEmitter();
  proc.stdout = new EventEmitter();
  proc.stderr = new EventEmitter();
  proc.killCalls = 0;
  proc.kill = () => {
    proc.killCalls += 1;
  };
  return {
    proc,
    complete({ code = 0, stdout = '', stderr = '' } = {}) {
      if (stdout) proc.stdout.emit('data', Buffer.from(stdout));
      if (stderr) proc.stderr.emit('data', Buffer.from(stderr));
      proc.emit('close', code);
    },
    fail(error) {
      proc.emit('error', error);
    },
  };
}

function createAutoChildProcess(spec = {}) {
  const deferred = createDeferredChildProcess();
  queueMicrotask(() => {
    if (spec.error) {
      deferred.fail(spec.error);
    } else {
      deferred.complete(spec);
    }
  });
  return deferred.proc;
}

function createTestDeviceService({
  platform = 'darwin',
  spawnImpl = () => { throw new Error('unexpected spawn'); },
  spawnPythonImpl = () => { throw new Error('unexpected spawnTrackedPython'); },
  now = () => 1000,
  warmUpDeviceCacheTtlMs = WARM_UP_DEVICE_CACHE_TTL_MS,
  audioOutputCacheTtlMs = AUDIO_OUTPUT_CACHE_TTL_MS,
  deviceManagerTimeoutMs = 5000,
} = {}) {
  const service = createDeviceIpc({
    app: { getPath: () => os.tmpdir() },
    path,
    fs,
    spawn: spawnImpl,
    spawnTrackedPython: spawnPythonImpl,
    pythonConfig: { backendPath: os.tmpdir() },
    getBackendModuleArgs: (moduleName, extra = []) => ['-m', moduleName, ...extra],
    appendSpawnLogBuffer: (current, data) => String(current || '') + String(data),
    runProcessWithTimeout: async () => { throw new Error('unexpected runProcessWithTimeout'); },
    buildMacOSPermissionCheckFailureStatus: (message) => ({ all_granted: false, error: message }),
    MACOS_PERMISSION_CHECK_TIMEOUT_MS: 2000,
    platform,
    now,
    warmUpDeviceCacheTtlMs,
    audioOutputCacheTtlMs,
    deviceManagerTimeoutMs,
  });
  const handlers = {};
  service.registerIpc({
    handle(channel, handler) {
      handlers[channel] = handler;
    },
  });
  return { service, handlers };
}

test('warm-up-audio-system -> get-audio-devices reuses one device_manager spawn and consumes snapshot so manual refresh probes live', async () => {
  let clock = 1000;
  let spawnCount = 0;
  const payloads = [
    {
      input_devices: [{ id: 'pulse-source:avanevis_mic', name: 'Built-in Mic' }],
      loopback_devices: [{ id: 'pulse-monitor:desktop.monitor', name: 'Desktop Monitor' }],
      defaults: { default_input: 'pulse-source:avanevis_mic', default_output: 'pulse-monitor:desktop.monitor' },
    },
    {
      input_devices: [
        { id: 'pulse-source:avanevis_mic', name: 'Built-in Mic' },
        { id: 'pulse-source:usb_headset', name: 'USB Headset' },
      ],
      loopback_devices: [{ id: 'pulse-monitor:desktop.monitor', name: 'Desktop Monitor' }],
      defaults: { default_input: 'pulse-source:usb_headset', default_output: 'pulse-monitor:desktop.monitor' },
    },
  ];

  const { handlers } = createTestDeviceService({
    platform: 'linux',
    now: () => clock,
    spawnPythonImpl: () => {
      const payload = payloads[Math.min(spawnCount, payloads.length - 1)];
      spawnCount += 1;
      return createAutoChildProcess({ stdout: JSON.stringify(payload) });
    },
  });

  const warm = await handlers['warm-up-audio-system']();
  assert.deepEqual(warm, { success: true, deviceCount: 2 });
  assert.equal(spawnCount, 1);

  // Startup get-audio-devices consumes the warm-up snapshot without spawning Python again.
  clock += 50;
  const firstDevices = await handlers['get-audio-devices']();
  assert.equal(spawnCount, 1);
  assert.equal(firstDevices.inputs[0].id, 'pulse-source:avanevis_mic');
  assert.equal(firstDevices.loopbacks[0].id, 'pulse-monitor:desktop.monitor');
  assert.equal(firstDevices.defaults.default_input, 'pulse-source:avanevis_mic');

  // Subsequent Refresh Devices click must probe live hardware to pick up hot-plugged devices.
  clock += 50;
  const refreshedDevices = await handlers['get-audio-devices']();
  assert.equal(spawnCount, 2);
  assert.equal(refreshedDevices.inputs.length, 2);
  assert.equal(refreshedDevices.inputs[1].id, 'pulse-source:usb_headset');
});

test('get-audio-devices bypasses expired warm-up cache and honors explicit { refresh: true }', async () => {
  let clock = 1000;
  let spawnCount = 0;
  const payload = {
    input_devices: [{ id: 0, name: 'Mic' }],
    loopback_devices: [{ id: 1, name: 'Speakers' }],
    defaults: { default_input: 0, default_output: 1 },
  };
  const { handlers } = createTestDeviceService({
    platform: 'win32',
    now: () => clock,
    warmUpDeviceCacheTtlMs: 500,
    spawnPythonImpl: () => {
      spawnCount += 1;
      return createAutoChildProcess({ stdout: JSON.stringify(payload) });
    },
  });

  await handlers['warm-up-audio-system']();
  assert.equal(spawnCount, 1);

  // Explicit refresh bypasses fresh warm-up snapshot.
  await handlers['get-audio-devices']({}, { refresh: true });
  assert.equal(spawnCount, 2);

  // Expired warm-up snapshot also probes live.
  await handlers['warm-up-audio-system']();
  assert.equal(spawnCount, 3);
  clock += 600;
  await handlers['get-audio-devices']();
  assert.equal(spawnCount, 4);
});

test('concurrent warm-up, get-audio-devices, and validateSelectedDevices coalesce into a single Python spawn', async () => {
  let spawnCount = 0;
  let deferred = null;
  const { service, handlers } = createTestDeviceService({
    platform: 'linux',
    spawnPythonImpl: () => {
      spawnCount += 1;
      deferred = createDeferredChildProcess();
      return deferred.proc;
    },
  });

  const warmPromise = handlers['warm-up-audio-system']();
  const listPromise = handlers['get-audio-devices']();
  const validatePromise = service.validateSelectedDevices({
    micId: 'pulse-source:mic',
    loopbackId: 'pulse-monitor:desk.monitor',
    captureMode: 'mic-and-desktop',
  });

  assert.equal(spawnCount, 1);
  deferred.complete({
    code: 0,
    stdout: JSON.stringify({
      input_devices: [{ id: 'pulse-source:mic', name: 'Mic' }],
      loopback_devices: [{ id: 'pulse-monitor:desk.monitor', name: 'Desk' }],
      defaults: { default_input: 'pulse-source:mic', default_output: 'pulse-monitor:desk.monitor' },
    }),
  });

  const [warm, list, validation] = await Promise.all([warmPromise, listPromise, validatePromise]);
  assert.deepEqual(warm, { success: true, deviceCount: 2 });
  assert.equal(list.inputs[0].id, 'pulse-source:mic');
  assert.equal(validation.valid, true);
  assert.equal(spawnCount, 1);

  // Next get-audio-devices must not reuse the already-consumed concurrent snapshot.
  const nextListPromise = handlers['get-audio-devices']();
  assert.equal(spawnCount, 2);
  deferred.complete({
    code: 0,
    stdout: JSON.stringify({
      input_devices: [{ id: 'pulse-source:mic', name: 'Mic' }],
      loopback_devices: [],
      defaults: {},
    }),
  });
  await nextListPromise;
});

test('failed warm-up-audio-system does not poison get-audio-devices cache', async () => {
  let spawnCount = 0;
  const { handlers } = createTestDeviceService({
    platform: 'win32',
    spawnPythonImpl: () => {
      spawnCount += 1;
      if (spawnCount === 1) {
        return createAutoChildProcess({ code: 1, stderr: 'driver init failed' });
      }
      return createAutoChildProcess({
        code: 0,
        stdout: JSON.stringify({
          input_devices: [{ id: 0, name: 'Mic' }],
          loopback_devices: [],
          defaults: { default_input: 0 },
        }),
      });
    },
  });

  const warm = await handlers['warm-up-audio-system']();
  assert.deepEqual(warm, { success: true, deviceCount: 0 });
  assert.equal(spawnCount, 1);

  const devices = await handlers['get-audio-devices']();
  assert.equal(spawnCount, 2);
  assert.equal(devices.inputs.length, 1);
});

test('macOS checkAudioOutputSupport coalesces concurrent system_profiler probes, caches within TTL, and never caches failures', async () => {
  let clock = 5000;
  let spawnCount = 0;
  let pending = null;
  const spPayload = JSON.stringify({
    SPAudioDataType: [{
      _items: [{
        _name: 'MacBook Pro Speakers',
        coreaudio_default_audio_output_device: 'spaudio_yes',
        coreaudio_device_transport: 'spaudio_builtin',
      }],
    }],
  });

  const { service } = createTestDeviceService({
    platform: 'darwin',
    now: () => clock,
    audioOutputCacheTtlMs: 10000,
    spawnImpl: (cmd, args) => {
      assert.equal(cmd, 'system_profiler');
      assert.deepEqual(args, ['SPAudioDataType', '-json']);
      spawnCount += 1;
      pending = createDeferredChildProcess();
      return pending.proc;
    },
  });

  // 1. Concurrent probes coalesce into one system_profiler spawn.
  const p1 = service.checkAudioOutputSupport();
  const p2 = service.checkAudioOutputSupport();
  assert.equal(spawnCount, 1);
  pending.complete({ code: 0, stdout: spPayload });
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(r1.deviceName, 'MacBook Pro Speakers');
  assert.equal(r2.deviceTransport, 'spaudio_builtin');

  // Mutating returned object must not pollute cache.
  r1.deviceName = 'MUTATED';

  // 2. Subsequent call within TTL hits cache with zero spawn.
  clock += 3000;
  const r3 = await service.checkAudioOutputSupport();
  assert.equal(spawnCount, 1);
  assert.equal(r3.deviceName, 'MacBook Pro Speakers');

  // 3. Explicit refresh bypasses cache.
  const refreshPromise = service.checkAudioOutputSupport({ refresh: true });
  assert.equal(spawnCount, 2);
  pending.complete({ code: 1, stdout: '' });
  const failedRefresh = await refreshPromise;
  assert.deepEqual(failedRefresh, { supported: true, warning: null });

  // 4. After TTL expiry, probe runs fresh; a failed probe must not be cached.
  clock += 12000;
  const expiredPromise = service.checkAudioOutputSupport();
  assert.equal(spawnCount, 3);
  pending.complete({ code: 1, stdout: '' });
  await expiredPromise;

  const retryPromise = service.checkAudioOutputSupport();
  assert.equal(spawnCount, 4);
  pending.complete({ code: 0, stdout: spPayload });
  const recovered = await retryPromise;
  assert.equal(recovered.deviceName, 'MacBook Pro Speakers');
});

test('macOS getMacOSPermissionStatus coalesces concurrent identical probes without caching stale results across time', async () => {
  const spawns = [];
  const { service } = createTestDeviceService({
    platform: 'darwin',
    spawnPythonImpl: (args) => {
      const deferred = createDeferredChildProcess();
      spawns.push({ args, deferred });
      return deferred.proc;
    },
  });

  const p1 = service.getMacOSPermissionStatus(2);
  const p2 = service.getMacOSPermissionStatus('2');
  const pSkip = service.getMacOSPermissionStatus(2, { skipMicrophoneCheck: true });

  assert.equal(spawns.length, 2, 'identical mic probes coalesce while skipMicrophoneCheck stays distinct');
  spawns[0].deferred.complete({ code: 0, stdout: JSON.stringify({ all_granted: false, run: 1 }) });
  spawns[1].deferred.complete({ code: 0, stdout: JSON.stringify({ all_granted: true, skipped: true }) });

  const [r1, r2, rSkip] = await Promise.all([p1, p2, pSkip]);
  assert.equal(r1.run, 1);
  assert.equal(r2.run, 1);
  assert.equal(rSkip.skipped, true);

  // Sequential probe after completion must always spawn fresh (user may have just granted permission).
  const p3 = service.getMacOSPermissionStatus(2);
  assert.equal(spawns.length, 3);
  spawns[2].deferred.complete({ code: 0, stdout: JSON.stringify({ all_granted: true, run: 2 }) });
  const r3 = await p3;
  assert.equal(r3.run, 2);
});

// These services loaded a heavy module at their top before main.js was split up.
const SERVICES_WITH_HEAVY_REQUIRES = [
  'ai-addon-ipc', 'history-qa-service', 'storage-export-service', 'summary-service', 'transcription-service',
];

/** The requires at the top level of a file in src/main/, with their paths as src/main.js would write them. */
function readTopLevelRequires(name) {
  return readUtf8(path.join(ROOT, 'src', 'main', `${name}.js`)).split(/\r?\n/)
    .filter((line) => /^\S/.test(line) && line.includes('require(')).join('\n')
    .replaceAll("require('./", "require('./main/").replaceAll("require('../", "require('./");
}

test('src/main.js keeps app.whenReady() critical path non-blocking and defers heavy checks & cleanups', () => {
  const mainSource = readUtf8(path.join(ROOT, 'src', 'main.js'));

  // Heavy / deferred-only modules are not eagerly required at module top level.
  const mainTop = mainSource.slice(0, mainSource.indexOf('installSessionNetworkPrivacy(app);'));
  // main.js requires these files at its top, so their own top counts too.
  const required = [...mainTop.matchAll(/require\('\.\/main\/([\w-]+)'\)/g)].map((match) => match[1]);
  for (const name of ['startup-cleanup', 'updater-wiring', 'startup-diagnostics', ...SERVICES_WITH_HEAVY_REQUIRES]) {
    assert.ok(required.includes(name), `src/main.js no longer requires ${name} at its top`);
  }
  const topSection = [
    mainTop,
    ...required.filter((name) => !SERVICES_WITH_HEAVY_REQUIRES.includes(name)).map(readTopLevelRequires),
  ].join('\n');
  assert.equal(topSection.includes("require('./ai-addon-setup')"), false);
  assert.equal(topSection.includes("require('./main/updater-service')"), false);
  assert.equal(topSection.includes("require('./main-process/retired-whisper-cleanup')"), false);
  assert.equal(topSection.includes("require('./main-process/retired-linux-cuda-cleanup')"), false);

  // Updater signing probe uses async execFile, never spawnSync.
  const probeFn = extractTopLevelFunctionSource(readUtf8(path.join(ROOT, 'src', 'main', 'updater-wiring.js')), 'probeMacAppDeveloperIdSignedAsync');
  assert.ok(probeFn, 'expected probeMacAppDeveloperIdSignedAsync');
  assert.match(probeFn, /execFile\(\s*['"]\/usr\/bin\/codesign['"]/);
  assert.doesNotMatch(probeFn, /spawnSync/);

  // app.whenReady() creates the window immediately without awaiting startup subprocess checks or disk cleanups.
  const readyStart = mainSource.indexOf('app.whenReady().then(async () => {');
  const readyEnd = mainSource.indexOf("\n});\n\n// Don't quit when all windows are closed", readyStart);
  assert.ok(readyStart >= 0 && readyEnd > readyStart);
  const whenReadyBody = mainSource.slice(readyStart, readyEnd);

  const createWindowIdx = whenReadyBody.indexOf('createWindow();');
  assert.notEqual(createWindowIdx, -1, 'createWindow() must be called in app.whenReady()');
  const beforeCreateWindow = whenReadyBody.slice(0, createWindowIdx);

  for (const blockedWork of [
    'verifyPythonInstallation',
    'verifyFFmpegInstallation',
    'checkDiskSpace',
    'cleanupStaging',
    'cleanupGuidedTranscriptTempFiles',
    'cleanupLegacyDiarizationArtifacts',
    'scheduleRetiredWhisperCleanup',
    'scheduleRetiredLinuxCudaCleanup',
    'scheduleStaleParakeetStagingCleanup',
    'createTray()',
    'discoverInterruptedCaptures',
  ]) {
    assert.equal(
      beforeCreateWindow.includes(blockedWork),
      false,
      `${blockedWork} must not run before createWindow() in app.whenReady()`,
    );
  }
  assert.match(whenReadyBody.replaceAll('appState.', ''), /scheduleDeferredStartupTasks\(mainWindow\)/);

  // The disk cleanups run from the deferred tasks, on the shared queue and behind the activity guards.
  const deferredTasks = extractTopLevelFunctionSource(readUtf8(path.join(ROOT, 'src', 'main', 'startup-diagnostics.js')), 'runDeferredStartupTasks');
  for (const cleanup of [
    'scheduleRetiredWhisperCleanup',
    'scheduleRetiredLinuxCudaCleanup',
    'scheduleStaleParakeetStagingCleanup',
  ]) {
    assert.match(deferredTasks, new RegExp(`\\b${cleanup}\\(\\);`), `${cleanup} must be scheduled at startup`);
    const source = extractTopLevelFunctionSource(readUtf8(path.join(ROOT, 'src', 'main', 'startup-cleanup.js')), cleanup);
    for (const guard of [
      /gpuResourceActionQueue\.enqueue\(/,
      /isQuitCommitted\(\)/,
      /isLocalAiActivityBlockingCleanup\(\)/,
      /isRecorderActiveForCleanup\(\)/,
      /\.catch\(/,
    ]) {
      assert.match(source, guard, `${cleanup} must keep ${guard}`);
    }
  }
});

test('hasStartupRecoveryCandidates skips Python spawn on empty/normal recordings dir and detects .capture / .recovery-request.json', async () => {
  const fnSource = extractTopLevelFunctionSource(readUtf8(path.join(ROOT, 'src', 'main', 'startup-diagnostics.js')), 'hasStartupRecoveryCandidates');
  assert.ok(fnSource, 'expected hasStartupRecoveryCandidates in src/main/startup-diagnostics.js');

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-cold-start-'));
  try {
    const ctx = vm.createContext({ fs });
    vm.runInContext(fnSource, ctx);

    // Non-existent recordings directory -> false (no Python spawn).
    assert.equal(await ctx.hasStartupRecoveryCandidates(path.join(tmpRoot, 'missing')), false);

    // Ordinary recordings directory -> false (no Python spawn).
    const recDir = path.join(tmpRoot, 'recordings');
    fs.mkdirSync(recDir, { recursive: true });
    fs.writeFileSync(path.join(recDir, 'meetings.json'), '[]');
    fs.writeFileSync(path.join(recDir, 'meeting_2026.opus'), 'audio');
    fs.writeFileSync(path.join(recDir, 'meeting_2026.md'), '# Transcript');
    assert.equal(await ctx.hasStartupRecoveryCandidates(recDir), false);

    // .recovery-request.json handoff -> true.
    const handoffPath = path.join(recDir, 'meeting_2026.recovery-request.json');
    fs.writeFileSync(handoffPath, '{}');
    assert.equal(await ctx.hasStartupRecoveryCandidates(recDir), true);
    fs.unlinkSync(handoffPath);

    // .capture directory -> true.
    fs.mkdirSync(path.join(recDir, 'meeting_2026.CAPTURE'));
    assert.equal(await ctx.hasStartupRecoveryCandidates(recDir), true);

    // Unexpected readdir error -> fail open (true) so Python recovery still runs.
    const failingCtx = vm.createContext({
      fs: {
        promises: {
          readdir: async () => {
            const err = new Error('permission denied');
            err.code = 'EACCES';
            throw err;
          },
        },
      },
    });
    vm.runInContext(fnSource, failingCtx);
    assert.equal(await failingCtx.hasStartupRecoveryCandidates(recDir), true);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

function extractPythonVersionProbeSource() {
  const source = readUtf8(path.join(ROOT, 'src', 'main', 'startup-diagnostics.js'));
  const start = source.indexOf('async function verifyPythonInstallationUncached() {');
  const end = source.indexOf('/**\n   * Verify FFmpeg', start);
  assert.ok(start >= 0 && end > start, 'expected Python version probe block in src/main/startup-diagnostics.js');
  return source.slice(start, end);
}

test('readUtf8 gives source scans LF text even from a CRLF checkout', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-crlf-scan-'));
  try {
    const file = path.join(tmpDir, 'crlf.js');
    fs.writeFileSync(file, '/**\r\n * Verify FFmpeg\r\n */\r\n');
    assert.equal(readUtf8(file), '/**\n * Verify FFmpeg\n */\n');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('main.js caches and coalesces python --version across verifyPythonInstallation, getActivePythonVersion, and get-system-info', async () => {
  const mainSource = readUtf8(path.join(ROOT, 'src', 'main.js'));
  const probeSource = extractPythonVersionProbeSource();
  const systemInfoMatch = mainSource.match(/ipcMain\.handle\(['"]get-system-info['"][\s\S]*?\n\}\);/);
  assert.ok(systemInfoMatch, 'expected get-system-info handler in src/main.js');

  let runCalls = 0;
  let spawnCalls = 0;
  let resolveRun = null;
  const handlers = {};
  const ctx = vm.createContext({
    appState: createAppState(),
    app: { isPackaged: false, getVersion: () => '0.5.1' },
    process: { versions: { electron: '40.0.0' } },
    fs: { existsSync: () => true },
    pythonConfig: { pythonExe: 'python3' },
    buildPythonProcessArgs: (args) => args,
    parsePythonVersion: (text) => ({ raw: text }),
    console: { error() {}, warn() {} },
    runProcessWithTimeout: () => {
      runCalls += 1;
      return new Promise((resolve) => {
        resolveRun = resolve;
      });
    },
    spawnTrackedPython: () => {
      spawnCalls += 1;
      throw new Error('get-system-info should reuse cached/in-flight Python probe');
    },
    ipcMain: {
      handle(channel, fn) {
        handlers[channel] = fn;
      },
    },
  });
  vm.runInContext(`${probeSource}\n${systemInfoMatch[0]}`, ctx);

  const pVerify = ctx.verifyPythonInstallation();
  const pActive = ctx.getActivePythonVersion();
  const pSysInfo = handlers['get-system-info']();

  assert.equal(runCalls, 1, 'concurrent callers must share one python --version probe');
  assert.equal(spawnCalls, 0);

  resolveRun({ code: 0, stdout: 'Python 3.14.5\n', stderr: '' });
  const [verified, active, sysInfo] = await Promise.all([pVerify, pActive, pSysInfo]);
  assert.equal(verified.success, true);
  assert.equal(verified.version, '3.14.5');
  assert.equal(active.output, 'Python 3.14.5');
  assert.deepEqual({ ...sysInfo }, { app: '0.5.1', electron: '40.0.0', python: '3.14.5' });

  // Subsequent calls hit the cache with zero additional spawns.
  const cachedSysInfo = await handlers['get-system-info']();
  assert.equal(cachedSysInfo.python, '3.14.5');
  assert.equal(runCalls, 1);
  assert.equal(spawnCalls, 0);
});

test('main.js does not cache a failed python --version probe so retries run live', async () => {
  const probeSource = extractPythonVersionProbeSource();
  let attempts = 0;
  const ctx = vm.createContext({
    appState: createAppState(),
    app: { isPackaged: false },
    fs: { existsSync: () => true },
    pythonConfig: { pythonExe: 'python3' },
    buildPythonProcessArgs: (args) => args,
    parsePythonVersion: (text) => ({ raw: text }),
    console: { error() {}, warn() {} },
    runProcessWithTimeout: async () => {
      attempts += 1;
      if (attempts === 1) {
        return { code: 1, stdout: '', stderr: 'transient error' };
      }
      return { code: 0, stdout: 'Python 3.14.5\n', stderr: '' };
    },
  });
  vm.runInContext(probeSource, ctx);

  const first = await ctx.verifyPythonInstallation();
  assert.equal(first.success, false);
  assert.equal(attempts, 1);

  const second = await ctx.verifyPythonInstallation();
  assert.equal(second.success, true);
  assert.equal(second.version, '3.14.5');
  assert.equal(attempts, 2);

  const third = await ctx.verifyPythonInstallation();
  assert.equal(third.version, '3.14.5');
  assert.equal(attempts, 2);
});

test('src/renderer/index.html defers all scripts in <head> in exact order and uses async image decoding', () => {
  const html = readUtf8(path.join(ROOT, 'src', 'renderer', 'index.html'));
  const headMatch = html.match(/<head>([\s\S]*?)<\/head>/i);
  const bodyMatch = html.match(/<body>([\s\S]*?)<\/body>/i);
  assert.ok(headMatch && bodyMatch, 'index.html must have <head> and <body>');

  const headScripts = [...headMatch[1].matchAll(/<script\s+([^>]+)><\/script>/g)];
  const bodyScripts = [...bodyMatch[1].matchAll(/<script\b/g)];

  assert.equal(bodyScripts.length, 0, 'no parser-blocking <script> tags should remain in <body>');
  assert.ok(headScripts.length >= 25, 'expected renderer helper scripts + app.js in <head>');

  for (const [, attrs] of headScripts) {
    assert.match(attrs, /^src="[^"]+"\s+defer$/, `script must keep src before defer: ${attrs}`);
  }
  assert.match(headScripts[headScripts.length - 1][1], /^src="app\.js"\s+defer$/);
  assert.match(html, /class="rail-logo-mark"[\s\S]*?decoding="async"/);
});

test('L5: preload forwards validated { refresh: true } for getAudioDevices/checkAudioOutput and Refresh Devices uses it', () => {
  const preloadSource = readUtf8(path.join(ROOT, 'src', 'preload.js'));
  const appSource = readAppSource();
  assert.match(preloadSource, /getAudioDevices:\s*\(options\)\s*=>\s*ipcRenderer\.invoke\(\s*'get-audio-devices'[\s\S]*?options\.refresh === true/);
  assert.match(preloadSource, /checkAudioOutput:\s*\(options\)\s*=>\s*ipcRenderer\.invoke\(\s*'check-audio-output'[\s\S]*?options\.refresh === true/);
  assert.match(appSource, /loadAudioDevices\(\{\s*refresh:\s*true\s*\}\)/);
});
