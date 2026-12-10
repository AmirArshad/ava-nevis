'use strict';

/**
 * Linux packaged-Python build-time trims (Workstream E, Store-legal dead weight).
 *
 * Shared by build/prepare-resources.js (applies the trims to build/resources/python)
 * and scripts/verify-linux-packaging.js (asserts the trims hold in packaged output).
 * Every trim is deterministic and idempotent: re-running on an already trimmed tree
 * removes nothing and leaves the stripped ELF files byte-identical.
 *
 * Shipped stdlib/site-packages __pycache__ bytecode is kept on purpose: packaged
 * runs set PYTHONDONTWRITEBYTECODE=1 and spawn Python per call, so pruning it
 * measured +35 ms per light backend call and +240 ms per model spawn (L-2 review).
 * Bytecode inside trees that are pruned anyway goes with them.
 *
 * Kept deliberately (not provably dead, or gated by Decision E1): numpy/testing,
 * unittest, pydoc.py, curses, lib/python3.13/config-*, av.libs, onnxruntime
 * transformers/quantization/tools, and every console-script entry point.
 */

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const LINUX_PYTHON_STDLIB_DIR = 'lib/python3.13';
const LINUX_PYTHON_SITE_PACKAGES_DIR = 'lib/python3.13/site-packages';

// `strip --strip-debug` only: .symtab and .dynsym must survive so extension
// modules still resolve Py* symbols and native backtraces keep function names.
const LINUX_PYTHON_STRIP_DEBUG_TARGETS = Object.freeze([
  'lib/libpython3.13.so.1.0',
  'bin/python3.13',
]);

const LINUX_PYTHON_REQUIRED_ELF_SECTIONS = Object.freeze(['.dynsym', '.symtab']);

// Positive guard against an accidental future bytecode prune. The standalone
// archive ships no bytecode: stdlib .pyc files are written when prepare-resources
// runs pip (so only modules pip imports, never frozen ones such as os), and pip
// compiles every installed site-packages module.
const LINUX_PYTHON_REQUIRED_BYTECODE = Object.freeze([
  'lib/python3.13/json/__pycache__/__init__.cpython-313.pyc',
  'lib/python3.13/__pycache__/subprocess.cpython-313.pyc',
  'lib/python3.13/site-packages/numpy/__pycache__/__init__.cpython-313.pyc',
]);

/**
 * Fixed prune rules, relative to the packaged Python root. A rule matches direct
 * children of `dir` by exact `names` or by `pattern`.
 */
const LINUX_PYTHON_PRUNE_RULES = Object.freeze([
  {
    label: 'stdlib Tk GUI, IDLE, turtle demo, pydoc topic data, venv, ensurepip',
    dir: LINUX_PYTHON_STDLIB_DIR,
    names: Object.freeze(['tkinter', 'idlelib', 'turtledemo', 'turtle.py', 'pydoc_data', 'venv', 'ensurepip']),
  },
  {
    label: 'Tk extension module',
    dir: `${LINUX_PYTHON_STDLIB_DIR}/lib-dynload`,
    pattern: /^_tkinter\..*\.so$/,
  },
  {
    label: 'Tcl/Tk shared libraries and script libraries',
    dir: 'lib',
    pattern: /^(?:lib(?:tcl|tk)[\w.]*\.so(?:\.[\d.]+)?|(?:tcl|tk|itcl|thread)\d[\w.]*)$/,
  },
  {
    label: 'CPython C headers',
    dir: '',
    names: Object.freeze(['include']),
  },
  {
    label: 'pkg-config metadata',
    dir: 'lib',
    names: Object.freeze(['pkgconfig']),
  },
  {
    label: 'terminfo database and man pages',
    dir: 'share',
    names: Object.freeze(['terminfo', 'man']),
  },
  {
    label: 'IDLE, pydoc and python-config launchers',
    dir: 'bin',
    pattern: /^(?:idle3(?:\.\d+)?|pydoc3(?:\.\d+)?|python3(?:\.\d+)?-config)$/,
  },
  {
    label: 'build-time setuptools and its distutils shim',
    dir: LINUX_PYTHON_SITE_PACKAGES_DIR,
    pattern: /^(?:setuptools|_distutils_hack|setuptools-[^/\\]+\.dist-info|distutils-precedence\.pth)$/,
  },
]);

