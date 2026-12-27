'use strict';

/**
 * Microsoft Store (MSIX) Parakeet runtime build-time trims (Workstream E, slice L-3).
 *
 * Applied by scripts/build-msix.js to the staged copy of the pre-staged
 * non-NVIDIA Parakeet runtime (never to the operator's source directory), and
 * asserted by the staging check, the MSIX afterPack hook and
 * scripts/verify-msix-packaging.js. Direct builds download and verify Parakeet
 * wheels against build/parakeet/windows-cuda.lock.json at runtime and are not
 * affected. Store mode checks the bundled tree with verifyBundledParakeetRuntimeDir
 * (containment and cp314 ABI, no per-file lock inventory), so these removals do
 * not change Store runtime admission.
 *
 * Kept deliberately (not provably dead, or gated by Decision E1): sympy, mpmath,
 * coloredlogs, humanfriendly and pyreadline3 packages; numpy/testing (public API);
 * onnxruntime/{transformers,quantization,tools}; onnx_asr preprocessors for other
 * model families; package docs (.md/.rst).
 */

const {
  defineTrimRules,
  findPrunableViolations,
  matchPrunableFilePath,
  prunePaths,
} = require('./windows-trim-engine');

const STORE_PARAKEET_PRUNE_RULES = defineTrimRules([
  {
    // numpy/**/tests, sympy/**/tests, mpmath/tests and similar: unit tests only.
    // backend/transcription/parakeet_*.py imports only onnxruntime, onnx_asr and numpy.
    label: 'Parakeet test suites (tests/)',
    dir: '',
    names: ['tests'],
    kind: 'directory',
    recursive: true,
  },
  {
    // backend/transcription/parakeet_onnx.py builds every session with exactly one
    // provider (CUDAExecutionProvider or CPUExecutionProvider), asserts it and
    // disables fallback; onnxruntime loads this provider DLL only for TensorRT.
    label: 'unused ONNX Runtime TensorRT provider',
    dir: 'onnxruntime/capi',
    pattern: /^onnxruntime_providers_tensorrt\.dll$/i,
    kind: 'file',
  },
  {
    // C/C++ headers, Cython declarations, type stubs and static/import libraries
    // are read only when compiling or type-checking; the import system never loads them.
    label: 'Parakeet C headers, Cython declarations, type stubs and link libraries',
    dir: '',
    pattern: /\.(?:h|hpp|pxd|pyi|lib|a)$/i,
    kind: 'file',
    recursive: true,
  },
]);

/** Remove every prunable path from a staged Store Parakeet runtime. Idempotent. */
function trimStoreParakeetRuntime(parakeetDir) {
  return prunePaths(parakeetDir, STORE_PARAKEET_PRUNE_RULES);
}

/** Label of the rule covering a file path relative to the Parakeet root, or null. */
function matchStoreParakeetPrunablePath(relativeFilePath) {
  return matchPrunableFilePath(relativeFilePath, STORE_PARAKEET_PRUNE_RULES);
}

function findStoreParakeetTrimViolations(parakeetDir) {
  return findPrunableViolations(parakeetDir, STORE_PARAKEET_PRUNE_RULES);
}

// Copied beside each other into resources/python/parakeet, with a python314._pth of its own.
const STORE_PARAKEET_LAUNCHER_FILES = Object.freeze(['python.exe', 'python314.dll', 'python3.dll', 'msvcp140.dll',
  'msvcp140_1.dll', 'vcruntime140.dll', 'vcruntime140_1.dll']);

module.exports = {
  STORE_PARAKEET_LAUNCHER_FILES,
  STORE_PARAKEET_PRUNE_RULES,
  findStoreParakeetTrimViolations,
  matchStoreParakeetPrunablePath,
  trimStoreParakeetRuntime,
};
