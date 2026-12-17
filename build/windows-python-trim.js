'use strict';

/**
 * Windows packaged-Python build-time trims (Workstream E, slice L-3).
 *
 * Shared by build/prepare-resources.js (applies them to build/resources/python on
 * every Windows prepare, fresh or already prepared), build/after-pack.js (fails a
 * Windows NSIS/MSIX pack whose resources/python still carries prunable paths),
 * scripts/verify-windows-python-trim.js (dist/win-unpacked) and
 * scripts/verify-msix-packaging.js (Store unpacked tree and .msix archive).
 * Matching ignores case and accepts either path separator, because NTFS does.
 * Pruning is deterministic and idempotent; a re-run on a trimmed tree removes nothing.
 *
 * Shipped bytecode (`__pycache__`) is not pruned: packaged runs spawn Python per
 * call with PYTHONDONTWRITEBYTECODE=1, and the Linux measurement (L-2 review)
 * showed pruning it costs every spawn. Bytecode inside pruned trees goes with them.
 *
 * Kept deliberately (not provably dead, or gated by Decision E1):
 * - Lib/unittest, Lib/pydoc.py, Lib/curses: stdlib modules other stdlib code can import.
 * - DLLs/_test*.pyd and xxlimited*.pyd: not audited for L-3; only the pruned Lib/test imports them.
 * - Scripts/ console launchers: pip-generated entry points; no audit evidence yet.
 * - numpy/testing (public numpy API), onnxruntime/{transformers,quantization,tools} (E1).
 * - vcruntime140*.dll, python3.dll, sqlite3/libcrypto/libssl DLLs: runtime dependencies.
 */

const fs = require('fs');
const {
  defineTrimRules,
  findMissingRequiredPaths,
  findPrunableViolations,
  listPrunablePaths,
  matchPrunableFilePath,
  prunePaths,
} = require('./windows-trim-engine');

const WINDOWS_PYTHON_STDLIB_DIR = 'Lib';
const WINDOWS_PYTHON_SITE_PACKAGES_DIR = 'Lib/site-packages';

// Tcl/Tk 8.6 (`tcl86t.dll`, `tk86t.dll`) and Tcl 9 (`tcl90.dll`, `tcl9tk90.dll`) names.
// Tcl 9 builds (python-build-standalone 3.14) also ship libtommath.dll. zlib1.dll is Tcl's
// too: no other binary in the tree imports either.
const TK_EXTENSION_AND_DLL_PATTERN = /^(?:_tkinter(?:\.[\w-]+)?\.pyd|(?:tcl|tk)\d+t?\.dll|tcl\d+tk\d+t?\.dll|libtommath\.dll|zlib1\.dll)$/i;

/**
 * Ordered prune rules, relative to the packaged Python root. A path nested in an
 * earlier rule's match is reported under that earlier rule only.
 */
const WINDOWS_PYTHON_PRUNE_RULES = defineTrimRules([
  {
    // Lib/test, Lib/idlelib and Lib/turtledemo were pruned before L-3; ensurepip is
    // also removed by prunePackagedPip. Nothing in backend/, Parakeet, Speakrs or
    // llama.cpp flows imports tkinter, idlelib, turtle, pydoc_data, venv or test.
    label: 'stdlib Tk GUI, IDLE, turtle, pydoc topic data, venv, ensurepip and test suite',
    dir: WINDOWS_PYTHON_STDLIB_DIR,
    names: ['tkinter', 'idlelib', 'turtledemo', 'turtle.py', 'pydoc_data', 'venv', 'ensurepip', 'test'],
  },
  {
    label: 'Tk extension module and Tcl/Tk DLLs (DLLs/)',
    dir: 'DLLs',
    pattern: TK_EXTENSION_AND_DLL_PATTERN,
    kind: 'file',
  },
  {
    label: 'Tcl/Tk DLLs beside the interpreter',
    dir: '',
    pattern: TK_EXTENSION_AND_DLL_PATTERN,
    kind: 'file',
  },
  {
    label: 'Tcl/Tk script library',
    dir: '',
    names: ['tcl'],
    kind: 'directory',
  },
  {
    // Headers and import libraries only matter when compiling extensions; every
    // dependency installs from binary wheels (--only-binary=:all:).
    label: 'CPython C headers and import libraries',
    dir: '',
    names: ['include', 'libs'],
    kind: 'directory',
  },
  {
    // Not pinned since H-3 (it came in for ctranslate2); kept as a guard. No
    // backend, onnxruntime runtime module or other win_amd64 dependency imports
    // setuptools, pkg_resources or distutils.
    label: 'build-time setuptools and its distutils shim',
    dir: WINDOWS_PYTHON_SITE_PACKAGES_DIR,
    pattern: /^(?:setuptools|pkg_resources|_distutils_hack|setuptools-[^/\\]+\.dist-info|distutils-precedence\.pth)$/i,
  },
  {
    label: 'site-packages test suites (tests/)',
    dir: WINDOWS_PYTHON_SITE_PACKAGES_DIR,
    names: ['tests'],
    kind: 'directory',
    recursive: true,
  },
  {
    // MSVC debug symbols: no runtime loader reads them; crash dumps stay symbolizable
    // from the pinned upstream archive.
    label: 'PDB debug symbols (*.pdb)',
    dir: '',
    pattern: /\.pdb$/i,
    kind: 'file',
    recursive: true,
  },
]);