function toPosix(relativePath) {
  return String(relativePath || '').split(path.sep).join('/');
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

/** Apparent byte size of a file, symlink or directory tree, never following symlinks. */
function measureTreeBytes(targetPath) {
  const stat = lstatOrNull(targetPath);
  if (!stat) {
    return 0;
  }
  if (!stat.isDirectory()) {
    return stat.size;
  }
  let total = 0;
  for (const entry of fs.readdirSync(targetPath)) {
    total += measureTreeBytes(path.join(targetPath, entry));
  }
  return total;
}

function readExactly(fd, length, position) {
  const buffer = Buffer.alloc(length);
  const bytesRead = fs.readSync(fd, buffer, 0, length, position);
  if (bytesRead !== length) {
    throw new Error(`truncated ELF read at offset ${position}`);
  }
  return buffer;
}

/**
 * Read section names from a little-endian ELF64 file without loading the whole file.
 * Throws on anything that is not a well-formed ELF64 LSB image with section headers.
 */
function readElfSectionNames(filePath) {
  const fd = fs.openSync(filePath, 'r');
  try {
    const fileSize = fs.fstatSync(fd).size;
    if (fileSize < 64) {
      throw new Error('not an ELF file (shorter than an ELF64 header)');
    }
    const header = readExactly(fd, 64, 0);
    if (header.readUInt32BE(0) !== 0x7f454c46) {
      throw new Error('not an ELF file');
    }
    if (header[4] !== 2 || header[5] !== 1) {
      throw new Error('not a little-endian ELF64 file');
    }
    const shoff = Number(header.readBigUInt64LE(0x28));
    const shentsize = header.readUInt16LE(0x3a);
    let shnum = header.readUInt16LE(0x3c);
    let shstrndx = header.readUInt16LE(0x3e);
    if (shoff === 0 || shentsize < 64) {
      throw new Error('ELF file has no section header table');
    }
    const readSectionHeader = (index) => {
      const offset = shoff + (index * shentsize);
      if (offset + 64 > fileSize) {
        throw new Error('ELF section header table is out of bounds');
      }
      const entry = readExactly(fd, 64, offset);
      return {
        name: entry.readUInt32LE(0),
        offset: Number(entry.readBigUInt64LE(24)),
        size: Number(entry.readBigUInt64LE(32)),
        link: entry.readUInt32LE(40),
      };
    };
    if (shnum === 0 || shstrndx === 0xffff) {
      const first = readSectionHeader(0);
      if (shnum === 0) {
        shnum = first.size;
      }
      if (shstrndx === 0xffff) {
        shstrndx = first.link;
      }
    }
    if (shnum === 0 || shstrndx >= shnum) {
      throw new Error('ELF section name table index is invalid');
    }
    const headers = [];
    for (let index = 0; index < shnum; index += 1) {
      headers.push(readSectionHeader(index));
    }
    const strtab = headers[shstrndx];
    if (strtab.offset + strtab.size > fileSize) {
      throw new Error('ELF section name table is out of bounds');
    }
    const names = readExactly(fd, strtab.size, strtab.offset);
    return headers.slice(1).map((sectionHeader) => {
      if (sectionHeader.name >= names.length) {
        throw new Error('ELF section name offset is out of bounds');
      }
      const end = names.indexOf(0, sectionHeader.name);
      return names.toString('latin1', sectionHeader.name, end === -1 ? names.length : end);
    });
  } finally {
    fs.closeSync(fd);
  }
}

function isDebugSectionName(name) {
  return /^\.(?:z?debug_|rela?\.debug_)/.test(name);
}

/** Problems with one strip target: debug sections left, or required symbol tables missing. */
function describeElfStripProblems(sectionNames, label) {
  const problems = [];
  const debugSections = sectionNames.filter(isDebugSectionName);
  if (debugSections.length > 0) {
    problems.push(`${label} still carries debug sections (${debugSections.join(', ')})`);
  }
  for (const required of LINUX_PYTHON_REQUIRED_ELF_SECTIONS) {
    if (!sectionNames.includes(required)) {
      problems.push(`${label} is missing required ${required} section`);
    }
  }
  return problems;
}

/**
 * Apply `strip --strip-debug` to libpython and the interpreter. Already stripped
 * files are skipped, so a re-run leaves them byte-identical. Fails loudly when a
 * target is missing, strip fails, or the result lost .symtab/.dynsym.
 */
function stripLinuxPythonDebugInfo(pythonDir, {
  stripExecutable = 'strip',
  execFileSyncFn = execFileSync,
} = {}) {
  const results = [];
  for (const relTarget of LINUX_PYTHON_STRIP_DEBUG_TARGETS) {
    const target = path.join(pythonDir, ...relTarget.split('/'));
    const stat = lstatOrNull(target);
    if (!stat || !stat.isFile()) {
      throw new Error(`Linux packaged Python strip target is missing or not a regular file: ${relTarget}`);
    }
    const before = readElfSectionNames(target);
    if (!before.some(isDebugSectionName)) {
      const problems = describeElfStripProblems(before, relTarget);
      if (problems.length > 0) {
        throw new Error(problems.join('; '));
      }
      results.push({ path: relTarget, beforeBytes: stat.size, afterBytes: stat.size, stripped: false });
      continue;
    }

    const tempOutput = `${target}.strip-debug.tmp`;
    fs.rmSync(tempOutput, { force: true });
    try {
      try {
        execFileSyncFn(stripExecutable, ['--strip-debug', '-o', tempOutput, target], { stdio: 'pipe' });
      } catch (error) {
        const detail = error.stderr ? String(error.stderr).trim() : error.message;
        throw new Error(
          `strip --strip-debug failed for ${relTarget} (install GNU binutils): ${detail}`,
        );
      }
      const problems = describeElfStripProblems(readElfSectionNames(tempOutput), relTarget);
      if (problems.length > 0) {
        throw new Error(problems.join('; '));
      }
      fs.chmodSync(tempOutput, stat.mode & 0o7777);
      fs.renameSync(tempOutput, target);
    } finally {
      fs.rmSync(tempOutput, { force: true });
    }
    results.push({
      path: relTarget,
      beforeBytes: stat.size,
      afterBytes: fs.statSync(target).size,
      stripped: true,
    });
  }
  return results;
}

function listRuleMatches(pythonDir, rule) {
  const dirPath = path.join(pythonDir, ...rule.dir.split('/').filter(Boolean));
  const dirStat = lstatOrNull(dirPath);
  if (!dirStat || !dirStat.isDirectory()) {
    return [];
  }
  return fs.readdirSync(dirPath)
    .filter((name) => (rule.names ? rule.names.includes(name) : rule.pattern.test(name)))
    .sort()
    .map((name) => path.join(dirPath, name));
}

/** Recursively collect directories with one of `names` under `rootDir`, without descending into matches. */
function findNamedDirectories(rootDir, names) {
  const matches = [];
  const rootStat = lstatOrNull(rootDir);
  if (!rootStat || !rootStat.isDirectory()) {
    return matches;
  }
  const stack = [rootDir];
  while (stack.length > 0) {
    const current = stack.pop();
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      if (!entry.isDirectory()) {
        continue;
      }
      const fullPath = path.join(current, entry.name);
      if (names.includes(entry.name)) {
        matches.push(fullPath);
      } else {
        stack.push(fullPath);
      }
    }
  }
  return matches.sort();
}

