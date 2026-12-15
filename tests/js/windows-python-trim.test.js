'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const {
  WINDOWS_PYTHON_PRUNE_RULES,
  WINDOWS_PYTHON_REQUIRED_PATHS,
  findWindowsPythonTrimViolations,
  listWindowsPythonPrunablePaths,
  matchWindowsPythonPrunablePath,
  trimWindowsPackagedPython,
} = require('../../build/windows-python-trim');
const {
  STORE_PARAKEET_PRUNE_RULES,
  findStoreParakeetTrimViolations,
  matchStoreParakeetPrunablePath,
  trimStoreParakeetRuntime,
} = require('../../build/store-parakeet-trim');
const { defineTrimRules } = require('../../build/windows-trim-engine');
const {
  WINDOWS_PYTHON_KEPT_FILES,
  WINDOWS_PYTHON_PRUNED_FILES,
  writeFiles,
  writeWindowsPythonTree,
} = require('./fixtures/windows-python-tree');

const ROOT = path.join(__dirname, '..', '..');
const PREPARE_RESOURCES_SOURCE = fs.readFileSync(path.join(ROOT, 'build', 'prepare-resources.js'), 'utf8');
const VERIFY_SCRIPT = path.join(ROOT, 'scripts', 'verify-windows-python-trim.js');

function withTempDir(prefix, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function listFiles(rootDir) {
  const files = [];
  const stack = [rootDir];
  while (stack.length > 0) {
    const current = stack.pop();
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const fullPath = path.join(current, entry.name);
      if (entry.isDirectory()) {
        stack.push(fullPath);
      } else {
        files.push(path.relative(rootDir, fullPath).split(path.sep).join('/'));
      }
    }
  }
  return files.sort();
}

function snapshotTree(rootDir) {
  const snapshot = {};
  for (const rel of listFiles(rootDir)) {
    const fullPath = path.join(rootDir, ...rel.split('/'));
    snapshot[rel] = {
      sha256: crypto.createHash('sha256').update(fs.readFileSync(fullPath)).digest('hex'),
      mtimeMs: fs.statSync(fullPath).mtimeMs,
    };
  }
  return snapshot;
}

function sorted(values) {
  return [...values].sort();
}

// --- Windows standalone Python ---------------------------------------------

test('trimWindowsPackagedPython removes PDBs, Tcl/Tk, GUI/dev stdlib, headers, setuptools and tests and keeps runtime files', () => {
  withTempDir('avanevis-win-trim-', (dir) => {
    const pythonDir = writeWindowsPythonTree(path.join(dir, 'python'), { withPrunable: true });
    assert.ok(findWindowsPythonTrimViolations(pythonDir).length > 0);

    const summary = trimWindowsPackagedPython(pythonDir);
    assert.deepEqual(listFiles(pythonDir), sorted(WINDOWS_PYTHON_KEPT_FILES));
    assert.deepEqual(findWindowsPythonTrimViolations(pythonDir), []);
    for (const gone of ['tcl', 'include', 'libs', 'Lib/tkinter', 'Lib/venv', 'Lib/test', `Lib/site-packages/setuptools`]) {
      assert.equal(fs.existsSync(path.join(pythonDir, ...gone.split('/'))), false, gone);
    }

    const byLabel = Object.fromEntries(summary.map((category) => [category.label, category]));
    assert.deepEqual(summary.map((category) => category.label), WINDOWS_PYTHON_PRUNE_RULES.map((rule) => rule.label));
    // A PDB inside a pruned tree is attributed to that tree, not double counted.
    assert.ok(byLabel['stdlib Tk GUI, IDLE, turtle, pydoc topic data, venv, ensurepip and test suite'].removed.includes('Lib/venv'));
    const pdbRemoved = byLabel['PDB debug symbols (*.pdb)'].removed;
    assert.equal(pdbRemoved.some((rel) => rel.startsWith('Lib/venv/')), false);
    assert.deepEqual(sorted(pdbRemoved), sorted([
      'DLLs/_ctypes.pdb',
      'DLLs/_testcapi.pdb',
      'DLLs/_tkinter.pdb',
      'DLLs/libcrypto-3-x64.pdb',
      'Lib/site-packages/somepkg/native.pdb',
      'python.pdb',
      'python3.pdb',
      'python314.pdb',
      'pythonw.pdb',
    ]));
    assert.deepEqual(sorted(byLabel['Tk extension module and Tcl/Tk DLLs (DLLs/)'].removed), [
      'DLLs/_tkinter.pyd',
      'DLLs/tcl86t.dll',
      'DLLs/tk86t.dll',
    ]);
    assert.deepEqual(sorted(byLabel['site-packages test suites (tests/)'].removed), [
      'Lib/site-packages/colorama/tests',
      'Lib/site-packages/fsspec/tests',
      'Lib/site-packages/numpy/_core/tests',
      'Lib/site-packages/numpy/tests',
    ]);
    const removedBytes = summary.reduce((total, category) => total + category.bytes, 0);
    const expectedBytes = WINDOWS_PYTHON_PRUNED_FILES.reduce((total, rel) => total + Buffer.byteLength(`fixture:${rel}\n`), 0);
    assert.equal(removedBytes, expectedBytes);
  });
});

