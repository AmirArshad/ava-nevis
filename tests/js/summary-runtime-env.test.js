'use strict';

// The environment a llama.cpp process starts with: which library directories it
// may load from, and every refusal. Files are real and in a temp folder; an
// overlay stands in for what a test cannot make on every system (links, modes).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { comparableFsPath, comparableLinuxLibraryPathParts } = require('./comparable-fs-path');
const { getLinuxCudaDriverLibraryAllowlist } = require('../../src/main-process/linux-cuda-runtime-catalog');
const { getSummaryRuntimeDir } = require('../../src/ai-addon/manifest-paths');
const { buildSummaryRuntimeEnv } = require('../../src/ai-addon/summary-runtime-env');
const { AI_MODEL_CATALOG, getSummaryArtifactForPlatform, getSummaryRuntimeArtifactForPlatform } = require('../../src/ai-addon-state');

const DIRECT = { distributionMode: 'direct', isStoreBuild: false, allowsRuntimeCodeDownload: true };
const STORE = { distributionMode: 'store', isStoreBuild: true, allowsRuntimeCodeDownload: false };
const MODEL_ID = 'qwen3.5-9b-q4-k-m';
const WIN_ENV = { SystemRoot: 'C:\\WinTest' };
const SYSTEM32 = 'C:\\WinTest\\System32';
// Windows reports 0o666 for every folder, so the mode check does not apply there.
const SKIP_MODES = process.platform === 'win32';

function makeRoot(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'summary-env-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function makeDirs(root, ...names) {
  return names.map((name) => {
    const dir = path.join(root, name);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  });
}

// { [path]: { kind: 'file' | 'dir' | 'link', mode, real } } on top of the real files.
function overlayFs(entries, extra = {}) {
  const find = (target) => entries[path.resolve(String(target))];
  return {
    ...fs,
    lstatSync: (target, ...rest) => {
      const entry = find(target);
      if (!entry?.kind) return fs.lstatSync(target, ...rest);
      return {
        mode: entry.mode ?? 0o40755,
        isDirectory: () => entry.kind === 'dir',
        isFile: () => entry.kind === 'file',
        isSymbolicLink: () => entry.kind === 'link',
      };
    },
    realpathSync: (target) => find(target)?.real || fs.realpathSync(target),
    ...extra,
  };
}

// The driver folders of the system itself cannot be checked.
const refusingDriverFs = {
  ...fs,
  lstatSync: (target, ...rest) => {
    if (getLinuxCudaDriverLibraryAllowlist().includes(String(target))) throw new Error('driver folder refused');
    return fs.lstatSync(target, ...rest);
  },
};

function windowsEnv(options) {
  return buildSummaryRuntimeEnv({ platform: 'win32', arch: 'x64', distributionMode: DIRECT, baseEnv: WIN_ENV, ...options });
}

test('Windows clears every CUDA variable, whatever the search path comes from', (t) => {
  const root = makeRoot(t);
  const [cudaDir, runtimeDir] = makeDirs(root, 'cuda', 'runtime');
  const baseEnv = {
    ...WIN_ENV, cuda_path_v12_8: 'a', Cudnn_Path: 'b', CUDA_PATH_NOTES: 'c', OTHER: 'd',
  };
  const cleared = {
    CUDA_PATH: undefined, CUDNN_PATH: undefined, HIP_PATH: undefined, cuda_path_v12_8: undefined, Cudnn_Path: undefined,
  };
  const cases = {
    store: [{ distributionMode: STORE, windowsSystemCudaDirs: [cudaDir] }, `${cudaDir};${SYSTEM32}`],
    managed: [{ runtimeDir, windowsSystemCudaDirs: [cudaDir] }, `${runtimeDir};${SYSTEM32}`],
    system: [{ windowsSystemCudaDirs: [cudaDir] }, `${cudaDir};${SYSTEM32}`],
    neither: [{}, SYSTEM32],
  };
  for (const [name, [options, PATH]] of Object.entries(cases)) {
    // deepStrictEqual tells an undefined value from a missing key.
    assert.deepStrictEqual(windowsEnv({ ...options, baseEnv }), { ...cleared, PATH }, name);
  }
});