/**
 * Every prunable path currently present, grouped by category. Pure listing, so
 * the verifier and size reports share the exact policy the build applies.
 */
function listLinuxPythonPrunablePaths(pythonDir) {
  const categories = [];
  for (const rule of LINUX_PYTHON_PRUNE_RULES) {
    categories.push({ label: rule.label, paths: listRuleMatches(pythonDir, rule) });
  }
  categories.push({
    label: 'site-packages test suites (tests/)',
    paths: findNamedDirectories(path.join(pythonDir, ...LINUX_PYTHON_SITE_PACKAGES_DIR.split('/')), ['tests']),
  });
  // Attribute nested matches to the first enclosing category only.
  const claimed = [];
  for (const category of categories) {
    category.paths = category.paths.filter(
      (candidate) => !claimed.some((parent) => candidate.startsWith(parent + path.sep)),
    );
    claimed.push(...category.paths);
  }
  return categories;
}

/** Remove every prunable path. Returns per-category removed relative paths and bytes. */
function pruneLinuxPythonDeadWeight(pythonDir) {
  const summary = [];
  for (const category of listLinuxPythonPrunablePaths(pythonDir)) {
    let bytes = 0;
    const removed = [];
    for (const target of category.paths) {
      if (!lstatOrNull(target)) {
        continue;
      }
      bytes += measureTreeBytes(target);
      fs.rmSync(target, { recursive: true, force: true });
      removed.push(toPosix(path.relative(pythonDir, target)));
    }
    summary.push({ label: category.label, removed, bytes });
  }
  const shareDir = path.join(pythonDir, 'share');
  const shareStat = lstatOrNull(shareDir);
  if (shareStat && shareStat.isDirectory() && fs.readdirSync(shareDir).length === 0) {
    fs.rmdirSync(shareDir);
  }
  return summary;
}