test('trimWindowsPackagedPython is idempotent and upgrades a stale pre-L-3 prepared tree', () => {
  withTempDir('avanevis-win-trim-idem-', (dir) => {
    // Pre-L-3 prepare already removed Lib/test, Lib/idlelib, Lib/turtledemo and pip/ensurepip.
    const pythonDir = path.join(dir, 'python');
    writeWindowsPythonTree(pythonDir);
    writeFiles(pythonDir, WINDOWS_PYTHON_PRUNED_FILES.filter(
      (rel) => !/^Lib\/(?:test|idlelib|turtledemo|ensurepip)\//.test(rel),
    ));
    trimWindowsPackagedPython(pythonDir);
    assert.deepEqual(listFiles(pythonDir), sorted(WINDOWS_PYTHON_KEPT_FILES));

    const before = snapshotTree(pythonDir);
    const again = trimWindowsPackagedPython(pythonDir);
    assert.equal(again.every((category) => category.removed.length === 0 && category.bytes === 0), true);
    assert.deepEqual(snapshotTree(pythonDir), before);
  });
});

test('Windows trims match names case-insensitively on directories and files, and on a lowercase lib/ tree', () => {
  withTempDir('avanevis-win-trim-case-', (dir) => {
    const pythonDir = path.join(dir, 'python');
    writeWindowsPythonTree(pythonDir);
    const shouted = [
      'PYTHON314.PDB',
      'DLLs/_CTYPES.Pdb',
      'DLLs/_TKINTER.PYD',
      'DLLs/TCL86T.DLL',
      'TCL/tcl8.6/init.tcl',
      'Include/Python.h',
      'LIBS/python314.lib',
      'Lib/TkInter/__init__.py',
      'Lib/Turtle.py',
      'Lib/site-packages/SetupTools/__init__.py',
      'Lib/site-packages/numpy/Tests/test_x.py',
    ];
    writeFiles(pythonDir, shouted);
    // A lowercase lib/ (case-sensitive host, or a differently cased copy) is still Lib/.
    writeFiles(pythonDir, ['lib/idlelib/idle.py', 'lib/site-packages/numpy/linalg/tests/test_linalg.py', 'dlls/tk86t.dll']);

    const listed = listWindowsPythonPrunablePaths(pythonDir).flatMap((category) => category.paths);
    assert.ok(listed.length >= shouted.length);
    trimWindowsPackagedPython(pythonDir);
    for (const rel of [...shouted, 'lib/idlelib/idle.py', 'lib/site-packages/numpy/linalg/tests/test_linalg.py', 'dlls/tk86t.dll']) {
      assert.equal(fs.existsSync(path.join(pythonDir, ...rel.split('/'))), false, rel);
    }
    assert.deepEqual(findWindowsPythonTrimViolations(pythonDir), []);
  });

  // Archive/verifier view: any case, either separator.
  for (const [rel, expected] of [
    ['python314.pdb', true],
    ['PYTHON314.PDB', true],
    ['DLLs\\libssl-3-x64.PDB', true],
    ['dlls/_tkinter.pyd', true],
    ['DLLs/_tkinter.cp314-win_amd64.pyd', true],
    ['tcl90.dll', true],
    ['DLLs/tcl9tk90.dll', true],
    ['DLLs/libtommath.dll', true],
    ['DLLs/zlib1.dll', true],
    ['LIB\\TKINTER\\__init__.py', true],
    ['lib/site-packages/numpy/_core/TESTS/test_api.py', true],
    ['Lib\\site-packages\\setuptools-84.2.1.dist-info\\RECORD', true],
    ['include/Python.h', true],
    ['libs/python3.lib', true],
    ['tcl/tk8.6/tk.tcl', true],
    ['python314.dll', false],
    ['DLLs/_ctypes.pyd', false],
    ['DLLs/libcrypto-3-x64.dll', false],
    ['Lib/pydoc.py', false],
    ['Lib/unittest/__init__.py', false],
    ['Lib/turtle_helpers_not_turtle.py', false],
    ['Lib/site-packages/numpy/testing/__init__.py', false],
    ['Lib/site-packages/colorama/tests.py', false],
    ['Lib/site-packages/tests_helper/__init__.py', false],
    ['Lib/site-packages/numpy/pdb_notes.txt', false],
    ['Lib/tests/not_site_packages.py', false],
    ['Lib/__pycache__/os.cpython-314.pyc', false],
    ['Scripts/tqdm.exe', false],
  ]) {
    assert.equal(Boolean(matchWindowsPythonPrunablePath(rel)), expected, rel);
  }
});