test('Windows takes the system folder from SystemRoot, or falls back to C:\\Windows', () => {
  const cases = [
    [null, 'C:\\Windows\\System32'],
    ['not an environment', 'C:\\Windows\\System32'],
    [{ SystemRoot: '   ' }, 'C:\\Windows\\System32'],
    [{ SystemRoot: 7 }, 'C:\\Windows\\System32'],
    [{ OTHER: 'C:\\Other' }, 'C:\\Windows\\System32'],
    [{ systemroot: ' D:/Win ' }, 'D:\\Win\\System32'],
    [{ SYSTEMROOT: '/mounted/windows' }, path.join('/mounted/windows', 'System32')],
  ];
  for (const [baseEnv, expected] of cases) {
    assert.equal(windowsEnv({ baseEnv }).PATH, expected, JSON.stringify(baseEnv));
  }
});

test('Windows keeps each verified CUDA folder once, in order, and skips the others', (t) => {
  const root = makeRoot(t);
  const [first, second] = makeDirs(root, 'first', 'second');
  const file = path.join(root, 'a-file');
  fs.writeFileSync(file, '');
  const windowsSystemCudaDirs = [path.join(root, 'missing'), first, file, second, first, `${first}${path.sep}`];
  for (const distributionMode of [STORE, DIRECT]) {
    assert.equal(windowsEnv({ distributionMode, windowsSystemCudaDirs }).PATH, `${first};${second};${SYSTEM32}`);
  }
  assert.equal(windowsEnv({ windowsSystemCudaDirs: first }).PATH, SYSTEM32, 'a plain string is not a list');
  assert.throws(() => windowsEnv({ distributionMode: STORE, windowsSystemCudaDirs: [file] }), {
    message: 'Summaries & Chat requires a compatible NVIDIA GPU and the CUDA 13 Toolkit in Microsoft Store builds.',
  });
  const withRuntime = { distributionMode: STORE, windowsSystemCudaDirs: [first], runtimeDir: second };
  assert.equal(windowsEnv(withRuntime).PATH, `${first};${SYSTEM32}`, 'the Store never uses a managed runtime');
  // The folders are checked through the given file system.
  const linked = overlayFs({ [first]: { kind: 'link' } });
  assert.equal(windowsEnv({ windowsSystemCudaDirs, fsModule: linked }).PATH, `${second};${SYSTEM32}`);
});

test('Windows finds the managed runtime: its extract folder first, then its own folder, then none', (t) => {
  const userDataDir = makeRoot(t);
  const artifact = getSummaryArtifactForPlatform(MODEL_ID, 'win32', 'x64');
  const current = getSummaryRuntimeArtifactForPlatform('win32', 'x64', AI_MODEL_CATALOG, MODEL_ID);
  const currentDir = getSummaryRuntimeDir(userDataDir, { ...artifact, runtimeArtifactId: current.id });
  const otherDir = getSummaryRuntimeDir(userDataDir, { ...artifact, runtimeArtifactId: 'other-runtime' });
  assert.notEqual(currentDir, otherDir);
  assert.equal(windowsEnv({ userDataDir, artifact }).PATH, SYSTEM32);

  makeDirs(currentDir, '.');
  assert.equal(windowsEnv({ userDataDir, artifact }).PATH, `${currentDir};${SYSTEM32}`);
  const [extractDir] = makeDirs(currentDir, 'extract');
  assert.equal(windowsEnv({ userDataDir, artifact }).PATH, `${extractDir};${SYSTEM32}`);
  const [otherExtract] = makeDirs(otherDir, 'extract');
  const withOther = { userDataDir, artifact, runtimeArtifact: { id: 'other-runtime' } };
  assert.equal(windowsEnv(withOther).PATH, `${otherExtract};${SYSTEM32}`, 'the given runtime wins over the catalog');
  assert.equal(windowsEnv({ ...withOther, runtimeDir: currentDir }).PATH, `${extractDir};${SYSTEM32}`, 'a given folder wins');

  assert.equal(windowsEnv({ userDataDir }).PATH, SYSTEM32, 'no model');
  assert.equal(windowsEnv({ artifact }).PATH, SYSTEM32, 'no profile folder');
  const linkedExtract = overlayFs({ [extractDir]: { kind: 'link' } });
  assert.equal(windowsEnv({ userDataDir, artifact, fsModule: linkedExtract }).PATH, `${currentDir};${SYSTEM32}`);
  const linkedBoth = overlayFs({ [extractDir]: { kind: 'link' }, [currentDir]: { kind: 'link' } });
  assert.equal(windowsEnv({ userDataDir, artifact, fsModule: linkedBoth }).PATH, SYSTEM32);
});

test('other systems: macOS needs nothing and Linux needs x86_64', () => {
  assert.deepEqual(buildSummaryRuntimeEnv({ platform: 'darwin', arch: 'arm64' }), {});
  assert.throws(() => buildSummaryRuntimeEnv({ platform: 'linux', arch: 'arm64' }), {
    message: 'Linux local summaries require x86_64.',
  });
});