/** Strip, then prune. Throws on strip failure; safe to re-run on a trimmed tree. */
function trimLinuxPackagedPython(pythonDir, options = {}) {
  const pythonStat = lstatOrNull(pythonDir);
  if (!pythonStat || !pythonStat.isDirectory()) {
    throw new Error(`Linux packaged Python directory is missing: ${pythonDir}`);
  }
  const strip = stripLinuxPythonDebugInfo(pythonDir, options);
  const prune = pruneLinuxPythonDeadWeight(pythonDir);
  return { strip, prune };
}

/** Verifier view: human-readable violations (empty when every trim holds). */
function findLinuxPythonTrimViolations(pythonDir) {
  const violations = [];
  for (const relTarget of LINUX_PYTHON_STRIP_DEBUG_TARGETS) {
    const target = path.join(pythonDir, ...relTarget.split('/'));
    const stat = lstatOrNull(target);
    if (!stat || !stat.isFile()) {
      violations.push(`missing ${relTarget}`);
      continue;
    }
    try {
      violations.push(...describeElfStripProblems(readElfSectionNames(target), relTarget));
    } catch (error) {
      violations.push(`${relTarget} is not a readable ELF64 image: ${error.message}`);
    }
  }
  for (const relBytecode of LINUX_PYTHON_REQUIRED_BYTECODE) {
    const stat = lstatOrNull(path.join(pythonDir, ...relBytecode.split('/')));
    if (!stat || !stat.isFile() || stat.size === 0) {
      violations.push(`shipped bytecode is missing: ${relBytecode}`);
    }
  }
  for (const category of listLinuxPythonPrunablePaths(pythonDir)) {
    for (const target of category.paths) {
      violations.push(`${category.label} still present: ${toPosix(path.relative(pythonDir, target))}`);
    }
  }
  return violations;
}

module.exports = {
  LINUX_PYTHON_PRUNE_RULES,
  LINUX_PYTHON_REQUIRED_BYTECODE,
  LINUX_PYTHON_REQUIRED_ELF_SECTIONS,
  LINUX_PYTHON_STRIP_DEBUG_TARGETS,
  findLinuxPythonTrimViolations,
  isDebugSectionName,
  listLinuxPythonPrunablePaths,
  measureTreeBytes,
  pruneLinuxPythonDeadWeight,
  readElfSectionNames,
  stripLinuxPythonDebugInfo,
  trimLinuxPackagedPython,
};
