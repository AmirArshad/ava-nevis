'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const {
  LINUX_PYTHON_STRIP_DEBUG_TARGETS,
  findLinuxPythonTrimViolations,
  listLinuxPythonPrunablePaths,
  readElfSectionNames,
  stripLinuxPythonDebugInfo,
  trimLinuxPackagedPython,
} = require('../../build/linux-python-trim');
const {
  STRIPPED_PYTHON_SECTIONS,
  UNSTRIPPED_PYTHON_SECTIONS,
  writeElfWithSections,
} = require('./elf-sections-fixture');

const ROOT = path.join(__dirname, '..', '..');
const PREPARE_RESOURCES_SOURCE = fs.readFileSync(path.join(ROOT, 'build', 'prepare-resources.js'), 'utf8');

const SITE = 'lib/python3.13/site-packages';

const PRUNED_PATHS = Object.freeze([
  'lib/python3.13/tkinter/__init__.py',
  'lib/python3.13/idlelib/idle.py',
  'lib/python3.13/turtledemo/__main__.py',
  'lib/python3.13/turtle.py',
  'lib/python3.13/pydoc_data/topics.py',
  'lib/python3.13/venv/__init__.py',
  'lib/python3.13/ensurepip/__init__.py',
  'lib/python3.13/lib-dynload/_tkinter.cpython-313-x86_64-linux-gnu.so',
  'lib/libtcl9.0.so',
  'lib/libtcl9tk9.0.so',
  'lib/tcl9.0/init.tcl',
  'lib/tk9.0/tk.tcl',
  'lib/tcl9/9.0/msgcat.tm',
  'lib/itcl4.3.8/itcl.tcl',
  'lib/thread3.0.6/pkgIndex.tcl',
  'include/python3.13/Python.h',
  'lib/pkgconfig/python3.pc',
  'share/terminfo/x/xterm',
  'share/man/man1/python3.13.1',
  'bin/idle3.13',
  'bin/pydoc3.13',
  'bin/python3.13-config',
  `${SITE}/setuptools/__init__.py`,
  `${SITE}/setuptools-84.2.1.dist-info/RECORD`,
  `${SITE}/_distutils_hack/__init__.py`,
  `${SITE}/distutils-precedence.pth`,
  `${SITE}/numpy/tests/test_numpy_version.py`,
  `${SITE}/numpy/_core/tests/test_api.py`,
  `${SITE}/numpy/_core/tests/__pycache__/test_api.cpython-313.pyc`,
  `${SITE}/fsspec/tests/abstract/__init__.py`,
  `${SITE}/pulsectl/tests/test_with_dummy_instance.py`,
  `${SITE}/setuptools/__pycache__/__init__.cpython-313.pyc`,
  'lib/python3.13/tkinter/__pycache__/__init__.cpython-313.pyc',
]);

const KEPT_PATHS = Object.freeze([
  'lib/python3.13/os.py',
  'lib/python3.13/pydoc.py',
  'lib/python3.13/unittest/__init__.py',
  'lib/python3.13/curses/__init__.py',
  'lib/python3.13/encodings/utf_8.py',
  'lib/python3.13/lib-dynload/_ssl.cpython-313-x86_64-linux-gnu.so',
  'lib/python3.13/lib-dynload/_ctypes.cpython-313-x86_64-linux-gnu.so',
  'lib/python3.13/config-3.13-x86_64-linux-gnu/Makefile',
  'lib/libpython3.so',
  `${SITE}/numpy/__init__.py`,
  `${SITE}/numpy/testing/__init__.py`,
  `${SITE}/numpy/_core/_multiarray_umath.cpython-313-x86_64-linux-gnu.so`,
  `${SITE}/faster_whisper/transcribe.py`,
  `${SITE}/onnxruntime/__init__.py`,
  `${SITE}/av.libs/libavcodec-0d7f3c1e.so.62`,
  `${SITE}/ctranslate2/__init__.py`,
  `${SITE}/packaging/version.py`,
  `${SITE}/cffi/api.py`,
  'bin/f2py',
  'bin/hf',
  // Shipped bytecode stays: packaged runs never write it and spawn per call.
  'lib/python3.13/subprocess.py',
  'lib/python3.13/__pycache__/subprocess.cpython-313.pyc',
  'lib/python3.13/json/__init__.py',
  'lib/python3.13/json/__pycache__/__init__.cpython-313.pyc',
  'lib/python3.13/encodings/__pycache__/utf_8.cpython-313.pyc',
  `${SITE}/numpy/__pycache__/__init__.cpython-313.pyc`,
  `${SITE}/faster_whisper/__pycache__/transcribe.cpython-313.pyc`,
]);

function writeFile(filePath, contents = 'x') {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, contents);
}