// A Linux runtime with two library folders; the executable is in the first.
function linuxFixture(t, { cudaMajor = 13, libraryDirs = ['bin', 'cuda'], executableDir = 'bin' } = {}) {
  const root = makeRoot(t);
  const runtimeDir = path.join(root, 'runtime');
  const [extract, bin, cuda, driver] = makeDirs(
    root, 'runtime/extract', `runtime/extract/${executableDir}`, 'runtime/extract/cuda', 'driver',
  );
  const executable = path.join(bin, 'llama-cli');
  fs.writeFileSync(executable, '');
  const runtimeArtifact = {
    id: 'test-runtime', platform: 'linux', acceleration: 'cuda', cudaMajor, executableName: 'llama-cli',
    artifacts: [{}, ...libraryDirs.map((dynamicLibraryDir) => ({ dynamicLibraryDir }))],
  };
  const env = (options = {}) => buildSummaryRuntimeEnv({
    userDataDir: root, artifact: { modelId: MODEL_ID, platform: 'linux', arch: 'x64' }, runtimeArtifact, runtimeDir,
    platform: 'linux', arch: 'x64', distributionMode: DIRECT, driverLibraryDirs: [driver], ...options,
  });
  return { root, runtimeDir, extract, bin, cuda, driver, executable, runtimeArtifact, env };
}

function assertLibraryPath(env, expected, message) {
  assert.deepEqual(comparableLinuxLibraryPathParts(env.LD_LIBRARY_PATH), expected.map(comparableFsPath), message);
}

test('Linux CUDA 13 lists its own folders, then each absolute driver folder once', (t) => {
  const f = linuxFixture(t, { libraryDirs: ['cuda', 'bin', 'cuda'] });
  const driverLibraryDirs = ['', null, 'relative/dir', f.driver, f.cuda, f.driver];
  const env = f.env({ driverLibraryDirs });
  assertLibraryPath(env, [f.cuda, f.bin, f.driver]);
  assert.deepEqual(Object.keys(env).sort(), ['AVANEVIS_LLAMA_CUDA_LIBRARY_ROOT', 'AVANEVIS_LLAMA_CUDA_MAJOR', 'LD_LIBRARY_PATH']);
  assert.equal(comparableFsPath(env.AVANEVIS_LLAMA_CUDA_LIBRARY_ROOT), comparableFsPath(f.extract));
  assertLibraryPath(f.env({ driverLibraryDirs: 'not a list' }), [f.cuda, f.bin]);
});

test('Linux puts the folder of the executable first when no archive names it', (t) => {
  const f = linuxFixture(t, { libraryDirs: ['cuda'], executableDir: 'elsewhere' });
  assertLibraryPath(f.env(), [f.bin, f.cuda, f.driver]);
});

test('Linux takes the runtime of the catalog when none is given', (t) => {
  const userDataDir = makeRoot(t);
  const artifact = getSummaryArtifactForPlatform(MODEL_ID, 'linux', 'x64');
  const runtime = getSummaryRuntimeArtifactForPlatform('linux', 'x64', AI_MODEL_CATALOG, MODEL_ID);
  const extract = path.join(getSummaryRuntimeDir(userDataDir, { ...artifact, runtimeArtifactId: runtime.id }), 'extract');
  const dirs = makeDirs(extract, ...runtime.artifacts.map((archive) => archive.dynamicLibraryDir).filter(Boolean));
  fs.writeFileSync(path.join(dirs[0], 'llama-cli'), '');
  const env = buildSummaryRuntimeEnv({ userDataDir, artifact, platform: 'linux', arch: 'x64', driverLibraryDirs: [] });
  assertLibraryPath(env, dirs);
});

test('Linux goes on without driver folders when they cannot be read safely', (t) => {
  const cuda13 = linuxFixture(t);
  assertLibraryPath(cuda13.env({ driverLibraryDirs: null, fsModule: refusingDriverFs }), [cuda13.bin, cuda13.cuda]);

  const cuda12 = linuxFixture(t, { cudaMajor: 12 });
  const managed = makeDirs(cuda12.root, 'ai-addons/cuda/python/nvidia/cublas/lib', 'ai-addons/cuda/python/nvidia/cudnn/lib');
  assertLibraryPath(cuda12.env({ driverLibraryDirs: null, fsModule: refusingDriverFs }), [cuda12.bin, cuda12.cuda, ...managed]);
});

