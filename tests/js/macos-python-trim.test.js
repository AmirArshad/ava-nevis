'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { findMacOSPythonTrimViolations, trimMacOSPackagedPython } = require('../../build/macos-python-trim');

const PRUNED = [
  'bin/idle3',
  'bin/idle3.14',
  'lib/itcl4.3.9/itcl.tcl',
  'lib/libtcl9.0.dylib',
  'lib/libtcl9tk9.0.dylib',
  'lib/tcl9/9.0/msgcat.tm',
  'lib/tcl9.0/init.tcl',
  'lib/thread3.0.7/pkgIndex.tcl',
  'lib/tk9.0/tk.tcl',
  'lib/python3.14/idlelib/run.py',
  'lib/python3.14/lib-dynload/_tkinter.cpython-314-darwin.so',
  'lib/python3.14/tkinter/__init__.py',
  'lib/python3.14/turtle.py',
  'lib/python3.14/turtledemo/clock.py',
  'lib/python3.14/site-packages/numpy/tests/test_a.py',
  'lib/python3.14/site-packages/numpy/ma/tests/data/a.npy',
];
const KEPT = [
  'bin/python3.14',
  'lib/libpython3.14.dylib',
  'lib/python3.14/LICENSE.txt',
  'lib/python3.14/threading.py',
  'lib/python3.14/lib-dynload/_ctypes.cpython-314-darwin.so',
  'lib/python3.14/site-packages/numpy/__init__.py',
  'lib/python3.14/site-packages/numpy/testing/__init__.py',
];

test('the macOS trim removes Tcl/Tk and test suites, keeps the runtime and is idempotent', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-macos-trim-'));
  try {
    for (const relPath of [...PRUNED, ...KEPT]) {
      const filePath = path.join(root, ...relPath.split('/'));
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      fs.writeFileSync(filePath, 'x');
    }
    assert.match(findMacOSPythonTrimViolations(root).join('\n'), /Tcl\/Tk .* still present: lib\/tk9\.0/);

    trimMacOSPackagedPython(root);

    for (const relPath of PRUNED) {
      assert.equal(fs.existsSync(path.join(root, ...relPath.split('/'))), false, relPath);
    }
    for (const relPath of KEPT) {
      assert.equal(fs.existsSync(path.join(root, ...relPath.split('/'))), true, relPath);
    }
    assert.deepEqual(findMacOSPythonTrimViolations(root), []);
    assert.deepEqual(trimMacOSPackagedPython(root).flatMap((category) => category.removed), []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