function makePythonTree(root, { elfSections = STRIPPED_PYTHON_SECTIONS } = {}) {
  for (const rel of [...PRUNED_PATHS, ...KEPT_PATHS]) {
    writeFile(path.join(root, ...rel.split('/')), `${rel}\n`);
  }
  for (const rel of LINUX_PYTHON_STRIP_DEBUG_TARGETS) {
    writeElfWithSections(path.join(root, ...rel.split('/')), elfSections);
  }
  fs.chmodSync(path.join(root, 'bin', 'python3.13'), 0o755);
  fs.symlinkSync('python3.13', path.join(root, 'bin', 'python3'));
  fs.symlinkSync('libpython3.13.so.1.0', path.join(root, 'lib', 'libpython3.13.so'));
  fs.symlinkSync('idle3.13', path.join(root, 'bin', 'idle3'));
  // Dangling launcher symlink: must still be pruned (lstat, not exists()).
  fs.symlinkSync('pydoc3.13-missing', path.join(root, 'bin', 'pydoc3'));
  fs.symlinkSync('python3.13-config', path.join(root, 'bin', 'python3-config'));
  return root;
}

function exists(root, rel) {
  try {
    fs.lstatSync(path.join(root, ...rel.split('/')));
    return true;
  } catch {
    return false;
  }
}

function snapshotTree(root) {
  const entries = [];
  const walk = (dir) => {
    for (const name of fs.readdirSync(dir).sort()) {
      const full = path.join(dir, name);
      const stat = fs.lstatSync(full);
      const rel = path.relative(root, full);
      if (stat.isSymbolicLink()) {
        entries.push(`${rel} -> ${fs.readlinkSync(full)}`);
      } else if (stat.isDirectory()) {
        entries.push(`${rel}/`);
        walk(full);
      } else {
        const digest = crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex');
        entries.push(`${rel} ${stat.mode & 0o777} ${digest}`);
      }
    }
  };
  walk(root);
  return entries;
}