test('Linux finds the driver folder of the system when none is given', (t) => {
  const systemDir = path.resolve('/usr/lib64');
  assert.ok(getLinuxCudaDriverLibraryAllowlist().includes('/usr/lib64'));
  const missing = () => { throw Object.assign(new Error('missing'), { code: 'ENOENT' }); };
  const isDriverDir = (target) => getLinuxCudaDriverLibraryAllowlist().includes(String(target));
  const only = overlayFs({ [systemDir]: { kind: 'dir', real: systemDir } });
  const fsModule = {
    ...only,
    accessSync: missing, // not writable, also when the tests run as root
    lstatSync: (target, ...rest) => (isDriverDir(target) && target !== '/usr/lib64' ? missing() : only.lstatSync(target, ...rest)),
  };
  const cuda12 = linuxFixture(t, { cudaMajor: 12 });
  makeDirs(cuda12.root, 'ai-addons/cuda/python/nvidia/cublas/lib', 'ai-addons/cuda/python/nvidia/cudnn/lib');
  for (const { env } of [linuxFixture(t), cuda12, storeFixture(t)]) {
    assert.ok(env({ driverLibraryDirs: null, fsModule }).LD_LIBRARY_PATH.endsWith(systemDir));
  }
});

test('Linux CUDA 12 ends with the managed CUDA folders and the driver', (t) => {
  const f = linuxFixture(t, { cudaMajor: 12 });
  const managed = makeDirs(f.root, 'ai-addons/cuda/python/nvidia/cublas/lib', 'ai-addons/cuda/python/nvidia/cudnn/lib');
  const env = f.env();
  assertLibraryPath(env, [f.bin, f.cuda, ...managed, f.driver]);
  assert.deepEqual(Object.keys(env), ['LD_LIBRARY_PATH']);
});

test('Linux refuses a file system that cannot resolve paths, and a runtime that is not there', (t) => {
  const f = linuxFixture(t);
  for (const missing of ['realpathSync', 'existsSync']) {
    assert.throws(() => f.env({ fsModule: { ...fs, [missing]: undefined } }), {
      message: 'File system cannot resolve the managed Linux summary runtime.',
    }, missing);
  }
  assert.throws(() => f.env({ runtimeDir: path.join(f.root, 'nowhere') }), {
    message: 'Managed Linux summary runtime is not installed.',
  });
  fs.rmSync(f.executable);
  assert.throws(() => f.env(), { message: 'Managed Linux summary runtime executable is not installed.' });
});

test('Linux refuses a library folder that is unsafe, not a folder or outside the runtime', (t) => {
  for (const dir of ['/usr/lib', '../outside', 'cuda/../../outside', '\\usr\\lib', 'cuda\\..\\..\\outside']) {
    assert.throws(() => linuxFixture(t, { libraryDirs: [dir] }).env(), { message: 'Summary runtime library path is unsafe.' }, dir);
  }
  const f = linuxFixture(t);
  const refuse = (entry, message) => assert.throws(() => f.env({ fsModule: overlayFs({ [f.cuda]: entry }) }), message);
  refuse({ kind: 'link' }, /symbolic link/i);
  refuse({ kind: 'file' }, { message: 'Summary runtime library path is not a directory.' });
  for (const real of [path.dirname(f.extract), path.join(f.root, 'driver')]) {
    refuse({ real }, { message: 'Summary runtime library path escaped its managed extraction directory.' });
  }
  assert.throws(() => linuxFixture(t, { libraryDirs: ['missing'] }).env(), /summary runtime library directory does not exist/);
});

test('Linux refuses an executable that is not a plain file inside the runtime', (t) => {
  const f = linuxFixture(t, { libraryDirs: ['cuda'], executableDir: 'elsewhere' });
  const refuse = (target, entry, message) => (
    assert.throws(() => f.env({ fsModule: overlayFs({ [target]: entry }) }), message)
  );
  refuse(f.bin, { kind: 'link' }, /symbolic link/i);
  refuse(f.bin, { kind: 'file' }, { message: 'Summary runtime executable directory is not a directory.' });
  refuse(f.bin, { real: f.driver }, { message: 'Summary runtime executable directory escaped its managed extraction directory.' });
  refuse(f.executable, { kind: 'link' }, /symbolic link/i);
  refuse(f.executable, { kind: 'dir' }, { message: 'Summary runtime executable is not a regular file.' });
  refuse(f.executable, { real: path.join(f.driver, 'llama-cli') }, {
    message: 'Summary runtime executable escaped its managed extraction directory.',
  });
});

