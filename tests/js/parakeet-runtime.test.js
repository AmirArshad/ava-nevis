'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('node:child_process');
const { PassThrough } = require('node:stream');

const { EventEmitter, once } = require('node:events');

const { makeTempDir } = require('./temp-dir');
const {
  buildParakeetBootstrapArgs,
  buildParakeetChildEnv,
  hashFileSha256,
  launchParakeetBootstrap,
  parseDeviceProbeStdout,
  verifyBundledParakeetRuntimeDir,
  verifyRuntimeTree,
  resolveEmbeddedPythonPth,
  resolveParakeetPythonExecutable,
} = require('../../src/main/parakeet-runtime');
const { createPythonRuntime } = require('../../src/main/python-runtime');

test('Linux child env keeps only the verified CUDA library path', () => {
  const env = buildParakeetChildEnv({
    backendPath: '/app/backend',
    runtimeDir: '/app/runtime',
    platform: 'linux',
    cudaLibraryDirs: ['/opt/parakeet/cuda'],
    baseEnv: {
      LD_LIBRARY_PATH: '/usr/lib/whisper-cuda',
      PYTHONPATH: '/opt/speakrs',
      HF_TOKEN: 'secret',
    },
  });
  assert.equal(env.LD_LIBRARY_PATH, '/opt/parakeet/cuda');
  assert.equal(env.PYTHONPATH, '/app/runtime:/app/backend');
  assert.equal(env.HF_TOKEN, '');
  assert.equal(env.HF_TOKEN_PATH, os.devNull);
  assert.equal(env.NUMBA_CACHE_DIR, '/app/runtime-numba-cache');
});

test('an extra native library fails runtime verification', () => {
  const root = makeTempDir('avanevis-parakeet-runtime-');
  fs.mkdirSync(path.join(root, 'pkg'), { recursive: true });
  fs.writeFileSync(path.join(root, 'pkg', 'model.bin'), 'data');
  fs.writeFileSync(path.join(root, 'pkg', 'extra.so'), 'nope');
  assert.throws(
    () => verifyRuntimeTree(root, {
      wheels: [{
        extractedFiles: [{ path: 'pkg/model.bin', sizeBytes: 4, sha256: 'ignored' }],
      }],
    }),
    (error) => error.code === 'PARAKEET_RUNTIME_INVALID',
  );
});

test('unlisted Python files and links fail runtime verification', () => {
  const root = makeTempDir('avanevis-parakeet-runtime-');
  const lock = {
    wheels: [{
      extractedFiles: [{ path: 'pkg/model.bin', sizeBytes: 4, sha256: 'ignored' }],
    }],
  };
  fs.mkdirSync(path.join(root, 'pkg'), { recursive: true });
  fs.writeFileSync(path.join(root, 'pkg', 'model.bin'), 'data');
  fs.writeFileSync(path.join(root, 'sitecustomize.py'), 'import os\n');
  assert.throws(
    () => verifyRuntimeTree(root, lock),
    (error) => error.code === 'PARAKEET_RUNTIME_INVALID',
  );
  fs.rmSync(path.join(root, 'sitecustomize.py'));
  fs.symlinkSync(path.join(root, 'pkg', 'model.bin'), path.join(root, 'pkg', 'linked.bin'));
  assert.throws(
    () => verifyRuntimeTree(root, lock),
    (error) => error.code === 'PARAKEET_RUNTIME_INVALID',
  );
});

test('bootstrap args honor an embedded pth file and an isolated spawn drops ambient imports', async () => {
  assert.deepEqual(buildParakeetBootstrapArgs({
    backendPath: 'C:\\backend',
    runtimeDir: 'C:\\runtime',
    pthFile: 'C:\\python\\python314._pth',
    ambientPythonPath: 'C:\\ambient',
    commandArgs: ['--probe-device', 'cuda'],
  }), [
    '--runtime', 'C:\\runtime',
    '--backend', 'C:\\backend',
    '--pth', 'C:\\python\\python314._pth',
    '--ambient-pythonpath', 'C:\\ambient',
    '--probe-device', 'cuda',
  ]);
  assert.deepEqual(parseDeviceProbeStdout('noise\n{"device":"cuda","deviceAvailable":true}\n'), {
    device: 'cuda',
    deviceAvailable: true,
  });

  const calls = [];
  const dirname = makeTempDir('avanevis-parakeet-spawn-');
  const runtime = createPythonRuntime({
    app: { isPackaged: false },
    spawn(exe, args, options) {
      calls.push({ exe, args, options });
      const proc = new EventEmitter();
      proc.pid = 1;
      return proc;
    },
    path,
    fs,
    dirname,
  });
  const previous = process.env.PYTHONPATH;
  process.env.PYTHONPATH = '/tmp/ambient-modules:/usr/lib/python3/dist-packages';
  try {
    runtime.spawnParakeetPython(['-m', 'transcription.parakeet_bootstrap'], {
      runtimeDir: '/opt/parakeet-runtime',
    });
  } finally {
    if (previous == null) {
      delete process.env.PYTHONPATH;
    } else {
      process.env.PYTHONPATH = previous;
    }
  }
  assert.deepEqual(calls[0].args.slice(0, 4), [
    '-S',
    '-P',
    '-m',
    'transcription.parakeet_bootstrap',
  ]);
  const pythonPath = calls[0].options.env.PYTHONPATH;
  assert.equal(pythonPath.includes('ambient-modules'), false);
  assert.equal(pythonPath.includes('dist-packages'), false);
  assert.equal(pythonPath.includes('/opt/parakeet-runtime'), true);
  assert.equal(calls[0].options.env.PYTHONNOUSERSITE, '1');

  let launched = null;
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  const pending = launchParakeetBootstrap({
    spawnParakeetPython(args, options) {
      launched = { args, options };
      return child;
    },
    args: ['--probe-device', 'cuda'],
    runtimeDir: '/opt/parakeet-runtime',
    cwd: '/app/backend',
  });
  child.stdout.emit('data', Buffer.from('{"device":"cpu","deviceAvailable":false}\n'));
  child.emit('close', 0);
  assert.equal(await pending, '{"device":"cpu","deviceAvailable":false}\n');
  assert.deepEqual(launched.options, { runtimeDir: '/opt/parakeet-runtime', cwd: '/app/backend' });
});

