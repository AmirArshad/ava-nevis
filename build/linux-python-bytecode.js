'use strict';

/**
 * Linux packaged-Python bytecode policy (Workstream B, slice L-2b).
 *
 * pip writes timestamp-based .pyc files, and electron-builder's extraResources
 * copy rewrites source mtimes, so in the packaged tree almost every shipped .pyc
 * was stale and every per-call Python spawn recompiled from source (packaged runs
 * set PYTHONDONTWRITEBYTECODE=1). prepare-resources therefore reconciles the
 * prepared Python to unchecked-hash bytecode (compileall's
 * `--invalidation-mode unchecked-hash`, optimization level 0) after the L-2
 * trims, with the bundled interpreter. Unchecked-hash .pyc files carry no
 * mtime, survive any copy, and are never revalidated against source, so:
 *
 * - the reconcile runs on every Linux prepare (fresh or already prepared tree),
 *   compiling every .py under lib/python3.13, rewriting only files whose bytes
 *   differ and deleting every other __pycache__ entry. A stale or pre-L-2b tree
 *   is upgraded, a re-run leaves the tree byte-identical, and bytecode can never
 *   outlive a source change made by re-staging, pip or a trim;
 * - output is deterministic: relative co_filename, PYTHONHASHSEED=0, and the
 *   compiler's own imports come from source behind an empty pycache prefix;
 * - nothing after this step in prepare-resources or electron-builder edits .py
 *   files under the Python tree, and the packaged verifier proves every shipped
 *   .pyc header still hashes to its adjacent source.
 *
 * Compile-failure policy: a source that does not compile (Python 2 samples,
 * templates, intentionally invalid fixtures) gets no .pyc and does not fail the
 * build only when it is listed in LINUX_PYTHON_BYTECODE_COMPILE_FAILURE_ALLOWLIST
 * with a reason. Any other failure fails the build, so a broad failure (wrong
 * interpreter, broken staging) cannot hide. The L-2b inputs compile cleanly, so
 * the allowlist starts empty; an entry that later compiles is only reported.
 *
 * backend/ never ships bytecode (separate Workstream B candidate). macOS reuses
 * this compiler in build/prepare-resources.js (`applyMacOSPythonBytecode`, H-15);
 * Windows keeps pip's timestamp bytecode (packaged staleness unmeasured).
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const LINUX_PYTHON_BYTECODE_SOURCE_ROOT = 'lib/python3.13';
const LINUX_PYTHON_BYTECODE_CACHE_TAG = 'cpython-313';
// importlib.util.MAGIC_NUMBER for CPython 3.13; the runtime probe re-checks it.
const LINUX_PYTHON_PYC_MAGIC_HEX = 'f30d0d0a';
// PEP 552 flags word: bit 0 = hash-based, bit 1 = check_source. 0b01 = unchecked hash.
const LINUX_PYTHON_PYC_UNCHECKED_HASH_FLAGS = 0b01;
const PYC_HEADER_BYTES = 16;

/** Exact POSIX paths (relative to the Python root) allowed to fail compilation, with reasons. */
const LINUX_PYTHON_BYTECODE_COMPILE_FAILURE_ALLOWLIST = Object.freeze({});

const COMPILE_SCRIPT = path.join(__dirname, 'compile-python-bytecode.py');

function toPosix(relativePath) {
  return String(relativePath || '').split(path.sep).join('/');
}

/** Split compile failures into allowlisted and unexpected, plus stale allowlist entries. */
function classifyLinuxPythonBytecodeCompileFailures(
  failures,
  allowlist = LINUX_PYTHON_BYTECODE_COMPILE_FAILURE_ALLOWLIST,
) {
  const allowed = [];
  const unexpected = [];
  for (const failure of failures || []) {
    if (Object.prototype.hasOwnProperty.call(allowlist, failure.path)) {
      allowed.push(failure);
    } else {
      unexpected.push(failure);
    }
  }
  const failedPaths = new Set((failures || []).map((failure) => failure.path));
  const unusedAllowlist = Object.keys(allowlist).filter((rel) => !failedPaths.has(rel)).sort();
  return { allowed, unexpected, unusedAllowlist };
}

/**
 * Reconcile `pythonDir` to unchecked-hash bytecode with its own interpreter.
 * Throws when the compiler fails or any non-allowlisted source fails to compile.
 */