test('Linux names every library file that is not pinned', (t) => {
  const f = linuxFixture(t);
  f.runtimeArtifact.artifacts[1].requiredFiles = [{ path: 'bin/libpinned.so' }];
  for (const [dir, name] of [[f.bin, 'libpinned.so'], [f.bin, 'libone.so'], [f.cuda, 'libtwo.so.1']]) {
    fs.writeFileSync(path.join(dir, name), '');
  }
  assert.throws(() => f.env(), { message: 'Unexpected summary runtime loader files: bin/libone.so, cuda/libtwo.so.1' });
});

test('Linux checks the folder of the executable for unpinned library files too', (t) => {
  const f = linuxFixture(t, { libraryDirs: ['cuda'], executableDir: 'elsewhere' });
  fs.writeFileSync(path.join(f.bin, 'libone.so'), '');
  assert.throws(() => f.env(), { message: 'Unexpected summary runtime loader files: elsewhere/libone.so' });
});

test('Linux refuses a world-writable library or executable folder', { skip: SKIP_MODES }, (t) => {
  const f = linuxFixture(t, { libraryDirs: ['cuda'], executableDir: 'elsewhere' });
  const refuse = (target, message) => (
    assert.throws(() => f.env({ fsModule: overlayFs({ [target]: { kind: 'dir', mode: 0o40777 } }) }), { message })
  );
  refuse(f.cuda, 'Summary runtime library directory must not be world-writable.');
  refuse(f.bin, 'Summary runtime executable directory must not be world-writable.');
});

function storeFixture(t) {
  const resourcesPath = makeRoot(t);
  const [runtimeDir, driver] = makeDirs(resourcesPath, 'runtimes/llama-cpp/bin', 'driver');
  fs.writeFileSync(path.join(runtimeDir, 'llama-cli'), '');
  const env = (options = {}) => buildSummaryRuntimeEnv({
    platform: 'linux', arch: 'x64', distributionMode: STORE, resourcesPath, driverLibraryDirs: [driver],
    runtimeArtifact: { id: 'store-runtime' }, ...options,
  });
  return { resourcesPath, runtimeDir, driver, env };
}

test('Linux Store runs from the bundled runtime and adds only the driver folders', (t) => {
  const f = storeFixture(t);
  const env = f.env({ driverLibraryDirs: [f.driver, ''] });
  assertLibraryPath(env, [f.runtimeDir, f.driver]);
  assert.deepEqual(Object.keys(env), ['LD_LIBRARY_PATH']);
  assertLibraryPath(f.env({ driverLibraryDirs: 'not a list' }), [f.runtimeDir]);
  assertLibraryPath(f.env({ driverLibraryDirs: null, fsModule: refusingDriverFs }), [f.runtimeDir]);
});

test('Linux Store looks for the executable name of the runtime', (t) => {
  const f = storeFixture(t);
  const runtimeArtifact = { id: 'store-runtime', executableName: 'other-cli' };
  assert.throws(() => f.env({ runtimeArtifact }), { message: 'Bundled Store llama.cpp runtime is missing other-cli.' });
  const [otherDir] = makeDirs(f.resourcesPath, 'runtimes/llama-cpp/other');
  fs.writeFileSync(path.join(otherDir, 'other-cli'), '');
  assertLibraryPath(f.env({ runtimeArtifact }), [otherDir, f.driver]);
});

test('Linux Store refuses a bundled runtime that is missing or holds a link in place of the server', (t) => {
  const f = storeFixture(t);
  const server = path.join(f.runtimeDir, 'llama-server');
  fs.writeFileSync(server, '');
  assertLibraryPath(f.env(), [f.runtimeDir, f.driver]);
  assert.throws(() => f.env({ fsModule: overlayFs({ [server]: { kind: 'link' } }) }), {
    message: 'Bundled llama.cpp runtime must not contain symbolic links: llama-server',
  });
  assert.throws(() => f.env({ resourcesPath: path.join(f.resourcesPath, 'nowhere') }), {
    message: 'The bundled Store llama.cpp runtime directory is missing.',
  });
});

test('Linux Store refuses a world-writable executable folder', { skip: SKIP_MODES }, (t) => {
  const f = storeFixture(t);
  assert.throws(() => f.env({ fsModule: overlayFs({ [f.runtimeDir]: { kind: 'dir', mode: 0o40777 } }) }), {
    message: 'Summary runtime executable directory must not be world-writable.',
  });
});
