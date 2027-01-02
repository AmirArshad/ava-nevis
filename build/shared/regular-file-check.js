'use strict';

// Plain files and folders at an absolute path, without a link on the way to them.

const fs = require('fs');
const path = require('path');

function isSafeAbsoluteSystemPath(candidatePath, { hostPlatform = process.platform } = {}) {
  if (typeof candidatePath !== 'string') {
    return false;
  }
  const trimmed = candidatePath.trim();
  if (!trimmed || trimmed.includes('\0')) {
    return false;
  }
  // Reject UNC paths (\\server\share or //server/share).
  if (trimmed.startsWith('\\\\') || trimmed.startsWith('//')) {
    return false;
  }
  // Reject Windows drive-relative paths like "C:cuda" or "\Windows".
  if (/^[A-Za-z]:(?![\\/])/.test(trimmed)) {
    return false;
  }
  if (trimmed.startsWith('\\')) {
    return false;
  }
  // Reject traversal segments.
  const segments = trimmed.split(/[\\/]+/);
  if (segments.some((segment) => segment === '..')) {
    return false;
  }
  if (/^[A-Za-z]:[\\/]/.test(trimmed)) {
    return true;
  }
  // Allow POSIX absolute paths when simulating Windows detection on POSIX test hosts.
  if (hostPlatform !== 'win32' && trimmed.startsWith('/')) {
    return true;
  }
  return false;
}

function isMacSystemSymlinkAncestor(ancestorPath, hostPlatform) {
  if (hostPlatform !== 'darwin') {
    return false;
  }
  return ancestorPath === '/tmp' || ancestorPath === '/var' || ancestorPath === '/etc';
}

function hasSymlinkAncestor(targetPath, { fsModule = fs, pathModule = path, hostPlatform = process.platform } = {}) {
  if (!fsModule || typeof fsModule.lstatSync !== 'function') {
    return false;
  }
  let current = targetPath;
  const visited = new Set();
  while (current && !visited.has(current)) {
    visited.add(current);
    const parent = pathModule.dirname(current);
    if (!parent || parent === current) {
      break;
    }
    if (!isMacSystemSymlinkAncestor(parent, hostPlatform)) {
      try {
        const stats = fsModule.lstatSync(parent);
        if (stats && typeof stats.isSymbolicLink === 'function' && stats.isSymbolicLink()) {
          return true;
        }
      } catch (_error) {
        return true;
      }
    }
    current = parent;
  }
  return false;
}

function stripTrailingSeparators(rawPath) {
  if (typeof rawPath !== 'string') {
    return '';
  }
  const trimmed = rawPath.trim();
  if (!trimmed) {
    return '';
  }
  if (/^[A-Za-z]:[\\/]+$/.test(trimmed)) {
    return `${trimmed.slice(0, 2)}${trimmed[2]}`;
  }
  if (/^[\\/]+$/.test(trimmed)) {
    return trimmed[0];
  }
  return trimmed.replace(/[\\/]+$/, '');
}

function normalizeForComparison(targetPath, hostPlatform) {
  const stripped = stripTrailingSeparators(targetPath).replace(/\\/g, '/');
  return hostPlatform === 'win32' ? stripped.toLowerCase() : stripped;
}

function doesRealpathMatchOriginal(originalPath, resolvedPath, { hostPlatform = process.platform } = {}) {
  const origNorm = normalizeForComparison(originalPath, hostPlatform);
  const realNorm = normalizeForComparison(resolvedPath, hostPlatform);
  if (origNorm === realNorm) {
    return true;
  }
  if (hostPlatform === 'darwin' && realNorm === `/private${origNorm}`) {
    return true;
  }
  return false;
}

