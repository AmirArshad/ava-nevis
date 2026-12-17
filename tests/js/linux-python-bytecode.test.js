'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const {
  LINUX_PYTHON_BYTECODE_COMPILE_FAILURE_ALLOWLIST,
  LINUX_PYTHON_PYC_MAGIC_HEX,
  LINUX_PYTHON_PYC_UNCHECKED_HASH_FLAGS,
  classifyLinuxPythonBytecodeCompileFailures,
  compileLinuxPackagedPythonBytecode,
  findLinuxPythonBytecodeHashMismatches,
  inspectLinuxPythonBytecode,
  readPycHeader,
} = require('../../build/linux-python-bytecode');

const ROOT = path.join(__dirname, '..', '..');
const PREPARE_RESOURCES_SOURCE = fs.readFileSync(path.join(ROOT, 'build', 'prepare-resources.js'), 'utf8');
const STDLIB = 'lib/python3.14';
const SITE = `${STDLIB}/site-packages`;

/** Absolute path of a CPython 3.14 interpreter (repo .venv first), or null. */
function findPython314() {
  if (process.platform === 'win32') {
    return null;
  }
  const candidates = [
    process.env.AVANEVIS_TEST_PYTHON314,
    path.join(ROOT, '.venv', 'bin', 'python'),
    'python3.14',
    'python3',
  ].filter(Boolean);
  for (const candidate of candidates) {
    const result = spawnSync(candidate, ['-c', 'import sys; print(sys.implementation.cache_tag); print(sys.executable)'], {
      encoding: 'utf8',
    });
    const lines = String(result.stdout || '').trim().split('\n');
    if (result.status === 0 && lines[0] === 'cpython-314' && lines[1]) {
      return path.isAbsolute(candidate) ? candidate : lines[1];
    }
  }
  return null;
}

const PYTHON314 = findPython314();
const skipReason = PYTHON314 ? false : 'needs a CPython 3.14 interpreter (repo .venv or python3.14)';

function writeFile(filePath, contents = 'x') {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, contents);
}