test('production Parakeet setup probes through the isolated launcher', () => {
  const mainDir = path.join(__dirname, '../../src/main');
  const source = ['transcription-service.js', ...fs.readdirSync(path.join(mainDir, 'transcription'))
    .filter((name) => name.endsWith('.js')).sort().map((name) => `transcription/${name}`)]
    .map((file) => fs.readFileSync(path.join(mainDir, file), 'utf8')).join('\n');
  assert.equal(source.includes("spawnTrackedPython(getBackendModuleArgs('transcription.parakeet_bootstrap'"), false);
  assert.equal(source.includes('probeDevice: probeParakeetDevice'), true);
  assert.equal(source.includes('materializeRuntime: materializeParakeetRuntime'), true);
  assert.equal(source.includes('buildParakeetDeviceProbeArgs(expectedDevice)'), true);
  const inference = source.slice(source.indexOf('function runParakeetProcess('),
    source.indexOf('function createParakeetError('));
  assert.match(inference, /resolveParakeetPythonExecutable\(/);
  assert.match(inference, /pthFile: resolveEmbeddedPythonPth\(executable, fs\)/);
});

test('canceling an isolated setup child escalates termination and waits for close', async () => {
  const controller = new AbortController();
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.signals = [];
  child.kill = (signal) => {
    child.signals.push(signal);
    return true;
  };

  const pending = launchParakeetBootstrap({
    spawnParakeetPython: () => child,
    args: ['--probe-device', 'cuda'],
    runtimeDir: '/opt/parakeet-runtime',
    cwd: '/app/backend',
    cancelSignal: controller.signal,
    cancelGraceMs: 10,
  });
  let settled = false;
  const outcome = pending.then(
    () => { settled = true; return null; },
    (error) => { settled = true; return error; },
  );
  controller.abort();
  await new Promise((resolve) => setTimeout(resolve, 25));

  assert.deepEqual(child.signals, ['SIGTERM', 'SIGKILL']);
  assert.equal(settled, false, 'cancellation must wait for the child close event');
  child.emit('close', null, 'SIGKILL');
  const error = await outcome;
  assert.equal(error.code, 'AI_ADDON_SETUP_CANCELLED');
});

test('canceling a process-group bootstrap child signals the group before escalating', async (t) => {
  const groupSignals = [];
  const originalKill = process.kill;
  t.mock.method(process, 'kill', (pid, signal) => {
    if (pid === -424242) {
      groupSignals.push({ pid, signal });
      return true;
    }
    return originalKill.call(process, pid, signal);
  });

  const controller = new AbortController();
  const child = new EventEmitter();
  child.pid = 424242;
  child.avanevisProcessGroup = true;
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.directSignals = [];
  child.kill = (signal) => {
    child.directSignals.push(signal);
    return true;
  };

  const pending = launchParakeetBootstrap({
    spawnParakeetPython: () => child,
    args: ['--run-module', 'transcription.parakeet_start_copy'],
    runtimeDir: '/opt/parakeet-runtime',
    cwd: '/app/backend',
    cancelSignal: controller.signal,
    cancelGraceMs: 10,
  });
  let settled = false;
  const outcome = pending.then(
    () => { settled = true; return null; },
    (error) => { settled = true; return error; },
  );

  controller.abort();
  await new Promise((resolve) => setTimeout(resolve, 25));

  assert.deepEqual(groupSignals, [
    { pid: -424242, signal: 'SIGTERM' },
    { pid: -424242, signal: 'SIGKILL' },
  ]);
  assert.deepEqual(child.directSignals, []);
  assert.equal(settled, false);
  child.emit('close', null, 'SIGKILL');
  const error = await outcome;
  assert.equal(error.code, 'AI_ADDON_SETUP_CANCELLED');
});

test('launchParakeetBootstrap immediately SIGKILLs the owned process group when cancelGraceMs is 0', async (t) => {
  const groupSignals = [];
  const originalKill = process.kill;
  t.mock.method(process, 'kill', (pid, signal) => {
    if (pid === -424243) {
      groupSignals.push({ pid, signal });
      return true;
    }
    return originalKill.call(process, pid, signal);
  });

  const controller = new AbortController();
  const child = new EventEmitter();
  child.pid = 424243;
  child.avanevisProcessGroup = true;
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.directSignals = [];
  child.kill = (signal) => {
    child.directSignals.push(signal);
    return true;
  };

  const pending = launchParakeetBootstrap({
    spawnParakeetPython: () => child,
    args: ['--run-module', 'transcription.parakeet_start_copy'],
    runtimeDir: '/opt/parakeet-runtime',
    cwd: '/app/backend',
    cancelSignal: controller.signal,
    cancelGraceMs: 0,
  });

  controller.abort();
  assert.deepEqual(groupSignals, [{ pid: -424243, signal: 'SIGKILL' }]);
  assert.deepEqual(child.directSignals, []);
  child.emit('close', null, 'SIGKILL');
  await assert.rejects(pending, { code: 'AI_ADDON_SETUP_CANCELLED' });
});

test('launchParakeetBootstrap still SIGKILLs the owned process group if Python exits or closes after SIGTERM', async (t) => {
  const groupSignals = [];
  const originalKill = process.kill;
  t.mock.method(process, 'kill', (pid, signal) => {
    if (pid === -424244 || pid === -424245 || pid === -424246) {
      groupSignals.push({ pid, signal });
      return true;
    }
    return originalKill.call(process, pid, signal);
  });

  // Case 1: Python exits (exitCode set) on SIGTERM while close is still pending (e.g. descendant holds stdio).
  const controller1 = new AbortController();
  const child1 = new EventEmitter();
  child1.pid = 424244;
  child1.avanevisProcessGroup = true;
  child1.stdout = new EventEmitter();
  child1.stderr = new EventEmitter();
  child1.directSignals = [];
  child1.kill = (signal) => {
    child1.directSignals.push(signal);
    return true;
  };
  const pending1 = launchParakeetBootstrap({
    spawnParakeetPython: () => child1,
    args: ['--probe-cpu'],
    runtimeDir: '/opt/parakeet-runtime',
    cwd: '/app/backend',
    cancelSignal: controller1.signal,
    cancelGraceMs: 10,
  });
  controller1.abort();
  child1.signalCode = 'SIGTERM';
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.deepEqual(groupSignals.filter((s) => s.pid === -424244), [
    { pid: -424244, signal: 'SIGTERM' },
    { pid: -424244, signal: 'SIGKILL' },
  ]);
  assert.deepEqual(child1.directSignals, []);
  child1.emit('close', null, 'SIGTERM');
  await assert.rejects(pending1, { code: 'AI_ADDON_SETUP_CANCELLED' });

  // Case 2: Python emits close before escalationTimer fires on cancel (e.g. descendant has its own pipes).
  const controller2 = new AbortController();
  const child2 = new EventEmitter();
  child2.pid = 424245;
  child2.avanevisProcessGroup = true;
  child2.stdout = new EventEmitter();
  child2.stderr = new EventEmitter();
  child2.kill = () => true;
  const pending2 = launchParakeetBootstrap({
    spawnParakeetPython: () => child2,
    args: ['--probe-cpu'],
    runtimeDir: '/opt/parakeet-runtime',
    cwd: '/app/backend',
    cancelSignal: controller2.signal,
    cancelGraceMs: 1000,
  });
  controller2.abort();
  child2.exitCode = 0;
  child2.emit('close', 0, null);
  await assert.rejects(pending2, { code: 'AI_ADDON_SETUP_CANCELLED' });
  assert.deepEqual(groupSignals.filter((s) => s.pid === -424245), [
    { pid: -424245, signal: 'SIGTERM' },
    { pid: -424245, signal: 'SIGKILL' },
  ]);

  // Case 3: Python emits close before escalationTimer fires on stdout overflow.
  const child3 = new EventEmitter();
  child3.pid = 424246;
  child3.avanevisProcessGroup = true;
  child3.stdout = new EventEmitter();
  child3.stderr = new EventEmitter();
  child3.kill = () => true;
  const pending3 = launchParakeetBootstrap({
    spawnParakeetPython: () => child3,
    args: ['--probe-cpu'],
    runtimeDir: '/opt/parakeet-runtime',
    cwd: '/app/backend',
    cancelGraceMs: 1000,
    maxStdoutChars: 4,
  });
  child3.stdout.emit('data', Buffer.from('12345'));
  child3.exitCode = 0;
  child3.emit('close', 0, null);
  await assert.rejects(pending3, { code: 'PARAKEET_RUNTIME_INVALID' });
  assert.deepEqual(groupSignals.filter((s) => s.pid === -424246), [
    { pid: -424246, signal: 'SIGTERM' },
    { pid: -424246, signal: 'SIGKILL' },
  ]);
});

test('launchParakeetBootstrap caps stderr tail and terminates on stdout overflow', async () => {
  // stderr tail cap on non-zero exit
  const errChild = new EventEmitter();
  errChild.stdout = new EventEmitter();
  errChild.stderr = new EventEmitter();
  errChild.kill = () => true;
  const errPending = launchParakeetBootstrap({
    spawnParakeetPython: () => errChild,
    args: ['--probe-cpu'],
    runtimeDir: '/opt/parakeet-runtime',
    cwd: '/app/backend',
    maxStderrChars: 12,
  });
  errChild.stderr.emit('data', Buffer.from('0123456789'));
  errChild.stderr.emit('data', Buffer.from('abcdef'));
  errChild.emit('close', 1);
  await assert.rejects(errPending, { code: 'PARAKEET_RUNTIME_INVALID', message: '456789abcdef' });

  // stdout overflow kills the child and rejects even if it exits 0
  const outChild = new EventEmitter();
  outChild.stdout = new EventEmitter();
  outChild.stderr = new EventEmitter();
  outChild.signals = [];
  outChild.kill = (signal) => {
    outChild.signals.push(signal);
    return true;
  };
  const outPending = launchParakeetBootstrap({
    spawnParakeetPython: () => outChild,
    args: ['--probe-cpu'],
    runtimeDir: '/opt/parakeet-runtime',
    cwd: '/app/backend',
    cancelGraceMs: 10,
    maxStdoutChars: 8,
  });
  outChild.stdout.emit('data', Buffer.from('12345'));
  outChild.stdout.emit('data', Buffer.from('67890'));
  outChild.stdout.emit('data', Buffer.from('more-data'));
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.deepEqual(outChild.signals, ['SIGTERM', 'SIGKILL']);
  outChild.emit('close', 0);
  await assert.rejects(outPending, {
    code: 'PARAKEET_RUNTIME_INVALID',
    message: 'Parakeet runtime output exceeded the maximum allowed size.',
  });

  // cancellation still wins over an earlier stdout overflow before close
  const controller = new AbortController();
  const raceChild = new EventEmitter();
  raceChild.stdout = new EventEmitter();
  raceChild.stderr = new EventEmitter();
  raceChild.kill = () => true;
  const racePending = launchParakeetBootstrap({
    spawnParakeetPython: () => raceChild,
    args: ['--probe-cpu'],
    runtimeDir: '/opt/parakeet-runtime',
    cwd: '/app/backend',
    cancelSignal: controller.signal,
    cancelGraceMs: 50,
    maxStdoutChars: 4,
  });
  raceChild.stdout.emit('data', Buffer.from('12345'));
  controller.abort();
  raceChild.emit('close', null, 'SIGTERM');
  await assert.rejects(racePending, { code: 'AI_ADDON_SETUP_CANCELLED' });
});

test('artifact hashing waits for the file handle to close before promotion', async () => {
  const stream = new PassThrough({ autoDestroy: false });
  const reachedEnd = once(stream, 'end');
  let resolved = false;
  const pending = hashFileSha256('model.partial', { createReadStream: () => stream })
    .then((digest) => {
      resolved = true;
      return digest;
    });
  try {
    stream.end('abc');
    await reachedEnd;
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(resolved, false);
  } finally {
    stream.destroy();
    await pending;
  }
  assert.equal(await pending, 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
});

function repoPython() {
  const candidates = [
    process.env.AVANEVIS_PYTHON,
    process.env.VIRTUAL_ENV && path.join(process.env.VIRTUAL_ENV, 'bin', 'python'),
    path.join(__dirname, '../../.venv/bin/python'),
  ].filter(Boolean);
  return candidates.find((candidate) => fs.existsSync(candidate)) || null;
}

test('a site-enabled ._pth is replaced by a private interpreter that does not import site', (t) => {
  if (process.platform === 'win32') {
    t.skip('the copied interpreter fixture uses a Unix prefix layout');
    return;
  }
  const sourcePython = repoPython();
  if (!sourcePython) {
    t.skip('repo .venv Python is not installed');
    return;
  }
  const realPython = fs.realpathSync(sourcePython);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'parakeet-pth-'));
  try {
    const prefix = path.join(root, 'shared');
    const bin = path.join(prefix, 'bin');
    const stdlib = path.join(prefix, 'lib', 'python3.14');
    fs.mkdirSync(bin, { recursive: true });
    fs.mkdirSync(path.dirname(stdlib), { recursive: true });
    fs.symlinkSync(path.join(path.dirname(path.dirname(realPython)), 'lib', 'python3.14'), stdlib);
    const sharedExe = path.join(bin, path.basename(realPython));
    try {
      fs.linkSync(realPython, sharedExe);
    } catch (error) {
      fs.copyFileSync(realPython, sharedExe);
    }
    fs.writeFileSync(path.join(bin, 'sitecustomize.py'), 'raise SystemExit("site-hook")\n');
    fs.writeFileSync(
      path.join(bin, `${path.basename(sharedExe)}._pth`),
      `${stdlib}\n.\nimport site\n`,
    );
    fs.writeFileSync(path.join(bin, 'python314.dll'), '');
    const shared = spawnSync(sharedExe, ['-S', '-P', '-c', 'print("alive")'], { encoding: 'utf8' });
    // Python builds differ in whether they honor ._pth beside a Unix
    // executable. If honored, import site runs despite -S; if ignored, the
    // command runs normally. In either case the resolver must isolate an
    // interpreter when it finds a site-enabled file beside it.
    if (shared.status === 0) {
      assert.equal(shared.stdout.trim(), 'alive', shared.stderr);
    } else {
      assert.match(`${shared.stderr || ''}${shared.stdout || ''}`, /site-hook/);
    }

    const cacheRoot = path.join(root, 'cache');
    const isolated = resolveParakeetPythonExecutable({
      pythonExe: sharedExe,
      backendPath: path.join(root, 'backend'),
      runtimeDir: path.join(root, 'runtime'),
      cacheRoot,
    });
    assert.notEqual(path.resolve(isolated), path.resolve(sharedExe));
    const home = path.dirname(isolated);
    for (const name of fs.readdirSync(home)) {
      if (!name.endsWith('._pth')) continue;
      const body = fs.readFileSync(path.join(home, name), 'utf8');
      assert.equal(body.split(/\r?\n/).some((line) => line.split('#')[0].trim() === 'import site'), false);
      assert.equal(body.split(/\r?\n/).includes('.'), false);
    }
    assert.equal(fs.existsSync(path.join(home, 'python314.dll')), true);
    fs.writeFileSync(path.join(home, 'sitecustomize.py'), 'raise SystemExit("private-hook")\n');
    const child = spawnSync(isolated, ['-S', '-P', '-c', 'import sys; print("alive", "sitecustomize" in sys.modules)'], {
      encoding: 'utf8',
    });
    assert.equal(child.status, 0, child.stderr);
    assert.match(child.stdout, /alive False/);

    const linkedDir = path.join(root, 'link');
    fs.mkdirSync(linkedDir);
    const linkedExe = path.join(linkedDir, path.basename(sharedExe));
    fs.symlinkSync(sharedExe, linkedExe);
    const linkedLaunch = resolveParakeetPythonExecutable({
      pythonExe: linkedExe,
      backendPath: path.join(root, 'backend'),
      runtimeDir: path.join(root, 'runtime'),
      cacheRoot,
    });
    assert.notEqual(path.resolve(linkedLaunch), path.resolve(linkedExe));
    assert.notEqual(path.resolve(linkedLaunch), path.resolve(sharedExe));

    const calls = [];
    const runtime = createPythonRuntime({
      app: {
        isPackaged: false,
        getPath() {
          return path.join(root, 'userData');
        },
      },
      spawn(exe, args) {
        calls.push({ exe, args });
        const proc = new EventEmitter();
        proc.pid = 1;
        return proc;
      },
      path,
      fs,
      dirname: root,
    });
    runtime.spawnParakeetPython(['-m', 'transcription.parakeet_bootstrap'], {
      pythonExe: sharedExe,
      runtimeDir: path.join(root, 'runtime'),
    });
    assert.notEqual(path.resolve(calls[0].exe), path.resolve(sharedExe));
    assert.deepEqual(calls[0].args.slice(0, 2), ['-S', '-P']);
    const launchedPth = resolveEmbeddedPythonPth(calls[0].exe, fs);
    assert.equal(launchedPth.endsWith('python314._pth'), true);
    assert.equal(
      fs.readFileSync(launchedPth, 'utf8').split(/\r?\n/).some((line) => line.split('#')[0].trim() === 'import site'),
      false,
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('private Windows embedded Python can import native stdlib without importing site', (t) => {
  const embedded = path.resolve(__dirname, '../../build/resources/python');
  const pythonExe = path.join(embedded, 'python.exe');
  const hasNativePyd = fs.existsSync(path.join(embedded, 'DLLs', '_ctypes.pyd'))
    || fs.existsSync(path.join(embedded, '_ctypes.pyd'));
  if (process.platform !== 'win32' || !hasNativePyd) {
    t.skip('prepared Windows standalone Python is unavailable');
    return;
  }
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'parakeet-embedded-'));
  try {
    const isolated = resolveParakeetPythonExecutable({
      pythonExe,
      backendPath: path.resolve(__dirname, '../../backend'),
      runtimeDir: path.join(root, 'runtime'),
      cacheRoot: path.join(root, 'cache'),
    });
    assert.notEqual(isolated, pythonExe);
    const child = spawnSync(isolated, ['-S', '-P', '-c',
      'import ctypes, ssl, sqlite3, sys; assert "site" not in sys.modules; assert not any("site-packages" in p for p in sys.path); assert all(p.lower() in [x.lower() for x in sys.path] for p in sys.argv[1:]); print(ctypes.sizeof(ctypes.c_void_p), ssl.OPENSSL_VERSION, sqlite3.sqlite_version)',
      embedded, ...(fs.existsSync(path.join(embedded, 'DLLs', '_ctypes.pyd')) ? [path.join(embedded, 'DLLs')] : []),
    ], { encoding: 'utf8' });
    assert.equal(child.status, 0, child.stderr);
    assert.match(child.stdout, /^8 /);
    const unchanged = fs.readFileSync(path.join(embedded, 'python314._pth'), 'utf8');
    assert.match(unchanged, /^import site$/m);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('an interpreter without a site-enabled ._pth is launched unchanged', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'parakeet-plain-'));
  try {
    const exe = path.join(root, 'python3.14');
    fs.writeFileSync(exe, '');
    fs.writeFileSync(path.join(root, 'python3.14._pth'), '# import site\n/opt/lib/python3.14\n');
    const cacheRoot = path.join(root, 'cache');
    assert.equal(resolveParakeetPythonExecutable({
      pythonExe: exe,
      backendPath: path.join(root, 'backend'),
      cacheRoot,
    }), exe);
    assert.equal(fs.existsSync(cacheRoot), false);
    assert.equal(resolveParakeetPythonExecutable({ pythonExe: 'python3' }), 'python3');

    const broken = path.join(root, 'broken');
    fs.mkdirSync(broken);
    const brokenExe = path.join(broken, 'python.exe');
    fs.writeFileSync(brokenExe, '');
    fs.writeFileSync(path.join(broken, 'python314._pth'), 'import site\n');
    assert.throws(
      () => resolveParakeetPythonExecutable({
        pythonExe: brokenExe,
        backendPath: path.join(root, 'backend'),
        cacheRoot: path.join(root, 'unused-cache'),
      }),
      (error) => error.code === 'PARAKEET_RUNTIME_INVALID',
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Astral Windows standalone Lib and DLLs stdlib layout isolates cleanly without site import', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'parakeet-astral-win-'));
  try {
    const winPython = path.join(root, 'resources', 'python');
    const libEncodings = path.join(winPython, 'Lib', 'encodings');
    const dllsDir = path.join(winPython, 'DLLs');
    fs.mkdirSync(libEncodings, { recursive: true });
    fs.mkdirSync(dllsDir, { recursive: true });
    fs.writeFileSync(path.join(dllsDir, '_ctypes.pyd'), '');
    fs.writeFileSync(path.join(winPython, 'python314.dll'), '');
    fs.writeFileSync(path.join(winPython, 'vcruntime140.dll'), '');
    const exePath = path.join(winPython, 'python.exe');
    fs.writeFileSync(exePath, '');
    fs.writeFileSync(
      path.join(winPython, 'python314._pth'),
      '../backend\n./Lib/site-packages\n./Lib\n./DLLs\n.\nimport site\n',
    );

    const cacheRoot = path.join(root, 'cache');
    const isolated = resolveParakeetPythonExecutable({
      pythonExe: exePath,
      backendPath: path.join(root, 'resources', 'backend'),
      runtimeDir: path.join(root, 'parakeet-runtime'),
      cacheRoot,
    });
    assert.notEqual(path.resolve(isolated), path.resolve(exePath));
    const isolatedDir = path.dirname(isolated);
    assert.equal(fs.existsSync(path.join(isolatedDir, 'python314.dll')), true);
    assert.equal(fs.existsSync(path.join(isolatedDir, 'vcruntime140.dll')), true);
    const isolatedPth = fs.readFileSync(path.join(isolatedDir, 'python314._pth'), 'utf8').trim().split(/\r?\n/);
    assert.ok(isolatedPth.includes(path.join(winPython, 'Lib')));
    assert.ok(isolatedPth.includes(dllsDir));
    assert.ok(isolatedPth.includes(path.join(root, 'resources', 'backend')));
    assert.ok(isolatedPth.includes(path.join(root, 'parakeet-runtime')));
    assert.equal(isolatedPth.includes('import site'), false);
    assert.equal(isolatedPth.includes('.'), false);
    const storePython = path.join(winPython, 'parakeet', 'python.exe');
    fs.mkdirSync(path.dirname(storePython));
    fs.writeFileSync(storePython, '');
    const storeOptions = {
      pythonExe: exePath, backendPath: path.join(root, 'resources', 'backend'),
      runtimeDir: path.join(root, 'resources', 'runtimes', 'parakeet'), cacheRoot,
    };
    const storePth = path.join(winPython, 'parakeet', 'python314._pth');
    fs.writeFileSync(storePth, 'import site\n');
    assert.throws(() => resolveParakeetPythonExecutable(storeOptions), { code: 'PARAKEET_RUNTIME_INVALID' });
    fs.writeFileSync(storePth, '../Lib\n../DLLs\n..\n../../backend\n../../runtimes/parakeet\n');
    assert.equal(resolveParakeetPythonExecutable(storeOptions), fs.realpathSync(storePython));

    const linkedResources = path.join(root, 'linked-resources');
    fs.symlinkSync(
      path.join(root, 'resources'),
      linkedResources,
      process.platform === 'win32' ? 'junction' : 'dir',
    );
    const linkedStoreOptions = {
      pythonExe: path.join(linkedResources, 'python', 'python.exe'),
      backendPath: path.join(linkedResources, 'backend'),
      runtimeDir: path.join(linkedResources, 'runtimes', 'parakeet'),
      cacheRoot,
    };
    fs.writeFileSync(storePth, 'import site\n');
    assert.throws(() => resolveParakeetPythonExecutable(linkedStoreOptions), { code: 'PARAKEET_RUNTIME_INVALID' });
    fs.writeFileSync(storePth, '../Lib\n../DLLs\n..\n../../backend\n../../runtimes/parakeet\n');
    assert.equal(resolveParakeetPythonExecutable(linkedStoreOptions), fs.realpathSync(storePython));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Parakeet allocation failures after startup warnings retain an actionable memory error', () => {
  const { buildParakeetProcessError } = require('../../src/main/parakeet-runtime');
  const sanitize = (value) => String(value).replace(/\s+/g, ' ').trim().slice(0, 300);
  for (const detail of [
    'onnxruntime BFCArena::AllocateRawInternal Failed to allocate memory for requested buffer of size 16777216',
    'CUDA error: out of memory',
    'std::bad_alloc',
    'MemoryError: Unable to allocate array',
  ]) {
    const error = buildParakeetProcessError(`${'startup warning '.repeat(40)}\n${detail}`, sanitize);
    assert.equal(error.code, 'PARAKEET_OUT_OF_MEMORY');
    assert.match(error.message, /Close other applications.*retry/);
    assert.match(error.message, /recording and previous transcript are preserved/);
  }
});

test('Parakeet process errors retain explicit runtime codes and do not misclassify missing libraries', () => {
  const { buildParakeetProcessError } = require('../../src/main/parakeet-runtime');
  const sanitize = (value) => String(value).slice(0, 300);
  const unavailable = buildParakeetProcessError('PARAKEET_GPU_UNAVAILABLE: CUDA admission failed.', sanitize);
  assert.equal(unavailable.code, 'PARAKEET_GPU_UNAVAILABLE');
  const missing = buildParakeetProcessError('Failed to load libcudnn.so: file not found.', sanitize);
  assert.equal(missing.code, 'PARAKEET_RUNTIME_INVALID');
  assert.match(missing.message, /libcudnn/);
});

test('verifyBundledParakeetRuntimeDir accepts valid trees and fails closed on missing, empty, symlink, or foreign ABI trees', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-bundled-parakeet-'));
  try {
    assert.throws(
      () => verifyBundledParakeetRuntimeDir(null),
      (error) => error.code === 'STORE_BUNDLED_RUNTIME_MISSING',
    );
    assert.throws(
      () => verifyBundledParakeetRuntimeDir(path.join(root, 'missing')),
      (error) => error.code === 'STORE_BUNDLED_RUNTIME_MISSING',
    );

    const fileInsteadOfDir = path.join(root, 'not-a-dir');
    fs.writeFileSync(fileInsteadOfDir, 'x');
    assert.throws(
      () => verifyBundledParakeetRuntimeDir(fileInsteadOfDir),
      (error) => error.code === 'STORE_BUNDLED_RUNTIME_MISSING',
    );

    const emptyDir = path.join(root, 'empty');
    fs.mkdirSync(path.join(emptyDir, 'subdir'), { recursive: true });
    assert.throws(
      () => verifyBundledParakeetRuntimeDir(emptyDir),
      (error) => error.code === 'STORE_BUNDLED_RUNTIME_MISSING',
    );

    const validDir = path.join(root, 'valid');
    fs.mkdirSync(path.join(validDir, 'onnxruntime', 'capi'), { recursive: true });
    fs.writeFileSync(path.join(validDir, 'onnxruntime', 'capi', 'ort.cpython-314-x86_64-linux-gnu.so'), 'ok');
    fs.writeFileSync(path.join(validDir, 'onnxruntime', 'capi', 'abi3_helper.abi3.so'), 'ok');
    const verified = verifyBundledParakeetRuntimeDir(validDir, { expectedPythonAbi: 'cp314' });
    assert.equal(verified.ok, true);
    assert.equal(verified.runtimeDir, fs.realpathSync(validDir));
    assert.equal(verified.fileCount, 2);

    const symlinkRoot = path.join(root, 'linked-root');
    fs.symlinkSync(validDir, symlinkRoot);
    assert.throws(
      () => verifyBundledParakeetRuntimeDir(symlinkRoot),
      (error) => error.code === 'STORE_BUNDLED_RUNTIME_MISSING',
    );

    const nestedSymlinkDir = path.join(root, 'nested-symlink');
    fs.mkdirSync(path.join(nestedSymlinkDir, 'pkg'), { recursive: true });
    fs.writeFileSync(path.join(nestedSymlinkDir, 'pkg', 'real.py'), 'ok');
    fs.symlinkSync(fileInsteadOfDir, path.join(nestedSymlinkDir, 'pkg', 'escape.py'));
    assert.throws(
      () => verifyBundledParakeetRuntimeDir(nestedSymlinkDir),
      (error) => error.code === 'PARAKEET_RUNTIME_INVALID',
    );

    const foreignAbiDir = path.join(root, 'foreign-abi');
    fs.mkdirSync(path.join(foreignAbiDir, 'pkg'), { recursive: true });
    fs.writeFileSync(path.join(foreignAbiDir, 'pkg', 'old.cpython-311-x86_64-linux-gnu.so'), 'old');
    assert.throws(
      () => verifyBundledParakeetRuntimeDir(foreignAbiDir, { expectedPythonAbi: 'cp314' }),
      (error) => error.code === 'PARAKEET_RUNTIME_INVALID'
        && error.abiMismatch === true
        && error.expectedPythonAbi === 'cp314'
        && Array.isArray(error.foundPythonAbis)
        && error.foundPythonAbis.includes('cp311'),
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('the Parakeet program stays offline whatever the user set', () => {
  for (const platform of ['linux', 'win32', 'darwin']) {
    const env = buildParakeetChildEnv({
      backendPath: '/b', runtimeDir: '/r', platform, baseEnv: { HF_HUB_OFFLINE: '0', TRANSFORMERS_OFFLINE: '0' },
    });
    assert.deepEqual([env.HF_HUB_OFFLINE, env.TRANSFORMERS_OFFLINE], ['1', '1'], platform);
  }
});

test('buildParakeetChildEnv respects an explicit numbaCacheDir override', () => {
  const customEnv = buildParakeetChildEnv({
    backendPath: '/app/backend',
    runtimeDir: '/app/resources/runtimes/parakeet',
    numbaCacheDir: '/tmp/user-data/numba-cache',
  });
  assert.equal(customEnv.NUMBA_CACHE_DIR, '/tmp/user-data/numba-cache');

  const defaultEnv = buildParakeetChildEnv({
    backendPath: '/app/backend',
    runtimeDir: '/app/runtime',
  });
  assert.equal(defaultEnv.NUMBA_CACHE_DIR, '/app/runtime-numba-cache');
});

test('Windows Parakeet spawn applies Store isolation even without CUDA directories', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-parakeet-store-spawn-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const calls = [];
  const runtime = createPythonRuntime({
    app: { isPackaged: false },
    spawn(exe, args, options) {
      calls.push(options);
      return new EventEmitter();
    },
    path,
    fs,
    dirname: root,
    platform: 'win32',
  });
  const options = { runtimeDir: path.join(root, 'parakeet'), windowsSystemCudaDirs: [] };
  runtime.spawnParakeetPython([], { ...options, storeMode: true });
  runtime.spawnParakeetPython([], options);
  assert.equal(calls[0].env.AVANEVIS_WINDOWS_STORE_MODE, '1');
  assert.match(calls[0].env.PATH, /^[A-Z]:\\[^;]+\\System32$/i);
  assert.equal(Object.keys(calls[0].env).filter((key) => key.toLowerCase() === 'path').length, 1);
  assert.equal(calls[0].storeMode, undefined);
  assert.equal(calls[1].env.AVANEVIS_WINDOWS_STORE_MODE, process.env.AVANEVIS_WINDOWS_STORE_MODE);
  // Direct Windows Parakeet spawns also lock PATH to System32 to avoid ambient CUDA DLL mixing.
  assert.match(calls[1].env.PATH, /^[A-Z]:\\[^;]+\\System32$/i);
  assert.equal(Object.keys(calls[1].env).filter((key) => key.toLowerCase() === 'path').length, 1);
});


test('Parakeet child env sets ORT telemetry opt-outs and CPU adapter helpers pass --bundled-site-packages and --probe-cpu', () => {
  const {
    buildParakeetBootstrapArgs,
    buildParakeetChildEnv,
    buildParakeetDeviceProbeArgs,
    isCpuParakeetAdapter,
    resolveBundledSitePackagesDir,
  } = require('../../src/main/parakeet-runtime');
  const { ADAPTERS } = require('../../src/main/transcription-engine-catalog');

  const env = buildParakeetChildEnv({
    backendPath: '/app/backend',
    runtimeDir: '/app/runtime',
    platform: 'linux',
    baseEnv: {},
  });
  assert.equal(env.ORT_DISABLE_TELEMETRY, '1');
  assert.equal(env.ORT_RUNNING_UNIT_TESTS, '1');

  assert.equal(isCpuParakeetAdapter(ADAPTERS.WINDOWS_CPU), true);
  assert.equal(isCpuParakeetAdapter(ADAPTERS.LINUX_CPU), true);
  assert.equal(isCpuParakeetAdapter(ADAPTERS.LINUX_CUDA), false);
  assert.equal(isCpuParakeetAdapter(ADAPTERS.MACOS_METAL), false);

  assert.deepEqual(buildParakeetDeviceProbeArgs('cpu'), ['--probe-cpu']);
  assert.deepEqual(buildParakeetDeviceProbeArgs('cuda'), ['--probe-device', 'cuda']);
  assert.deepEqual(buildParakeetDeviceProbeArgs('metal'), ['--probe-device', 'metal']);

  const cpuArgs = buildParakeetBootstrapArgs({
    backendPath: '/app/backend',
    runtimeDir: '/app/runtime',
    bundledSitePackages: '/app/python/lib/python3.14/site-packages',
    commandArgs: ['--probe-cpu'],
  });
  assert.equal(cpuArgs.includes('--bundled-site-packages'), true);

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-site-pkgs-'));
  try {
    const fakeExe = path.join(root, 'bin', 'python3');
    const sitePkgs = path.join(root, 'lib', 'python3.14', 'site-packages');
    fs.mkdirSync(path.dirname(fakeExe), { recursive: true });
    fs.mkdirSync(sitePkgs, { recursive: true });
    fs.writeFileSync(fakeExe, '');
    assert.equal(resolveBundledSitePackagesDir({ pythonExe: fakeExe, platform: 'linux' }), sitePkgs);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('hashFileSha256 waits for stream close before rejecting on abort', async () => {
  const stream = new EventEmitter();
  stream.closed = false;
  stream.readableEnded = false;
  let destroyed = false;
  stream.destroy = () => {
    destroyed = true;
  };
  const abortController = new AbortController();
  const promise = hashFileSha256('ignored', { createReadStream: () => stream }, abortController.signal);
  let settled = false;
  promise.then(() => { settled = true; }, () => { settled = true; });

  abortController.abort();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(destroyed, true);
  assert.equal(settled, false, 'must wait for close before rejecting so file handles are released');

  stream.closed = true;
  stream.emit('close');
  await assert.rejects(promise, { code: 'AI_ADDON_SETUP_CANCELLED' });
});

test('verifyRuntimeHashes parallel path verifies small and >4 MiB files, rejects hash mismatch, and honors duck-typed abort', async () => {
  const crypto = require('node:crypto');
  const { verifyRuntimeHashes } = require('../../src/main/parakeet-runtime');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-parakeet-parallel-'));
  try {
    const smallBuf = Buffer.from('small-parakeet-module\n');
    const largeBuf = Buffer.alloc(4 * 1024 * 1024 + 131072, 0x5a);
    const smallPath = path.join(root, 'pkg', 'small.py');
    const largePath = path.join(root, 'pkg', 'weights.bin');
    fs.mkdirSync(path.dirname(smallPath), { recursive: true });
    fs.writeFileSync(smallPath, smallBuf);
    fs.writeFileSync(largePath, largeBuf);

    const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
    const lock = {
      wheels: [{
        extractedFiles: [
          { path: 'pkg/small.py', sizeBytes: smallBuf.length, sha256: sha256(smallBuf) },
          { path: 'pkg/weights.bin', sizeBytes: largeBuf.length, sha256: sha256(largeBuf) },
        ],
      }],
    };

    await verifyRuntimeHashes(root, lock, fs);

    // Hash mismatch on one file fails closed with PARAKEET_RUNTIME_INVALID.
    const badLock = structuredClone(lock);
    badLock.wheels[0].extractedFiles[0].sha256 = '0'.repeat(64);
    await assert.rejects(
      () => verifyRuntimeHashes(root, badLock, fs),
      { code: 'PARAKEET_RUNTIME_INVALID' },
    );

    // Duck-typed cancel signal (not instanceof AbortSignal) works cleanly and wins over errors.
    const listeners = new Set();
    const duckSignal = {
      aborted: false,
      addEventListener(event, fn) {
        if (event === 'abort') listeners.add(fn);
      },
      removeEventListener(event, fn) {
        if (event === 'abort') listeners.delete(fn);
      },
      abort() {
        this.aborted = true;
        for (const fn of [...listeners]) fn();
      },
    };
    const pending = verifyRuntimeHashes(root, badLock, fs, duckSignal);
    duckSignal.abort();
    await assert.rejects(pending, { code: 'AI_ADDON_SETUP_CANCELLED' });
    assert.equal(listeners.size, 0, 'abort listener must be cleaned up');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('hashFileSha256 native path hashes small and >4 MiB files and rejects cleanly on abort', async () => {
  const crypto = require('node:crypto');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-native-hash-'));
  try {
    const smallBuf = Buffer.from('parakeet-config\n');
    const largeBuf = Buffer.alloc(4 * 1024 * 1024 + 65536, 0x3c);
    const smallFile = path.join(root, 'config.json');
    const largeFile = path.join(root, 'model.safetensors');
    fs.writeFileSync(smallFile, smallBuf);
    fs.writeFileSync(largeFile, largeBuf);

    const expectedSmall = crypto.createHash('sha256').update(smallBuf).digest('hex');
    const expectedLarge = crypto.createHash('sha256').update(largeBuf).digest('hex');
    assert.equal(await hashFileSha256(smallFile), expectedSmall);
    assert.equal(await hashFileSha256(largeFile), expectedLarge);

    const controller = new AbortController();
    controller.abort();
    await assert.rejects(hashFileSha256(largeFile, fs, controller.signal), { code: 'AI_ADDON_SETUP_CANCELLED' });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('output of Parakeet that cannot be used is not reported as a damaged runtime', () => {
  const { buildParakeetProcessError } = require('../../src/main/parakeet-runtime');
  const code = (text) => buildParakeetProcessError(text, String).code;
  const invalid = 'transcription.parakeet_segments.InvalidParakeetOutput: Token timestamp exceeds its audio bounds.';
  assert.equal(code(`Traceback (most recent call last):\n${invalid}`), 'PARAKEET_INVALID_OUTPUT');
  assert.equal(code(`${invalid}\nMemoryError`), 'PARAKEET_OUT_OF_MEMORY');
  assert.equal(code('ImportError: no module'), 'PARAKEET_RUNTIME_INVALID');
});

test('a private Python that was copied only half way is repaired', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-half-python-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, 'python');
  fs.mkdirSync(path.join(home, 'Lib'), { recursive: true });
  for (const [name, text] of [['Lib/os.py', ''], ['python314.zip', ''], ['python.exe', 'X'.repeat(1000)],
    ['python314.dll', 'D'.repeat(1000)], ['python314._pth', 'python314.zip\n.\nLib\nimport site\n']]) {
    fs.writeFileSync(path.join(home, name), text);
  }
  let copyFails = true;
  const fsModule = { ...fs,
    linkSync() { throw Object.assign(new Error('EXDEV'), { code: 'EXDEV' }); },
    copyFileSync(from, to) {
      if (copyFails && from.endsWith('.dll')) {
        fs.writeFileSync(to, 'D'.repeat(10));
        throw Object.assign(new Error('ENOSPC: no space left'), { code: 'ENOSPC' });
      }
      fs.copyFileSync(from, to);
    } };
  const resolve = () => resolveParakeetPythonExecutable({ pythonExe: path.join(home, 'python.exe'), backendPath: '/backend',
    runtimeDir: '/runtime', cacheRoot: path.join(root, 'cache'), fsModule });
  assert.throws(resolve, { code: 'ENOSPC' });
  const [folder] = fs.readdirSync(path.join(root, 'cache'));
  const copied = path.join(root, 'cache', folder);
  assert.deepEqual(fs.readdirSync(copied), ['python.exe'], 'no half file stays');
  // A version before this one could leave the half file under its final name.
  fs.writeFileSync(path.join(copied, 'python314.dll'), 'D'.repeat(10));
  copyFails = false;
  assert.equal(resolve(), path.join(copied, 'python.exe'));
  assert.equal(fs.readFileSync(path.join(copied, 'python314.dll'), 'utf8'), 'D'.repeat(1000));
  assert.equal(fs.readdirSync(copied).some((name) => name.endsWith('.tmp')), false);
  const before = fs.statSync(path.join(copied, 'python314.dll')).ino;
  resolve();
  assert.equal(fs.statSync(path.join(copied, 'python314.dll')).ino, before, 'a whole file is not copied again');
});