function verifyRegularNonSymlinkDirectory(dirPath, {
  fsModule = fs,
  pathModule = path,
  hostPlatform = process.platform,
  checkAncestors = true,
} = {}) {
  const normalized = stripTrailingSeparators(dirPath);
  if (!isSafeAbsoluteSystemPath(normalized, { hostPlatform })) {
    return { ok: false, reason: 'unsafe_path', resolvedPath: null };
  }
  if (!fsModule || typeof fsModule.lstatSync !== 'function') {
    return { ok: false, reason: 'fs_unavailable', resolvedPath: null };
  }
  let stats;
  try {
    stats = fsModule.lstatSync(normalized);
  } catch (_error) {
    return { ok: false, reason: 'missing', resolvedPath: null };
  }
  if (!stats || (typeof stats.isSymbolicLink === 'function' && stats.isSymbolicLink())) {
    return { ok: false, reason: 'symlink', resolvedPath: null };
  }
  if (typeof stats.isDirectory !== 'function' || !stats.isDirectory()) {
    return { ok: false, reason: 'not_directory', resolvedPath: null };
  }
  if (checkAncestors && hasSymlinkAncestor(normalized, { fsModule, pathModule, hostPlatform })) {
    return { ok: false, reason: 'symlink_ancestor', resolvedPath: null };
  }
  let resolvedPath = normalized;
  if (typeof fsModule.realpathSync === 'function') {
    try {
      resolvedPath = fsModule.realpathSync(normalized);
      if (!doesRealpathMatchOriginal(normalized, resolvedPath, { hostPlatform })) {
        return { ok: false, reason: 'symlink_resolved_mismatch', resolvedPath: null };
      }
    } catch (_error) {
      return { ok: false, reason: 'realpath_failed', resolvedPath: null };
    }
  }
  return { ok: true, reason: null, resolvedPath, path: normalized };
}

function verifyRegularNonSymlinkFile(filePath, {
  fsModule = fs,
  pathModule = path,
  hostPlatform = process.platform,
  containingDir = null,
  requireNonEmpty = true,
  checkAncestors = true,
} = {}) {
  const normalized = stripTrailingSeparators(filePath);
  if (!isSafeAbsoluteSystemPath(normalized, { hostPlatform })) {
    return { ok: false, reason: 'unsafe_path', resolvedPath: null };
  }
  if (!fsModule || typeof fsModule.lstatSync !== 'function') {
    return { ok: false, reason: 'fs_unavailable', resolvedPath: null };
  }
  let stats;
  try {
    stats = fsModule.lstatSync(normalized);
  } catch (_error) {
    return { ok: false, reason: 'missing', resolvedPath: null };
  }
  if (!stats || (typeof stats.isSymbolicLink === 'function' && stats.isSymbolicLink())) {
    return { ok: false, reason: 'symlink', resolvedPath: null };
  }
  if (typeof stats.isFile !== 'function' || !stats.isFile()) {
    return { ok: false, reason: 'not_file', resolvedPath: null };
  }
  if (requireNonEmpty && (!Number.isFinite(stats.size) || stats.size <= 0)) {
    return { ok: false, reason: 'empty_file', resolvedPath: null };
  }
  if (checkAncestors && hasSymlinkAncestor(normalized, { fsModule, pathModule, hostPlatform })) {
    return { ok: false, reason: 'symlink_ancestor', resolvedPath: null };
  }
  let resolvedPath = normalized;
  if (typeof fsModule.realpathSync === 'function') {
    try {
      resolvedPath = fsModule.realpathSync(normalized);
      if (!doesRealpathMatchOriginal(normalized, resolvedPath, { hostPlatform })) {
        return { ok: false, reason: 'symlink_resolved_mismatch', resolvedPath: null };
      }
      if (containingDir) {
        const resolvedParent = fsModule.realpathSync(stripTrailingSeparators(containingDir));
        const rel = pathModule.relative(resolvedParent, resolvedPath);
        if (!rel || rel.startsWith('..') || pathModule.isAbsolute(rel)) {
          return { ok: false, reason: 'outside_directory', resolvedPath: null };
        }
      }
    } catch (_error) {
      return { ok: false, reason: 'realpath_failed', resolvedPath: null };
    }
  }
  return { ok: true, reason: null, resolvedPath, path: normalized };
}

module.exports = {
  isSafeAbsoluteSystemPath,
  verifyRegularNonSymlinkDirectory,
  verifyRegularNonSymlinkFile,
};