function compileLinuxPackagedPythonBytecode(pythonDir, {
  pythonExecutable = path.join(pythonDir, 'bin', 'python3'),
  spawnSyncFn = spawnSync,
  allowlist = LINUX_PYTHON_BYTECODE_COMPILE_FAILURE_ALLOWLIST,
  platformLabel = 'Linux',
} = {}) {
  const prefixDir = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-pycache-prefix-'));
  let summary;
  try {
    const result = spawnSyncFn(pythonExecutable, [
      '-s', '-B', '-P', '-X', `pycache_prefix=${prefixDir}`, '-X', 'utf8',
      COMPILE_SCRIPT, pythonDir,
    ], {
      // Clean env: no inherited PYTHONPATH/PYTHONHOME/PYTHONOPTIMIZE can change output.
      env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8', PYTHONHASHSEED: '0' },
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
      timeout: 600000,
    });
    if (result.error || result.status !== 0) {
      const detail = String(result.stderr || result.stdout || result.error || '').trim();
      throw new Error(`${platformLabel} packaged Python bytecode compile failed: ${detail}`);
    }
    try {
      summary = JSON.parse(String(result.stdout || '').trim().split('\n').pop());
    } catch (error) {
      throw new Error(`${platformLabel} packaged Python bytecode compiler printed no summary: ${error.message}`);
    }
  } finally {
    fs.rmSync(prefixDir, { recursive: true, force: true });
  }
  if (summary.magic !== LINUX_PYTHON_PYC_MAGIC_HEX || summary.cacheTag !== LINUX_PYTHON_BYTECODE_CACHE_TAG) {
    throw new Error(
      `${platformLabel} packaged Python bytecode compiler is not CPython 3.13 (magic ${summary.magic}, tag ${summary.cacheTag})`,
    );
  }
  const classified = classifyLinuxPythonBytecodeCompileFailures(summary.failures, allowlist);
  if (classified.unexpected.length > 0) {
    const listed = classified.unexpected.slice(0, 10).map((failure) => `${failure.path} (${failure.error})`);
    const more = classified.unexpected.length > 10 ? ` (+${classified.unexpected.length - 10} more)` : '';
    throw new Error(
      `${platformLabel} packaged Python sources failed to compile and are not allowlisted in build/linux-python-bytecode.js (${classified.unexpected.length}): ${listed.join('; ')}${more}`,
    );
  }
  return { ...summary, ...classified };
}

/** Parse the 16-byte PEP 552 header; null when the file is shorter. */
function readPycHeader(filePath) {
  const fd = fs.openSync(filePath, 'r');
  try {
    const buffer = Buffer.alloc(PYC_HEADER_BYTES);
    const bytesRead = fs.readSync(fd, buffer, 0, PYC_HEADER_BYTES, 0);
    if (bytesRead < PYC_HEADER_BYTES) {
      return null;
    }
    return {
      magicHex: buffer.subarray(0, 4).toString('hex'),
      flags: buffer.readUInt32LE(4),
      sourceHashHex: buffer.subarray(8, 16).toString('hex'),
    };
  } finally {
    fs.closeSync(fd);
  }
}

function lstatOrNull(targetPath) {
  try {
    return fs.lstatSync(targetPath);
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') {
      return null;
    }
    throw error;
  }
}

/**
 * Static view of shipped bytecode. Every .pyc anywhere under the Python root
 * must be `<dir>/__pycache__/<stem>.cpython-313.pyc` beside `<dir>/<stem>.py`,
 * with the 3.13 magic and unchecked-hash flags; every .py under lib/python3.13
 * must have one unless allowlisted as uncompilable. Returns violations and the
 * (pyc, source, embedded hash) entries the runtime probe re-hashes.
 */