function withTempDir(prefix, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const SOURCES = Object.freeze({
  [`${STDLIB}/mod.py`]: 'VALUE = {"a", "b", "c"}\n\ndef f(x):\n    return x in {"p", "q", "r"}\n',
  [`${STDLIB}/pkg/__init__.py`]: 'from .sub import answer\n',
  [`${STDLIB}/pkg/sub.py`]: '# -*- coding: latin-1 -*-\nanswer = 42\nname = "caf\xe9"\n',
  [`${SITE}/thirdparty/__init__.py`]: 'import mod\nCHECK = mod.f("q")\n',
});

function pycPathFor(sourcePath) {
  return path.join(path.dirname(sourcePath), '__pycache__', `${path.basename(sourcePath, '.py')}.cpython-314.pyc`);
}

/** A fake Python root: lib/python3.14 sources plus the debris pip and older builds leave behind. */
function makeSourceTree(pythonDir, { debris = true } = {}) {
  for (const [rel, contents] of Object.entries(SOURCES)) {
    writeFile(path.join(pythonDir, ...rel.split('/')), Buffer.from(contents, 'latin1'));
  }
  if (debris) {
    const stdlib = path.join(pythonDir, ...STDLIB.split('/'));
    // Timestamp-based pyc as pip writes it (flags 0), plus files the build must drop.
    writeFile(pycPathFor(path.join(stdlib, 'mod.py')), Buffer.concat([Buffer.from(LINUX_PYTHON_PYC_MAGIC_HEX, 'hex'), Buffer.alloc(12), Buffer.from('stale')]));
    writeFile(path.join(stdlib, '__pycache__', 'gone.cpython-314.pyc'), 'orphan');
    writeFile(path.join(stdlib, '__pycache__', 'mod.cpython-314.opt-1.pyc'), 'optimized');
    writeFile(path.join(stdlib, '__pycache__', 'mod.cpython-312.pyc'), 'other tag');
    writeFile(path.join(stdlib, 'removed_pkg', '__pycache__', 'x.cpython-314.pyc'), 'orphan dir');
  }
  return pythonDir;
}

function compile(pythonDir, options = {}) {
  return compileLinuxPackagedPythonBytecode(pythonDir, { pythonExecutable: PYTHON314, ...options });
}

/** Hashes computed by the real interpreter, keyed like inspect entries. */
function realSourceHashes(pythonDir, entries) {
  const result = spawnSync(PYTHON314, ['-I', '-B', '-c', [
    'import importlib.util, json, os, sys',
    'request = json.load(sys.stdin)',
    'print(json.dumps({rel: importlib.util.source_hash(open(os.path.join(request["root"], rel), "rb").read()).hex() for rel in request["sources"]}))',
  ].join('; ')], {
    input: JSON.stringify({ root: pythonDir, sources: entries.map((entry) => entry.source) }),
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

function snapshotTree(rootDir) {
  const snapshot = {};
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const fullPath = path.join(dir, entry.name);
      const rel = path.relative(rootDir, fullPath).split(path.sep).join('/');
      if (entry.isDirectory()) {
        snapshot[`${rel}/`] = 'dir';
        walk(fullPath);
      } else {
        const stat = fs.statSync(fullPath);
        snapshot[rel] = `${fs.readFileSync(fullPath).toString('base64')}:${stat.mtimeMs}:${stat.ino}`;
      }
    }
  };
  walk(rootDir);
  return snapshot;
}

test('compile reconciles a stale tree to unchecked-hash bytecode the real interpreter loads', { skip: skipReason }, () => {
  withTempDir('avanevis-pyc-compile-', (dir) => {
    const pythonDir = makeSourceTree(path.join(dir, 'python'));
    const summary = compile(pythonDir);
    assert.equal(summary.sources, 4);
    assert.equal(summary.compiled, 4);
    assert.equal(summary.written, 4);
    assert.equal(summary.unchanged, 0);
    assert.equal(summary.removed, 4);
    assert.deepEqual(summary.failures, []);
    assert.equal(fs.existsSync(path.join(pythonDir, STDLIB, 'removed_pkg', '__pycache__')), false);

    const { violations, entries } = inspectLinuxPythonBytecode(pythonDir);
    assert.deepEqual(violations, []);
    assert.equal(entries.length, 4);
    for (const entry of entries) {
      const header = readPycHeader(path.join(pythonDir, ...entry.pyc.split('/')));
      assert.equal(header.magicHex, LINUX_PYTHON_PYC_MAGIC_HEX);
      assert.equal(header.flags, LINUX_PYTHON_PYC_UNCHECKED_HASH_FLAGS);
      // No build path is embedded: co_filename is relative to the Python root.
      const bytes = fs.readFileSync(path.join(pythonDir, ...entry.pyc.split('/')));
      assert.equal(bytes.includes(Buffer.from(dir)), false, entry.pyc);
    }
    assert.deepEqual(findLinuxPythonBytecodeHashMismatches(entries, realSourceHashes(pythonDir, entries)), []);

    // The interpreter imports from the .pyc even after every source mtime changes
    // (what electron-builder's copy does), and writes nothing.
    const future = new Date(Date.now() + 86400000);
    for (const rel of Object.keys(SOURCES)) {
      fs.utimesSync(path.join(pythonDir, ...rel.split('/')), future, future);
    }
    const before = snapshotTree(pythonDir);
    const run = spawnSync(PYTHON314, ['-I', '-B', '-v', '-c', [
      'import sys',
      `sys.path[:0] = [${JSON.stringify(path.join(pythonDir, STDLIB))}, ${JSON.stringify(path.join(pythonDir, ...SITE.split('/')))}]`,
      'import pkg, thirdparty',
      'assert pkg.answer == 42 and thirdparty.CHECK is True',
      'assert pkg.sub.name == "caf\\xe9"',
      'assert pkg.sub.__spec__.origin.endswith("sub.py")',
    ].join('; ')], { encoding: 'utf8' });
    assert.equal(run.status, 0, run.stderr);
    for (const rel of Object.keys(SOURCES)) {
      const pyc = pycPathFor(path.join(pythonDir, ...rel.split('/')));
      assert.ok(run.stderr.includes(`code object from '${pyc}'`), `${rel} should load from bytecode`);
    }
    assert.doesNotMatch(run.stderr, /bytecode is stale/);
    assert.deepEqual(snapshotTree(pythonDir), before);
  });
});

test('compile is idempotent and deterministic across checkout locations', { skip: skipReason }, () => {
  withTempDir('avanevis-pyc-idem-', (dir) => {
    const first = makeSourceTree(path.join(dir, 'a', 'python'));
    const second = makeSourceTree(path.join(dir, 'elsewhere', 'deeper', 'python'), { debris: false });
    compile(first);
    const before = snapshotTree(first);
    const again = compile(first);
    assert.equal(again.written, 0);
    assert.equal(again.removed, 0);
    assert.equal(again.unchanged, 4);
    // Byte-identical, and untouched files keep their mtimes and inodes.
    assert.deepEqual(snapshotTree(first), before);

    compile(second);
    for (const rel of Object.keys(SOURCES)) {
      const pyc = (root) => fs.readFileSync(pycPathFor(path.join(root, ...rel.split('/'))));
      assert.deepEqual(pyc(second), pyc(first), rel);
    }
  });
});

test('a source edit is caught by the hash check and fixed by the next reconcile', { skip: skipReason }, () => {
  withTempDir('avanevis-pyc-edit-', (dir) => {
    const pythonDir = makeSourceTree(path.join(dir, 'python'), { debris: false });
    compile(pythonDir);
    const subPath = path.join(pythonDir, STDLIB, 'pkg', 'sub.py');
    fs.writeFileSync(subPath, 'answer = 43\n');
    const { violations, entries } = inspectLinuxPythonBytecode(pythonDir);
    assert.deepEqual(violations, [], 'the static view cannot see a stale unchecked hash');
    const mismatches = findLinuxPythonBytecodeHashMismatches(entries, realSourceHashes(pythonDir, entries));
    assert.equal(mismatches.length, 1);
    assert.match(mismatches[0], /bytecode does not match its source .*lib\/python3\.14\/pkg\/__pycache__\/sub\.cpython-314\.pyc/);

    const summary = compile(pythonDir);
    assert.equal(summary.written, 1);
    assert.equal(summary.unchanged, 3);
    const fixed = inspectLinuxPythonBytecode(pythonDir).entries;
    assert.deepEqual(findLinuxPythonBytecodeHashMismatches(fixed, realSourceHashes(pythonDir, fixed)), []);

    fs.rmSync(subPath);
    assert.match(inspectLinuxPythonBytecode(pythonDir).violations.join('\n'), /orphan bytecode without source: lib\/python3\.14\/pkg\/__pycache__\/sub\.cpython-314\.pyc/);
    assert.equal(compile(pythonDir).removed, 1);
    assert.deepEqual(inspectLinuxPythonBytecode(pythonDir).violations, []);
  });
});

test('compile failures fail the build unless allowlisted, and allowlisted sources ship without bytecode', { skip: skipReason }, () => {
  withTempDir('avanevis-pyc-fail-', (dir) => {
    const pythonDir = makeSourceTree(path.join(dir, 'python'), { debris: false });
    const py2 = `${SITE}/thirdparty/samples/py2_sample.py`;
    const nul = `${STDLIB}/nul_bytes.py`;
    writeFile(path.join(pythonDir, ...py2.split('/')), 'print "python 2"\n');
    writeFile(path.join(pythonDir, ...nul.split('/')), Buffer.from('x = 1\0\n'));
    // A stale pyc for an uncompilable source must not survive.
    writeFile(pycPathFor(path.join(pythonDir, ...py2.split('/'))), 'stale');

    assert.throws(
      () => compile(pythonDir),
      /failed to compile and are not allowlisted in build\/linux-python-bytecode\.js \(2\): .*nul_bytes\.py \((?:SyntaxError|ValueError).*py2_sample\.py \(SyntaxError/,
    );

    const allowlist = { [py2]: 'Python 2 sample', [nul]: 'fixture', [`${STDLIB}/fixed_since.py`]: 'compiles now' };
    const summary = compile(pythonDir, { allowlist });
    assert.deepEqual(summary.allowed.map((failure) => failure.path).sort(), [nul, py2].sort());
    assert.deepEqual(summary.unexpected, []);
    assert.deepEqual(summary.unusedAllowlist, [`${STDLIB}/fixed_since.py`]);
    assert.equal(summary.compiled, 4);
    assert.equal(fs.existsSync(pycPathFor(path.join(pythonDir, ...py2.split('/')))), false);

    assert.deepEqual(inspectLinuxPythonBytecode(pythonDir, { allowlist }).violations, []);
    assert.match(
      inspectLinuxPythonBytecode(pythonDir).violations.join('\n'),
      /shipped source has no bytecode: lib\/python3\.14\/site-packages\/thirdparty\/samples\/py2_sample\.py/,
    );
  });
});

test('compile refuses sourceless bytecode outside __pycache__', { skip: skipReason }, () => {
  withTempDir('avanevis-pyc-sourceless-', (dir) => {
    const pythonDir = makeSourceTree(path.join(dir, 'python'), { debris: false });
    writeFile(path.join(pythonDir, STDLIB, 'legacy.pyc'), 'sourceless');
    assert.throws(() => compile(pythonDir), /unexpected sourceless \.pyc outside __pycache__: lib\/python3\.14\/legacy\.pyc/);
  });
});

test('compile runs the bundled interpreter in a clean, deterministic, non-writing configuration', () => {
  withTempDir('avanevis-pyc-mock-', (dir) => {
    const pythonDir = path.join(dir, 'python');
    const calls = [];
    const summary = {
      magic: LINUX_PYTHON_PYC_MAGIC_HEX,
      cacheTag: 'cpython-314',
      sources: 1,
      compiled: 1,
      written: 1,
      unchanged: 0,
      removed: 0,
      pycBytes: 10,
      failures: [],
    };
    const ok = (command, args, options) => {
      calls.push({ command, args, options });
      return { status: 0, stdout: `${JSON.stringify(summary)}\n`, stderr: '' };
    };
    compileLinuxPackagedPythonBytecode(pythonDir, { spawnSyncFn: ok });
    const [call] = calls;
    assert.equal(call.command, path.join(pythonDir, 'bin', 'python3'));
    assert.deepEqual(call.args.slice(0, 4), ['-s', '-B', '-P', '-X']);
    assert.match(call.args[4], /^pycache_prefix=.*avanevis-pycache-prefix-/);
    assert.equal(fs.existsSync(call.args[4].slice('pycache_prefix='.length)), false, 'prefix dir is cleaned up');
    assert.equal(path.basename(call.args.at(-2)), 'compile-python-bytecode.py');
    assert.equal(call.args.at(-1), pythonDir);
    assert.deepEqual(Object.keys(call.options.env).sort(), ['LANG', 'PATH', 'PYTHONHASHSEED']);
    assert.equal(call.options.env.PYTHONHASHSEED, '0');

    assert.throws(
      () => compileLinuxPackagedPythonBytecode(pythonDir, { spawnSyncFn: () => ({ status: 1, stdout: '', stderr: 'boom' }) }),
      /bytecode compile failed: boom/,
    );
    assert.throws(
      () => compileLinuxPackagedPythonBytecode(pythonDir, {
        spawnSyncFn: () => ({ status: 0, stdout: `${JSON.stringify({ ...summary, magic: 'cb0d0d0a', cacheTag: 'cpython-312' })}\n` }),
      }),
      /not CPython 3\.14/,
    );
    assert.throws(
      () => compileLinuxPackagedPythonBytecode(pythonDir, { spawnSyncFn: () => ({ status: 0, stdout: 'noise' }) }),
      /printed no summary/,
    );
  });
});

test('compile-failure allowlist starts empty and classification reports every bucket', () => {
  assert.deepEqual(LINUX_PYTHON_BYTECODE_COMPILE_FAILURE_ALLOWLIST, {});
  assert.equal(Object.isFrozen(LINUX_PYTHON_BYTECODE_COMPILE_FAILURE_ALLOWLIST), true);
  const failures = [{ path: 'a.py', error: 'SyntaxError' }, { path: 'b.py', error: 'SyntaxError' }];
  assert.deepEqual(classifyLinuxPythonBytecodeCompileFailures(failures, { 'a.py': 'reason', 'c.py': 'reason' }), {
    allowed: [failures[0]],
    unexpected: [failures[1]],
    unusedAllowlist: ['c.py'],
  });
});

test('prepare-resources reconciles unchecked-hash bytecode on Linux (after trims) and macOS, on every run', () => {
  assert.match(PREPARE_RESOURCES_SOURCE, /require\('\.\/linux-python-bytecode'\)/);
  assert.match(
    PREPARE_RESOURCES_SOURCE,
    /if \(IS_LINUX\) \{(?:\s*\/\/[^\n]*\n)*\s*applyLinuxPythonTrims\(\);(?:\s*\/\/[^\n]*\n)*\s*applyLinuxPythonBytecode\(\);\s*\}/,
  );
  assert.match(
    PREPARE_RESOURCES_SOURCE,
    /if \(IS_MAC\) \{(?:\s*\/\/[^\n]*\n)*\s*applyMacOSPythonTrims\(\);(?:\s*\/\/[^\n]*\n)*\s*applyMacOSPythonBytecode\(\);\s*\}/,
  );
  assert.equal(PREPARE_RESOURCES_SOURCE.match(/applyLinuxPythonBytecode\(\);/g).length, 1);
  assert.equal(PREPARE_RESOURCES_SOURCE.match(/applyMacOSPythonBytecode\(\);/g).length, 1);
  const macVerifierSource = fs.readFileSync(path.join(ROOT, 'scripts', 'verify-macos-packaged-app.sh'), 'utf8');
  assert.match(macVerifierSource, /inspectLinuxPythonBytecode/);
  assert.match(macVerifierSource, /findLinuxPythonBytecodeHashMismatches/);
  assert.match(macVerifierSource, /LINUX_PYTHON_PYC_MAGIC_HEX/);
  assert.match(macVerifierSource, /MAGIC_NUMBER\.hex\(\)/);
  assert.match(macVerifierSource, /BACKEND_PYC/);
});

test('inspectLinuxPythonBytecode flags symlinked __pycache__ and supports macOS platformLabel', () => {
  withTempDir('avanevis-pyc-symlink-', (dir) => {
    const pythonDir = makeSourceTree(path.join(dir, 'python'), { debris: false });
    if (process.platform !== 'win32') {
      const target = path.join(dir, 'elsewhere');
      fs.mkdirSync(target, { recursive: true });
      fs.symlinkSync(target, path.join(pythonDir, STDLIB, '__pycache__'));
      const { violations } = inspectLinuxPythonBytecode(pythonDir);
      assert.ok(
        violations.some((msg) => msg.includes('unexpected symlinked __pycache__')),
        `expected symlinked __pycache__ violation, got: ${violations.join('; ')}`,
      );
    }
    assert.throws(
      () => compileLinuxPackagedPythonBytecode(pythonDir, {
        platformLabel: 'macOS',
        spawnSyncFn: () => ({ status: 1, stdout: '', stderr: 'boom' }),
      }),
      /macOS packaged Python bytecode compile failed: boom/,
    );
  });
});