test('matchWindowsPythonPrunablePath agrees with the directory trim on every fixture file', () => {
  withTempDir('avanevis-win-trim-agree-', (dir) => {
    const pythonDir = writeWindowsPythonTree(path.join(dir, 'python'), { withPrunable: true });
    const before = listFiles(pythonDir);
    trimWindowsPackagedPython(pythonDir);
    const after = new Set(listFiles(pythonDir));
    for (const rel of before) {
      assert.equal(Boolean(matchWindowsPythonPrunablePath(rel)), !after.has(rel), rel);
    }
  });
});

test('findWindowsPythonTrimViolations reports missing required runtime paths and a missing tree', () => {
  withTempDir('avanevis-win-trim-required-', (dir) => {
    const pythonDir = writeWindowsPythonTree(path.join(dir, 'python'));
    assert.deepEqual(findWindowsPythonTrimViolations(pythonDir), []);
    fs.rmSync(path.join(pythonDir, 'python314.dll'));
    fs.rmSync(path.join(pythonDir, 'Lib', 'site-packages', 'huggingface_hub'), { recursive: true });
    assert.deepEqual(findWindowsPythonTrimViolations(pythonDir), [
      'required path missing: python314.dll',
      'required path missing: Lib/site-packages/huggingface_hub/__init__.py',
    ]);
    assert.deepEqual(findWindowsPythonTrimViolations(pythonDir, { requiredPaths: [] }), []);

    const missing = path.join(dir, 'missing');
    assert.match(findWindowsPythonTrimViolations(missing)[0], /directory is missing/);
    assert.throws(() => trimWindowsPackagedPython(missing), /directory is missing/);
  });
  for (const required of WINDOWS_PYTHON_REQUIRED_PATHS) {
    assert.equal(matchWindowsPythonPrunablePath(required), null, required);
  }
});

test('verify-windows-python-trim CLI passes a trimmed unpacked tree and fails an untrimmed one', () => {
  withTempDir('avanevis-win-trim-cli-', (dir) => {
    const unpacked = path.join(dir, 'win-unpacked');
    const pythonDir = writeWindowsPythonTree(path.join(unpacked, 'resources', 'python'), { withPrunable: true });
    const failed = spawnSync(process.execPath, [VERIFY_SCRIPT, '--unpacked', unpacked], { encoding: 'utf8' });
    assert.equal(failed.status, 1);
    assert.match(failed.stderr, /PDB debug symbols \(\*\.pdb\) still present: python314\.pdb/);

    trimWindowsPackagedPython(pythonDir);
    const ok = spawnSync(process.execPath, [VERIFY_SCRIPT, '--unpacked', unpacked], { encoding: 'utf8' });
    assert.equal(ok.status, 0, ok.stderr);
    assert.match(ok.stdout, /\[verify-windows-python-trim\] OK/);

    const badArg = spawnSync(process.execPath, [VERIFY_SCRIPT, '--bogus'], { encoding: 'utf8' });
    assert.equal(badArg.status, 1);
  });
});