function withTempDir(prefix, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function hasCommand(name) {
  const result = spawnSync(name, ['--version'], { encoding: 'utf8' });
  return !result.error && result.status === 0;
}

test('readElfSectionNames reads section names from a real ELF64 section table', () => {
  withTempDir('avanevis-elf-sections-', (dir) => {
    const elf = writeElfWithSections(path.join(dir, 'lib.so'), UNSTRIPPED_PYTHON_SECTIONS);
    assert.deepEqual(readElfSectionNames(elf), [...UNSTRIPPED_PYTHON_SECTIONS, '.shstrtab']);

    writeFile(path.join(dir, 'script'), '#!/bin/sh\nexit 0\n');
    assert.throws(() => readElfSectionNames(path.join(dir, 'script')), /not an ELF file/);

    const truncated = fs.readFileSync(elf).subarray(0, 80);
    fs.writeFileSync(path.join(dir, 'truncated.so'), truncated);
    assert.throws(() => readElfSectionNames(path.join(dir, 'truncated.so')), /out of bounds|truncated/);
  });
});

test('trimLinuxPackagedPython prunes dead weight and keeps runtime modules', () => {
  withTempDir('avanevis-linux-trim-', (dir) => {
    const pythonDir = makePythonTree(path.join(dir, 'python'));
    assert.ok(findLinuxPythonTrimViolations(pythonDir).length > 0);

    const { strip, prune } = trimLinuxPackagedPython(pythonDir, {
      execFileSyncFn: () => assert.fail('already stripped ELF files must not be re-stripped'),
    });

    assert.deepEqual(strip.map((result) => [result.path, result.stripped]), [
      ['lib/libpython3.13.so.1.0', false],
      ['bin/python3.13', false],
    ]);
    for (const rel of PRUNED_PATHS) {
      assert.equal(exists(pythonDir, rel), false, `${rel} should be pruned`);
    }
    for (const rel of ['bin/idle3', 'bin/pydoc3', 'bin/python3-config', 'share', 'include']) {
      assert.equal(exists(pythonDir, rel), false, `${rel} should be pruned`);
    }
    for (const rel of [...KEPT_PATHS, 'bin/python3', 'lib/libpython3.13.so', ...LINUX_PYTHON_STRIP_DEBUG_TARGETS]) {
      assert.equal(exists(pythonDir, rel), true, `${rel} must be kept`);
    }
    const removedBytes = prune.reduce((sum, category) => sum + category.bytes, 0);
    assert.ok(removedBytes > 0);
    const tests = prune.find((category) => category.label.includes('tests/'));
    assert.ok(tests.removed.includes(`${SITE}/numpy/_core/tests`));
    assert.equal(prune.some((category) => /pycache|bytecode/i.test(category.label)), false);
    assert.equal(
      prune.flatMap((category) => category.removed).some((rel) => rel.endsWith('__pycache__')),
      false,
      'standalone __pycache__ directories are never pruned',
    );
    assert.deepEqual(findLinuxPythonTrimViolations(pythonDir), []);
  });
});

test('trimLinuxPackagedPython is idempotent on an already trimmed tree', () => {
  withTempDir('avanevis-linux-trim-idem-', (dir) => {
    const pythonDir = makePythonTree(path.join(dir, 'python'));
    trimLinuxPackagedPython(pythonDir);
    const before = snapshotTree(pythonDir);
    const second = trimLinuxPackagedPython(pythonDir, {
      execFileSyncFn: () => assert.fail('second run must not strip'),
    });
    assert.deepEqual(snapshotTree(pythonDir), before);
    assert.equal(second.prune.every((category) => category.removed.length === 0), true);
    assert.equal(second.strip.every((result) => result.stripped === false), true);
  });
});

test('findLinuxPythonTrimViolations reports reintroduced dead weight and bad ELF sections', () => {
  withTempDir('avanevis-linux-trim-violations-', (dir) => {
    const pythonDir = makePythonTree(path.join(dir, 'python'));
    trimLinuxPackagedPython(pythonDir);

    fs.rmSync(path.join(pythonDir, 'lib', 'python3.13', 'json', '__pycache__'), { recursive: true });
    writeFile(path.join(pythonDir, ...SITE.split('/'), 'tokenizers', 'tests', 'a.py'));
    writeFile(path.join(pythonDir, ...SITE.split('/'), 'setuptools', '__init__.py'));
    writeFile(path.join(pythonDir, 'lib', 'tk9.0', 'tk.tcl'));
    const violations = findLinuxPythonTrimViolations(pythonDir).join('\n');
    assert.match(violations, /shipped bytecode is missing: lib\/python3\.13\/json\/__pycache__\/__init__\.cpython-313\.pyc/);
    assert.match(violations, /tests\/\) still present: .*tokenizers\/tests/);
    assert.match(violations, /setuptools .* still present: .*site-packages\/setuptools/);
    assert.match(violations, /Tcl\/Tk .* still present: lib\/tk9\.0/);

    const libpython = path.join(pythonDir, 'lib', 'libpython3.13.so.1.0');
    writeElfWithSections(libpython, UNSTRIPPED_PYTHON_SECTIONS);
    assert.match(findLinuxPythonTrimViolations(pythonDir).join('\n'), /libpython3\.13\.so\.1\.0 still carries debug sections \(\.debug_info, \.rela\.debug_info, \.debug_line\)/);
    writeElfWithSections(libpython, ['.dynsym', '.text']);
    assert.match(findLinuxPythonTrimViolations(pythonDir).join('\n'), /libpython3\.13\.so\.1\.0 is missing required \.symtab section/);
    fs.writeFileSync(libpython, 'not elf');
    assert.match(findLinuxPythonTrimViolations(pythonDir).join('\n'), /libpython3\.13\.so\.1\.0 is not a readable ELF64 image/);
    fs.rmSync(path.join(pythonDir, 'bin', 'python3.13'));
    assert.match(findLinuxPythonTrimViolations(pythonDir).join('\n'), /missing bin\/python3\.13/);
  });
});

test('stripLinuxPythonDebugInfo fails loudly and leaves the original when strip fails', () => {
  withTempDir('avanevis-linux-strip-fail-', (dir) => {
    const pythonDir = makePythonTree(path.join(dir, 'python'), { elfSections: UNSTRIPPED_PYTHON_SECTIONS });
    const libpython = path.join(pythonDir, 'lib', 'libpython3.13.so.1.0');
    const original = fs.readFileSync(libpython);

    assert.throws(
      () => stripLinuxPythonDebugInfo(pythonDir, { stripExecutable: path.join(dir, 'missing-strip') }),
      /strip --strip-debug failed for lib\/libpython3\.13\.so\.1\.0/,
    );
    assert.deepEqual(fs.readFileSync(libpython), original);
    assert.equal(fs.existsSync(`${libpython}.strip-debug.tmp`), false);

    // A strip that drops .symtab (e.g. --strip-all) must be rejected, not installed.
    assert.throws(
      () => stripLinuxPythonDebugInfo(pythonDir, {
        execFileSyncFn: (_cmd, args) => writeElfWithSections(args[2], ['.dynsym', '.text']),
      }),
      /missing required \.symtab section/,
    );
    assert.deepEqual(fs.readFileSync(libpython), original);
    assert.equal(fs.existsSync(`${libpython}.strip-debug.tmp`), false);

    fs.rmSync(libpython);
    assert.throws(() => stripLinuxPythonDebugInfo(pythonDir), /strip target is missing/);
  });
});