/** Paths that must survive the trims; the verifiers fail if any is missing. */
const WINDOWS_PYTHON_REQUIRED_PATHS = Object.freeze([
  'vcruntime140.dll',
  'vcruntime140_1.dll',
  'msvcp140.dll',
  'msvcp140_1.dll',
  'vcomp140.dll',
  'python.exe',
  'python314.dll',
  'python314._pth',
  'Lib/encodings/__init__.py',
  'Lib/pydoc.py',
  'Lib/unittest/__init__.py',
  'DLLs/_ctypes.pyd',
  'DLLs/_ssl.pyd',
  'DLLs/_sqlite3.pyd',
  'Lib/site-packages/huggingface_hub/__init__.py',
  'Lib/site-packages/onnxruntime/__init__.py',
  'Lib/site-packages/numpy/__init__.py',
]);

function listWindowsPythonPrunablePaths(pythonDir) {
  return listPrunablePaths(pythonDir, WINDOWS_PYTHON_PRUNE_RULES);
}

/** Remove every prunable path. Safe to re-run on a trimmed tree. */
function trimWindowsPackagedPython(pythonDir) {
  let stat = null;
  try {
    stat = fs.lstatSync(pythonDir);
  } catch (_error) {
    stat = null;
  }
  if (!stat || !stat.isDirectory()) {
    throw new Error(`Windows packaged Python directory is missing: ${pythonDir}`);
  }
  return prunePaths(pythonDir, WINDOWS_PYTHON_PRUNE_RULES);
}

/** Label of the rule covering a file path relative to the Python root, or null. */
function matchWindowsPythonPrunablePath(relativeFilePath) {
  return matchPrunableFilePath(relativeFilePath, WINDOWS_PYTHON_PRUNE_RULES);
}

/**
 * Verifier view: prunable paths still present, plus required paths that went
 * missing (pass `requiredPaths: []` to check prunes only).
 */
function findWindowsPythonTrimViolations(pythonDir, { requiredPaths = WINDOWS_PYTHON_REQUIRED_PATHS } = {}) {
  let stat = null;
  try {
    stat = fs.lstatSync(pythonDir);
  } catch (_error) {
    stat = null;
  }
  if (!stat || !stat.isDirectory()) {
    return [`Windows packaged Python directory is missing: ${pythonDir}`];
  }
  return [
    ...findMissingRequiredPaths(pythonDir, requiredPaths).map((rel) => `required path missing: ${rel}`),
    ...findPrunableViolations(pythonDir, WINDOWS_PYTHON_PRUNE_RULES),
  ];
}

module.exports = {
  WINDOWS_PYTHON_PRUNE_RULES,
  WINDOWS_PYTHON_REQUIRED_PATHS,
  findWindowsPythonTrimViolations,
  listWindowsPythonPrunablePaths,
  matchWindowsPythonPrunablePath,
  trimWindowsPackagedPython,
};