test('trim rule definitions reject ambiguous or case-sensitive rules', () => {
  assert.throws(() => defineTrimRules([{ label: 'x', dir: '', pattern: /\.pdb$/ }]), /case-insensitive/);
  assert.throws(() => defineTrimRules([{ label: 'x', dir: '', names: ['a'], pattern: /a/i }]), /exactly one/);
  assert.throws(() => defineTrimRules([{ label: 'x', dir: '', names: ['a'], kind: 'link' }]), /Unknown trim rule kind/);
  for (const rule of [...WINDOWS_PYTHON_PRUNE_RULES, ...STORE_PARAKEET_PRUNE_RULES]) {
    assert.ok(Object.isFrozen(rule), rule.label);
  }
});

test('prepare-resources applies Windows trims for fresh and existing Python and fingerprints the policy on win32 only', () => {
  assert.match(PREPARE_RESOURCES_SOURCE, /require\('\.\/windows-python-trim'\)/);
  assert.match(PREPARE_RESOURCES_SOURCE, /if \(IS_WINDOWS\) \{\s*(?:\/\/[^\n]*\n\s*)+applyWindowsPythonTrims\(\);\s*await stageWindowsCppRuntime\(\);\s*\}\s*if \(IS_LINUX\)/);
  // The old fresh-stage-only prune loop is replaced by the rule engine.
  assert.doesNotMatch(PREPARE_RESOURCES_SOURCE, /for \(const relPrune of \['Lib\/test'/);

  const prepare = require('../../build/prepare-resources');
  const withPlatform = (platform, fn) => {
    const descriptor = Object.getOwnPropertyDescriptor(process, 'platform');
    Object.defineProperty(process, 'platform', { ...descriptor, value: platform });
    try {
      return fn();
    } finally {
      Object.defineProperty(process, 'platform', descriptor);
    }
  };
  const win = withPlatform('win32', () => prepare.buildResourceManifest());
  assert.equal(typeof win.inputs.windowsPythonTrim, 'string');
  assert.equal(win.inputs.windowsPythonTrim.length, 64);
  assert.equal(Object.hasOwn(win.inputs, 'linuxPythonTrim'), false);
  assert.equal(prepare.manifestsMatch(win, withPlatform('win32', () => prepare.buildResourceManifest())), true);
  const changedPolicy = JSON.parse(JSON.stringify(win));
  changedPolicy.inputs.windowsPythonTrim = 'changed';
  assert.equal(prepare.manifestsMatch(win, changedPolicy), false);
  for (const platform of ['linux', 'darwin']) {
    const manifest = withPlatform(platform, () => prepare.buildResourceManifest());
    assert.equal(Object.hasOwn(manifest.inputs, 'windowsPythonTrim'), false, platform);
  }

  withTempDir('avanevis-win-trim-apply-', (dir) => {
    const pythonDir = writeWindowsPythonTree(path.join(dir, 'python'), { withPrunable: true });
    const log = console.log;
    console.log = () => {};
    try {
      prepare.applyWindowsPythonTrims(pythonDir);
    } finally {
      console.log = log;
    }
    assert.deepEqual(listFiles(pythonDir), sorted(WINDOWS_PYTHON_KEPT_FILES));
  });
});

// --- Store (MSIX) Parakeet runtime ------------------------------------------

const PARAKEET_KEPT_FILES = Object.freeze([
  'onnx_asr/__init__.py',
  'onnx_asr/preprocessors/nemo128.onnx',
  'onnx_asr/preprocessors/kaldi.onnx',
  'onnxruntime/__init__.py',
  'onnxruntime/capi/onnxruntime.dll',
  'onnxruntime/capi/onnxruntime_providers_cuda.dll',
  'onnxruntime/capi/onnxruntime_providers_shared.dll',
  'onnxruntime/capi/onnxruntime_pybind11_state.cp314-win_amd64.pyd',
  'onnxruntime/capi/onnxruntime_inference_collection.py',
  'onnxruntime/transformers/__init__.py',
  'onnxruntime/quantization/__init__.py',
  'onnxruntime/tools/__init__.py',
  'onnxruntime_gpu-1.23.2.dist-info/RECORD',
  'numpy/__init__.py',
  'numpy/__config__.py',
  'numpy/_core/_multiarray_umath.cp314-win_amd64.pyd',
  'numpy/testing/__init__.py',
  'numpy/typing/__init__.py',
  'numpy/_core/include/numpy/README.md',
  'numpy.libs/libscipy_openblas64_.dll',
  'sympy/__init__.py',
  'sympy/testing/__init__.py',
  'mpmath/__init__.py',
  'coloredlogs/__init__.py',
  'coloredlogs/tests.py',
  'humanfriendly/tests.py',
  'pyreadline3/__init__.py',
  'google/protobuf/__init__.py',
  'flatbuffers/__init__.py',
  'packaging/__init__.py',
]);

const PARAKEET_PRUNED_FILES = Object.freeze([
  'onnxruntime/capi/onnxruntime_providers_tensorrt.dll',
  'numpy/tests/test_public_api.py',
  'numpy/_core/tests/test_umath.py',
  'numpy/_core/tests/data/umath-validation-set-exp.csv',
  'numpy/linalg/tests/test_linalg.py',
  'numpy/__init__.pyi',
  'numpy/_core/include/numpy/ndarrayobject.h',
  'numpy/_core/include/numpy/npy_cpu.hpp',
  'numpy/_core/lib/npymath.lib',
  'numpy/random/lib/npyrandom.lib',
  'numpy/random/__init__.pxd',
  'numpy/f2py/src/fortranobject.h',
  'sympy/core/tests/test_basic.py',
  'sympy/polys/tests/test_polytools.py',
  'mpmath/tests/test_basic_ops.py',
]);

test('trimStoreParakeetRuntime prunes test suites, headers/stubs/link libs and the TensorRT provider only', () => {
  withTempDir('avanevis-store-parakeet-trim-', (dir) => {
    const parakeetDir = path.join(dir, 'parakeet');
    writeFiles(parakeetDir, [...PARAKEET_KEPT_FILES, ...PARAKEET_PRUNED_FILES]);
    const before = listFiles(parakeetDir);

    const summary = trimStoreParakeetRuntime(parakeetDir);
    assert.deepEqual(listFiles(parakeetDir), sorted(PARAKEET_KEPT_FILES));
    assert.deepEqual(findStoreParakeetTrimViolations(parakeetDir), []);
    const byLabel = Object.fromEntries(summary.map((category) => [category.label, category.removed]));
    assert.deepEqual(byLabel['unused ONNX Runtime TensorRT provider'], ['onnxruntime/capi/onnxruntime_providers_tensorrt.dll']);
    assert.deepEqual(sorted(byLabel['Parakeet test suites (tests/)']), [
      'mpmath/tests',
      'numpy/_core/tests',
      'numpy/linalg/tests',
      'numpy/tests',
      'sympy/core/tests',
      'sympy/polys/tests',
    ]);

    for (const rel of before) {
      assert.equal(Boolean(matchStoreParakeetPrunablePath(rel)), !PARAKEET_KEPT_FILES.includes(rel), rel);
    }

    const snapshot = snapshotTree(parakeetDir);
    assert.equal(trimStoreParakeetRuntime(parakeetDir).every((category) => category.removed.length === 0), true);
    assert.deepEqual(snapshotTree(parakeetDir), snapshot);
  });
});

test('Store Parakeet trim matching ignores case and separators', () => {
  for (const [rel, expected] of [
    ['onnxruntime\\capi\\ONNXRUNTIME_PROVIDERS_TENSORRT.DLL', true],
    ['OnnxRuntime/CAPI/onnxruntime_providers_tensorrt.dll', true],
    ['numpy\\Tests\\test_x.py', true],
    ['numpy/_core/include/numpy/NDARRAYOBJECT.H', true],
    ['numpy/_core/lib/NPYMATH.LIB', true],
    ['numpy/__init__.PYI', true],
    ['onnxruntime/capi/onnxruntime_providers_tensorrt.dll.txt', false],
    ['onnxruntime_providers_tensorrt.dll', false],
    ['onnxruntime/capi/onnxruntime_providers_cuda.dll', false],
    ['numpy.libs/libscipy_openblas64_.dll', false],
    ['coloredlogs/tests.py', false],
    ['numpy/testing/__init__.py', false],
    ['numpy/lib/__init__.py', false],
  ]) {
    assert.equal(Boolean(matchStoreParakeetPrunablePath(rel)), expected, rel);
  }
});
