'use strict';

const fs = require('fs');
const path = require('path');

const SUPPORTED_PYTHON_VERSION = '3.13';
const SUPPORTED_PYTHON_ABI_TAG = 'cp313';

function pythonVersionToAbiTag(version) {
  const match = /^(\d+)\.(\d+)/.exec(String(version || '').trim());
  if (!match) {
    return null;
  }
  return `cp${match[1]}${match[2]}`;
}

function abiTagToPythonVersion(abiTag) {
  const match = /^cp(\d)(\d+)$/i.exec(String(abiTag || '').trim());
  if (!match) {
    return null;
  }
  return `${match[1]}.${match[2]}`;
}

/**
 * Extract a CPython version-specific ABI tag (e.g. `cp311`, `cp313`) from a
 * compiled extension filename. Returns `null` for `abi3` wheels and plain C
 * shared libraries such as `libcublas.so.12` or `cudnn64_9.dll`.
 */
function extractPythonExtensionAbiTag(fileName) {
  const name = path.basename(String(fileName || ''));
  if (!name) {
    return null;
  }
  const posixMatch = /\.cpython-(\d)(\d+)(?:t|d|dm)?-[^./]+\.so$/i.exec(name);
  if (posixMatch) {
    return `cp${posixMatch[1]}${posixMatch[2]}`;
  }
  const winMatch = /\.cp(\d)(\d+)(?:t|d|dm)?-[^./]+\.(?:pyd|so)$/i.exec(name);
  if (winMatch) {
    return `cp${winMatch[1]}${winMatch[2]}`;
  }
  return null;
}

function formatAbiLabel(abiTag) {
  const pyVersion = abiTagToPythonVersion(abiTag);
  return pyVersion ? `Python ${pyVersion} (${abiTag})` : String(abiTag || 'unknown');
}

function findForeignPythonAbiExtensions(rootDir, {
  expectedAbiTag = SUPPORTED_PYTHON_ABI_TAG,
  fsModule = fs,
  maxDepth = 6,
  maxEntries = 20000,
} = {}) {
  const normalizedExpected = String(expectedAbiTag || SUPPORTED_PYTHON_ABI_TAG).toLowerCase();
  const existsSync = fsModule.existsSync || fs.existsSync;
  const lstatSync = fsModule.lstatSync || fs.lstatSync;
  const readdirSync = fsModule.readdirSync || fs.readdirSync;
  if (!rootDir || !existsSync(rootDir)) {
    return {
      hasMismatch: false,
      expectedAbiTag: normalizedExpected,
      foundAbis: [],
      sampleFiles: [],
    };
  }

  let rootStats;
  try {
    rootStats = lstatSync(rootDir);
  } catch (_error) {
    return {
      hasMismatch: false,
      expectedAbiTag: normalizedExpected,
      foundAbis: [],
      sampleFiles: [],
    };
  }
  if ((typeof rootStats.isSymbolicLink === 'function' && rootStats.isSymbolicLink())
    || (typeof rootStats.isDirectory === 'function' && !rootStats.isDirectory())) {
    return {
      hasMismatch: false,
      expectedAbiTag: normalizedExpected,
      foundAbis: [],
      sampleFiles: [],
    };
  }

  const foundAbis = new Set();
  const sampleFiles = [];
  const stack = [{ dir: rootDir, rel: '', depth: 0 }];
  let visited = 0;

  while (stack.length > 0 && visited < maxEntries) {
    const { dir, rel, depth } = stack.pop();
    let names;
    try {
      names = readdirSync(dir);
    } catch (_error) {
      continue;
    }
    for (const rawName of names) {
      if (visited >= maxEntries) {
        break;
      }
      visited += 1;
      const name = String(rawName || '');
      if (!name || name === '.' || name === '..') {
        continue;
      }
      const absPath = path.join(dir, name);
      const relPath = rel ? `${rel}/${name}` : name;
      let stats;
      try {
        stats = lstatSync(absPath);
      } catch (_error) {
        continue;
      }
      if (typeof stats.isSymbolicLink === 'function' && stats.isSymbolicLink()) {
        continue;
      }
      if (typeof stats.isDirectory === 'function' && stats.isDirectory()) {
        if (depth < maxDepth) {
          stack.push({ dir: absPath, rel: relPath, depth: depth + 1 });
        }
        continue;
      }
      if (typeof stats.isFile === 'function' && !stats.isFile()) {
        continue;
      }
      const abiTag = extractPythonExtensionAbiTag(name);
      if (abiTag && abiTag.toLowerCase() !== normalizedExpected) {
        foundAbis.add(abiTag.toLowerCase());
        if (sampleFiles.length < 5) {
          sampleFiles.push(relPath);
        }
      }
    }
  }

  const sortedAbis = [...foundAbis].sort();
  return {
    hasMismatch: sortedAbis.length > 0,
    expectedAbiTag: normalizedExpected,
    foundAbis: sortedAbis,
    sampleFiles,
  };
}

function buildPythonAbiMismatchMessage({
  addonName = 'AI add-on',
  foundAbis = [],
  expectedAbiTag = SUPPORTED_PYTHON_ABI_TAG,
  repairGuidance = 'Repair or reinstall this add-on in Settings.',
} = {}) {
  const uniqueAbis = [...new Set((foundAbis || []).map((abi) => String(abi || '').trim().toLowerCase()).filter(Boolean))];
  const foundText = uniqueAbis.length > 0
    ? uniqueAbis.map(formatAbiLabel).join(', ')
    : 'an older Python runtime';
  const expectedText = formatAbiLabel(expectedAbiTag);
  return `${addonName} was built for ${foundText} and is incompatible with ${expectedText}. ${repairGuidance}`;
}

module.exports = {
  SUPPORTED_PYTHON_VERSION,
  SUPPORTED_PYTHON_ABI_TAG,
  pythonVersionToAbiTag,
  abiTagToPythonVersion,
  extractPythonExtensionAbiTag,
  findForeignPythonAbiExtensions,
  buildPythonAbiMismatchMessage,
};