test('stripLinuxPythonDebugInfo strips a real debug ELF with GNU strip and keeps it runnable', {
  skip: process.platform !== 'linux' || !hasCommand('cc') || !hasCommand('strip')
    ? 'requires Linux with cc and GNU strip'
    : false,
}, () => {
  withTempDir('avanevis-linux-strip-real-', (dir) => {
    const pythonDir = path.join(dir, 'python');
    const source = path.join(dir, 'hello.c');
    fs.writeFileSync(source, '#include <stdio.h>\nint avanevis_answer(void) { return 42; }\nint main(void) { printf("%d\\n", avanevis_answer()); return 0; }\n');
    for (const rel of LINUX_PYTHON_STRIP_DEBUG_TARGETS) {
      const output = path.join(pythonDir, ...rel.split('/'));
      fs.mkdirSync(path.dirname(output), { recursive: true });
      const shared = rel.endsWith('.so.1.0') ? ['-shared', '-fPIC'] : [];
      const compiled = spawnSync('cc', ['-g', '-O0', ...shared, '-o', output, source], { encoding: 'utf8' });
      assert.equal(compiled.status, 0, compiled.stderr);
      assert.ok(readElfSectionNames(output).includes('.debug_info'));
    }
    const exe = path.join(pythonDir, 'bin', 'python3.13');
    const modeBefore = fs.statSync(exe).mode & 0o7777;

    const results = stripLinuxPythonDebugInfo(pythonDir);
    for (const result of results) {
      assert.equal(result.stripped, true);
      assert.ok(result.afterBytes < result.beforeBytes, `${result.path} should shrink`);
      const sections = readElfSectionNames(path.join(pythonDir, ...result.path.split('/')));
      assert.equal(sections.some((name) => name.includes('debug')), false);
      assert.ok(sections.includes('.symtab'));
      assert.ok(sections.includes('.dynsym'));
    }
    assert.equal(fs.statSync(exe).mode & 0o7777, modeBefore);
    const run = spawnSync(exe, [], { encoding: 'utf8' });
    assert.equal(run.stdout.trim(), '42');
    const nm = spawnSync('nm', [exe], { encoding: 'utf8' });
    if (!nm.error) {
      assert.match(nm.stdout, /avanevis_answer/);
    }

    const before = snapshotTree(pythonDir);
    const again = stripLinuxPythonDebugInfo(pythonDir);
    assert.equal(again.every((result) => result.stripped === false), true);
    assert.deepEqual(snapshotTree(pythonDir), before);
    assert.deepEqual(
      findLinuxPythonTrimViolations(pythonDir).filter((violation) => !violation.includes('bytecode')),
      [],
    );
  });
});

test('listLinuxPythonPrunablePaths leaves Decision E1 candidates alone', () => {
  withTempDir('avanevis-linux-trim-e1-', (dir) => {
    const pythonDir = makePythonTree(path.join(dir, 'python'));
    const all = listLinuxPythonPrunablePaths(pythonDir)
      .flatMap((category) => category.paths)
      .map((target) => path.relative(pythonDir, target).split(path.sep).join('/'));
    for (const kept of ['av.libs', 'numpy/testing', 'onnxruntime', 'ctranslate2', 'cffi', 'packaging']) {
      const prefix = `${SITE}/${kept}`;
      assert.equal(all.some((rel) => rel === prefix || rel.startsWith(`${prefix}/`)), false, kept);
    }
  });
});

test('prepare-resources applies Linux trims for fresh and existing Python and fingerprints the policy', () => {
  assert.match(PREPARE_RESOURCES_SOURCE, /require\('\.\/linux-python-trim'\)/);
  assert.match(PREPARE_RESOURCES_SOURCE, /if \(IS_LINUX\) \{\s*\/\/[^\n]*\n\s*\/\/[^\n]*\n\s*applyLinuxPythonTrims\(\);/);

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
  const linux = withPlatform('linux', () => prepare.buildResourceManifest());
  assert.equal(typeof linux.inputs.linuxPythonTrim, 'string');
  assert.equal(linux.inputs.linuxPythonTrim.length, 64);
  assert.equal(prepare.manifestsMatch(linux, withPlatform('linux', () => prepare.buildResourceManifest())), true);
  const changedPolicy = JSON.parse(JSON.stringify(linux));
  changedPolicy.inputs.linuxPythonTrim = 'changed';
  assert.equal(prepare.manifestsMatch(linux, changedPolicy), false);
  for (const platform of ['win32', 'darwin']) {
    const manifest = withPlatform(platform, () => prepare.buildResourceManifest());
    assert.equal(Object.hasOwn(manifest.inputs, 'linuxPythonTrim'), false, platform);
  }
});
