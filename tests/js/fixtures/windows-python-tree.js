'use strict';

// Real-directory fixtures mimicking the Astral standalone Windows Python layout
// (install_only: Lib/ + DLLs/ + tcl/ + include/ + libs/ + *.pdb) after
// prepare-resources has installed requirements-windows-build.txt.

const fs = require('node:fs');
const path = require('node:path');

const SITE = 'Lib/site-packages';

// Files that must survive the Windows trims (superset of WINDOWS_PYTHON_REQUIRED_PATHS).
const WINDOWS_PYTHON_KEPT_FILES = Object.freeze([
  'python.exe',
  'pythonw.exe',
  'python313.dll',
  'python3.dll',
  'vcruntime140.dll',
  'vcruntime140_1.dll',
  'python313._pth',
  'LICENSE.txt',
  'DLLs/_ctypes.pyd',
  'DLLs/_ssl.pyd',
  'DLLs/_sqlite3.pyd',
  'DLLs/libcrypto-3-x64.dll',
  'DLLs/libssl-3-x64.dll',
  'DLLs/sqlite3.dll',
  'DLLs/_testcapi.pyd',
  'Lib/encodings/__init__.py',
  'Lib/encodings/__pycache__/__init__.cpython-313.pyc',
  'Lib/pydoc.py',
  'Lib/unittest/__init__.py',
  'Lib/curses/__init__.py',
  'Lib/json/__init__.py',
  'Lib/turtle_helpers_not_turtle.py',
  'Lib/__pycache__/os.cpython-313.pyc',
  'Scripts/tqdm.exe',
  `${SITE}/faster_whisper/__init__.py`,
  `${SITE}/ctranslate2/__init__.py`,
  `${SITE}/ctranslate2/ctranslate2.dll`,
  `${SITE}/onnxruntime/__init__.py`,
  `${SITE}/onnxruntime/capi/onnxruntime.dll`,
  `${SITE}/onnxruntime/transformers/__init__.py`,
  `${SITE}/numpy/__init__.py`,
  `${SITE}/numpy/testing/__init__.py`,
  `${SITE}/numpy/_core/__pycache__/multiarray.cpython-313.pyc`,
  `${SITE}/packaging/__init__.py`,
  `${SITE}/huggingface_hub/__init__.py`,
  `${SITE}/certifi/cacert.pem`,
  // Names that look like prunable ones but are not matches.
  `${SITE}/tests_helper/__init__.py`,
  `${SITE}/colorama/tests.py`,
  `${SITE}/setuptools_scm_note.txt`,
  `${SITE}/numpy/pdb_notes.txt`,
]);

// Files the trims remove, keyed by the rule label that should claim them.
const WINDOWS_PYTHON_PRUNED_FILES = Object.freeze([
  'python313.pdb',
  'python.pdb',
  'pythonw.pdb',
  'python3.pdb',
  'DLLs/libcrypto-3-x64.pdb',
  'DLLs/_ctypes.pdb',
  'DLLs/_testcapi.pdb',
  'DLLs/_tkinter.pyd',
  'DLLs/_tkinter.pdb',
  'DLLs/tcl86t.dll',
  'DLLs/tk86t.dll',
  'tcl/tcl8.6/init.tcl',
  'tcl/tk8.6/tk.tcl',
  'include/Python.h',
  'libs/python313.lib',
  'libs/python3.lib',
  'Lib/tkinter/__init__.py',
  'Lib/idlelib/idle.py',
  'Lib/turtledemo/__main__.py',
  'Lib/turtle.py',
  'Lib/pydoc_data/topics.py',
  'Lib/venv/__init__.py',
  'Lib/venv/scripts/nt/venvlauncher.exe',
  'Lib/venv/scripts/nt/venvlauncher.pdb',
  'Lib/ensurepip/__init__.py',
  'Lib/test/test_os.py',
  `${SITE}/setuptools/__init__.py`,
  `${SITE}/setuptools-84.2.1.dist-info/RECORD`,
  `${SITE}/pkg_resources/__init__.py`,
  `${SITE}/_distutils_hack/__init__.py`,
  `${SITE}/distutils-precedence.pth`,
  `${SITE}/numpy/tests/test_numpy_version.py`,
  `${SITE}/numpy/_core/tests/test_api.py`,
  `${SITE}/numpy/_core/tests/__pycache__/test_api.cpython-313.pyc`,
  `${SITE}/colorama/tests/__init__.py`,
  `${SITE}/fsspec/tests/abstract/__init__.py`,
  `${SITE}/somepkg/native.pdb`,
]);

function writeFiles(rootDir, relPaths) {
  for (const relPath of relPaths) {
    const target = path.join(rootDir, ...relPath.split('/'));
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, `fixture:${relPath}\n`);
  }
}

/** Write a Windows Python tree; `withPrunable` adds every pre-trim payload. */
function writeWindowsPythonTree(pythonDir, { withPrunable = false } = {}) {
  writeFiles(pythonDir, WINDOWS_PYTHON_KEPT_FILES);
  if (withPrunable) {
    writeFiles(pythonDir, WINDOWS_PYTHON_PRUNED_FILES);
  }
  return pythonDir;
}

module.exports = {
  WINDOWS_PYTHON_KEPT_FILES,
  WINDOWS_PYTHON_PRUNED_FILES,
  writeFiles,
  writeWindowsPythonTree,
};