function inspectLinuxPythonBytecode(pythonDir, {
  allowlist = LINUX_PYTHON_BYTECODE_COMPILE_FAILURE_ALLOWLIST,
} = {}) {
  const violations = [];
  const entries = [];
  const sourcesRoot = path.join(pythonDir, ...LINUX_PYTHON_BYTECODE_SOURCE_ROOT.split('/'));
  const rootStat = lstatOrNull(sourcesRoot);
  if (!rootStat || !rootStat.isDirectory()) {
    return { violations: [`missing ${LINUX_PYTHON_BYTECODE_SOURCE_ROOT}`], entries };
  }
  const pycSuffix = `.${LINUX_PYTHON_BYTECODE_CACHE_TAG}.pyc`;
  const dirEntryNamesCache = new Map();
  const getExactEntryNames = (dirPath) => {
    if (!dirEntryNamesCache.has(dirPath)) {
      let names;
      try {
        names = new Set(fs.readdirSync(dirPath));
      } catch (_error) {
        names = new Set();
      }
      dirEntryNamesCache.set(dirPath, names);
    }
    return dirEntryNamesCache.get(dirPath);
  };
  const stack = [pythonDir];
  while (stack.length > 0) {
    const current = stack.pop();
    const inPycache = path.basename(current) === '__pycache__';
    const currentEntries = fs.readdirSync(current, { withFileTypes: true });
    dirEntryNamesCache.set(current, new Set(currentEntries.map((entry) => entry.name)));
    for (const entry of currentEntries) {
      const fullPath = path.join(current, entry.name);
      const rel = toPosix(path.relative(pythonDir, fullPath));
      if (entry.isSymbolicLink() && entry.name === '__pycache__') {
        violations.push(`unexpected symlinked __pycache__: ${rel}`);
        continue;
      }
      if (entry.isDirectory()) {
        if (inPycache) {
          violations.push(`unexpected directory inside __pycache__: ${rel}`);
        } else {
          stack.push(fullPath);
        }
        continue;
      }
      if (inPycache) {
        if (!entry.isFile() || !entry.name.endsWith(pycSuffix)) {
          violations.push(`unexpected __pycache__ entry (only optimization-0 ${LINUX_PYTHON_BYTECODE_CACHE_TAG} bytecode ships): ${rel}`);
          continue;
        }
        const sourceName = `${entry.name.slice(0, -pycSuffix.length)}.py`;
        const parentDir = path.dirname(current);
        const sourcePath = path.join(parentDir, sourceName);
        const sourceStat = getExactEntryNames(parentDir).has(sourceName) ? lstatOrNull(sourcePath) : null;
        if (!sourceStat || !sourceStat.isFile()) {
          violations.push(`orphan bytecode without source: ${rel}`);
          continue;
        }
        const header = readPycHeader(fullPath);
        if (!header) {
          violations.push(`truncated bytecode header: ${rel}`);
          continue;
        }
        if (header.magicHex !== LINUX_PYTHON_PYC_MAGIC_HEX) {
          violations.push(`bytecode magic ${header.magicHex} is not CPython 3.13: ${rel}`);
          continue;
        }
        if (header.flags !== LINUX_PYTHON_PYC_UNCHECKED_HASH_FLAGS) {
          violations.push(`bytecode is not unchecked-hash (flags ${header.flags}): ${rel}`);
          continue;
        }
        entries.push({
          pyc: rel,
          source: toPosix(path.relative(pythonDir, sourcePath)),
          sourceHashHex: header.sourceHashHex,
        });
        continue;
      }
      if (entry.name.endsWith('.pyc')) {
        violations.push(`sourceless bytecode outside __pycache__: ${rel}`);
      } else if (
        entry.isFile()
        && entry.name.endsWith('.py')
        && rel.startsWith(`${LINUX_PYTHON_BYTECODE_SOURCE_ROOT}/`)
        && !Object.prototype.hasOwnProperty.call(allowlist, rel)
      ) {
        const pycacheDir = path.join(current, '__pycache__');
        const expectedPycName = `${entry.name.slice(0, -3)}${pycSuffix}`;
        const expectedPyc = path.join(pycacheDir, expectedPycName);
        const pycStat = getExactEntryNames(pycacheDir).has(expectedPycName) ? lstatOrNull(expectedPyc) : null;
        if (!pycStat || !pycStat.isFile()) {
          violations.push(`shipped source has no bytecode: ${rel}`);
        }
      }
    }
  }
  violations.sort();
  entries.sort((a, b) => (a.pyc < b.pyc ? -1 : a.pyc > b.pyc ? 1 : 0));
  return { violations, entries };
}

/**
 * Compare embedded source hashes with hashes the packaged interpreter computed
 * (importlib.util.source_hash) for the same sources. `computedHashes` maps the
 * source's POSIX path relative to the Python root to its hex hash.
 */
function findLinuxPythonBytecodeHashMismatches(entries, computedHashes) {
  const mismatches = [];
  for (const entry of entries) {
    const computed = computedHashes[entry.source];
    if (computed === undefined) {
      mismatches.push(`source hash was not computed: ${entry.source}`);
    } else if (computed !== entry.sourceHashHex) {
      mismatches.push(`bytecode does not match its source (embedded ${entry.sourceHashHex}, source ${computed}): ${entry.pyc}`);
    }
  }
  return mismatches;
}

module.exports = {
  LINUX_PYTHON_BYTECODE_CACHE_TAG,
  LINUX_PYTHON_BYTECODE_COMPILE_FAILURE_ALLOWLIST,
  LINUX_PYTHON_BYTECODE_SOURCE_ROOT,
  LINUX_PYTHON_PYC_MAGIC_HEX,
  LINUX_PYTHON_PYC_UNCHECKED_HASH_FLAGS,
  classifyLinuxPythonBytecodeCompileFailures,
  compileLinuxPackagedPythonBytecode,
  findLinuxPythonBytecodeHashMismatches,
  inspectLinuxPythonBytecode,
  readPycHeader,
};
