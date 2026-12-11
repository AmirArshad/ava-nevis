'use strict';

// Leftovers of the retired Whisper engine (removed in v0.5.0, slices H-3/H-4).
//
// Only exact, known folder names inside three known locations are ever
// touched, and every location is a "jail": each folder between the base
// directory and the jail root must be a real directory (no symlink, junction
// or other reparse point), the jail root's real path must be exactly that
// path, and each target must be a real entry whose real parent is the jail.
// Anything unexpected is left in place and reported.
//
// - userData/ai-addons/cuda/windows: the managed Whisper CUDA 12 runtime
//   (generations `windows-cuda12-cp<abi>-v<n>-<uuid>`, `downloads-<uuid>`
//   staging folders and the `active` marker). userData is AvaNevis-owned, so
//   these are removed automatically.
// - macOS ~/Library/Caches/avanevis/mlx_models/whisper-<size>-mlx: MLX Whisper
//   models. The parent folder carries the app name and only AvaNevis wrote
//   there, so these are removed automatically.
// - ~/.cache/huggingface/hub/models--{Systran,guillaumekln}--faster-whisper-*:
//   faster-whisper models in the shared Hugging Face cache. The old code
//   claimed them by folder name only (no marker), and other tools use the same
//   folders, so they are never removed automatically: Settings > Storage lists
//   them with their size and an explicit Remove.

const defaultFs = require('fs');
const defaultPath = require('path');

const RETIRED_WHISPER_MODEL_SIZES = Object.freeze(['tiny', 'base', 'small', 'medium', 'large-v3']);

const RETIRED_WHISPER_HUB_REPO_NAMES = Object.freeze(RETIRED_WHISPER_MODEL_SIZES.flatMap((size) => [
  `models--Systran--faster-whisper-${size}`,
  `models--guillaumekln--faster-whisper-${size}`,
]));

const RETIRED_WHISPER_MLX_DIR_NAMES = Object.freeze(
  RETIRED_WHISPER_MODEL_SIZES.map((size) => `whisper-${size}-mlx`),
);

const WINDOWS_CUDA_JAIL_SEGMENTS = Object.freeze(['ai-addons', 'cuda', 'windows']);
const MAC_MLX_JAIL_SEGMENTS = Object.freeze(['Library', 'Caches', 'avanevis', 'mlx_models']);
const HUB_JAIL_SEGMENTS = Object.freeze(['.cache', 'huggingface', 'hub']);

const WINDOWS_CUDA_GENERATION_PATTERN = /^windows-cuda12-cp\d+-v\d+-[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/;
const WINDOWS_CUDA_DOWNLOADS_PATTERN = /^downloads-[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/;
const WINDOWS_CUDA_ACTIVE_MARKER = 'active';
const WINDOWS_CUDA_ACTIVE_MARKER_MAX_BYTES = 128;

function isPlainName(name) {
  return typeof name === 'string'
    && name.length > 0
    && name !== '.'
    && name !== '..'
    && !/[\\/\0]/.test(name)
    && !/^[A-Za-z]:/.test(name);
}

function comparablePath(value, platform, pathModule) {
  const resolved = pathModule.resolve(value);
  return platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isLinkStat(stats) {
  return Boolean(stats && typeof stats.isSymbolicLink === 'function' && stats.isSymbolicLink());
}

async function lstatOrNull(fsModule, target) {
  try {
    return await fsModule.promises.lstat(target);
  } catch (error) {
    if (error && error.code === 'ENOENT') return null;
    throw error;
  }
}

/**
 * Resolve `base/segments...` as a jail. Returns `{ status: 'missing' }` when a
 * folder does not exist, `{ status: 'refused', reason }` on any doubt, or
 * `{ status: 'ok', jailPath, realJail }`. The base itself may be a link (a
 * moved home or userData folder); nothing below it may be.
 */
async function resolveJail(baseDir, segments, { fsModule = defaultFs, pathModule = defaultPath, platform = process.platform } = {}) {
  if (!baseDir || typeof baseDir !== 'string' || !pathModule.isAbsolute(baseDir)) {
    return { status: 'refused', reason: 'base directory is not an absolute path' };
  }
  if (!segments.every(isPlainName)) {
    return { status: 'refused', reason: 'jail segment is not a plain folder name' };
  }
  const baseStats = await lstatOrNull(fsModule, baseDir);
  if (!baseStats) return { status: 'missing' };
  let realBase;
  try {
    realBase = await fsModule.promises.realpath(baseDir);
  } catch (error) {
    if (error && error.code === 'ENOENT') return { status: 'missing' };
    throw error;
  }
  const realBaseStats = await fsModule.promises.stat(realBase);
  if (!realBaseStats.isDirectory()) {
    return { status: 'refused', reason: 'base path is not a directory' };
  }

  let current = baseDir;
  for (const segment of segments) {
    current = pathModule.join(current, segment);
    const stats = await lstatOrNull(fsModule, current);
    if (!stats) return { status: 'missing' };
    if (isLinkStat(stats)) {
      return { status: 'refused', reason: `${current} is a symbolic link or junction` };
    }
    if (!stats.isDirectory()) {
      return { status: 'refused', reason: `${current} is not a directory` };
    }
  }
  const realJail = await fsModule.promises.realpath(current);
  const expected = pathModule.join(realBase, ...segments);
  if (comparablePath(realJail, platform, pathModule) !== comparablePath(expected, platform, pathModule)) {
    return { status: 'refused', reason: `${current} resolves outside its expected location` };
  }
  return { status: 'ok', jailPath: current, realJail };
}

async function measureTree(fsModule, pathModule, rootDir) {
  let bytes = 0;
  const stack = [rootDir];
  while (stack.length > 0) {
    const dir = stack.pop();
    let entries;
    try {
      entries = await fsModule.promises.readdir(dir, { withFileTypes: true });
    } catch (error) {
      if (error && (error.code === 'ENOENT' || error.code === 'EACCES' || error.code === 'EPERM')) continue;
      throw error;
    }
    for (const entry of entries) {
      const full = pathModule.join(dir, entry.name);
      const stats = await lstatOrNull(fsModule, full);
      if (!stats || isLinkStat(stats)) continue;
      if (stats.isDirectory()) {
        stack.push(full);
      } else if (stats.isFile()) {
        bytes += stats.size;
      }
    }
  }
  return bytes;
}

/**
 * Verify `jail/name` via lstat + realpath against `jail.realJail` without
 * following links or doing any recursive walk.
 */
async function verifyJailedEntry(jail, name, {
  kind,
  maxBytes = null,
  fsModule = defaultFs,
  pathModule = defaultPath,
  platform = process.platform,
} = {}) {
  if (!isPlainName(name)) {
    return { status: 'refused', target: null, realTarget: null, reason: 'not a plain folder name' };
  }
  const target = pathModule.join(jail.jailPath, name);
  const realCandidate = pathModule.join(jail.realJail, name);
  const stats = await lstatOrNull(fsModule, realCandidate);
  if (!stats) return { status: 'absent', target, realTarget: null };
  if (isLinkStat(stats)) {
    return { status: 'refused', target, realTarget: null, reason: 'symbolic link or junction' };
  }
  if (kind === 'directory' && !stats.isDirectory()) {
    return { status: 'refused', target, realTarget: null, reason: 'not a directory' };
  }
  if (kind === 'file' && (!stats.isFile() || (maxBytes != null && stats.size > maxBytes))) {
    return { status: 'refused', target, realTarget: null, reason: 'not the expected small regular file' };
  }
  const realTarget = await fsModule.promises.realpath(realCandidate);
  const realParent = pathModule.dirname(realTarget);
  if (comparablePath(realParent, platform, pathModule) !== comparablePath(jail.realJail, platform, pathModule)
      || comparablePath(realTarget, platform, pathModule) !== comparablePath(realCandidate, platform, pathModule)) {
    return { status: 'refused', target, realTarget: null, reason: 'resolves outside its folder' };
  }
  return { status: 'ok', target, realTarget, size: stats.size };
}

/**
 * Inspect `jail/name` and decide whether it may be removed. Never follows a
 * link. Returns `{ status: 'absent' | 'refused' | 'ok', target, realTarget, reason, bytes }`.
 */
async function inspectJailedEntry(jail, name, {
  kind,
  maxBytes = null,
  measure = false,
  fsModule = defaultFs,
  pathModule = defaultPath,
  platform = process.platform,
} = {}) {
  const verified = await verifyJailedEntry(jail, name, {
    kind,
    maxBytes,
    fsModule,
    pathModule,
    platform,
  });
  if (verified.status !== 'ok') {
    return verified;
  }
  const bytes = kind === 'directory'
    ? (measure ? await measureTree(fsModule, pathModule, verified.realTarget) : null)
    : verified.size;
  return { status: 'ok', target: verified.target, realTarget: verified.realTarget, bytes };
}

async function removeInspectedEntry(jail, name, kind, {
  maxBytes = null,
  fsModule = defaultFs,
  pathModule = defaultPath,
  platform = process.platform,
} = {}) {
  // Re-verify lstat + realpath immediately before destructive removal so a
  // symlink/junction swap during an earlier measureTree walk is caught.
  const verified = await verifyJailedEntry(jail, name, {
    kind,
    maxBytes,
    fsModule,
    pathModule,
    platform,
  });
  if (verified.status === 'absent') {
    return { status: 'absent', target: verified.target };
  }
  if (verified.status !== 'ok') {
    return { status: 'refused', target: verified.target, reason: verified.reason };
  }
  if (kind === 'directory') {
    // fs.rm never follows links inside the tree; it unlinks them.
    await fsModule.promises.rm(verified.realTarget, { recursive: true, force: false });
  } else {
    await fsModule.promises.unlink(verified.realTarget);
  }
  return { status: 'ok', target: verified.target, realTarget: verified.realTarget };
}

async function removeEmptyJail(jail, { fsModule = defaultFs, pathModule = defaultPath, platform = process.platform } = {}) {
  try {
    const stats = await lstatOrNull(fsModule, jail.realJail);
    if (!stats || isLinkStat(stats) || !stats.isDirectory()) return false;
    const currentReal = await fsModule.promises.realpath(jail.realJail);
    if (comparablePath(currentReal, platform, pathModule) !== comparablePath(jail.realJail, platform, pathModule)) {
      return false;
    }
    const remaining = await fsModule.promises.readdir(currentReal);
    if (remaining.length > 0) return false;
    await fsModule.promises.rmdir(currentReal);
    return true;
  } catch (_error) {
    return false;
  }
}

function createReport() {
  return { removed: [], refused: [], errors: [], kept: [], freedBytes: 0, stopped: false };
}

async function cleanJail(report, jailResult, entries, {
  shouldContinue,
  removeJailWhenEmpty,
  fsModule,
  pathModule,
  platform,
}) {
  if (jailResult.status === 'missing') return;
  if (jailResult.status !== 'ok') {
    report.refused.push({ path: null, reason: jailResult.reason });
    return;
  }
  for (const { name, kind, maxBytes } of entries) {
    if (!shouldContinue()) {
      report.stopped = true;
      return;
    }
    let inspected = null;
    try {
      inspected = await inspectJailedEntry(jailResult, name, {
        kind, maxBytes, measure: true, fsModule, pathModule, platform,
      });
      if (inspected.status === 'absent') continue;
      if (inspected.status === 'refused') {
        report.refused.push({ path: inspected.target, reason: inspected.reason });
        continue;
      }
      const removal = await removeInspectedEntry(jailResult, name, kind, {
        maxBytes, fsModule, pathModule, platform,
      });
      if (removal.status === 'absent') continue;
      if (removal.status === 'refused') {
        report.refused.push({ path: removal.target, reason: removal.reason });
        continue;
      }
      report.removed.push(inspected.target);
      report.freedBytes += Number(inspected.bytes) || 0;
    } catch (error) {
      report.errors.push({
        path: inspected && inspected.target ? inspected.target : pathModule.join(jailResult.jailPath, name),
        message: error && error.message ? error.message : String(error),
      });
    }
  }
  if (removeJailWhenEmpty && report.errors.length === 0) {
    await removeEmptyJail(jailResult, { fsModule, pathModule, platform });
  }
}

/**
 * Remove orphaned Whisper artifacts that AvaNevis owns: the managed Whisper
 * CUDA 12 runtime under userData and (macOS) the MLX Whisper model cache.
 * Idempotent; a profile with nothing to clean returns an empty report.
 * `shouldContinue` is checked before every removal (quit, new work).
 */
async function cleanupRetiredWhisperArtifacts({
  userDataDir,
  homeDir,
  platform = process.platform,
  fsModule = defaultFs,
  pathModule = defaultPath,
  shouldContinue = () => true,
} = {}) {
  const report = createReport();
  const options = { fsModule, pathModule, platform };

  if (userDataDir) {
    try {
      const jail = await resolveJail(userDataDir, WINDOWS_CUDA_JAIL_SEGMENTS, options);
      let entries = [];
      if (jail.status === 'ok') {
        const names = await fsModule.promises.readdir(jail.jailPath);
        for (const name of names.sort()) {
          if (WINDOWS_CUDA_GENERATION_PATTERN.test(name) || WINDOWS_CUDA_DOWNLOADS_PATTERN.test(name)) {
            entries.push({ name, kind: 'directory' });
          } else if (name === WINDOWS_CUDA_ACTIVE_MARKER) {
            entries.push({ name, kind: 'file', maxBytes: WINDOWS_CUDA_ACTIVE_MARKER_MAX_BYTES });
          } else {
            report.kept.push(pathModule.join(jail.jailPath, name));
          }
        }
        // Drop the marker first so an interrupted run never leaves it pointing
        // at a half-removed generation.
        entries = [
          ...entries.filter((entry) => entry.kind === 'file'),
          ...entries.filter((entry) => entry.kind !== 'file'),
        ];
      }
      await cleanJail(report, jail, entries, {
        ...options,
        shouldContinue,
        removeJailWhenEmpty: report.kept.length === 0,
      });
    } catch (error) {
      report.errors.push({ path: pathModule.join(userDataDir, ...WINDOWS_CUDA_JAIL_SEGMENTS), message: error.message });
    }
  }

  if (platform === 'darwin' && homeDir && !report.stopped) {
    try {
      const jail = await resolveJail(homeDir, MAC_MLX_JAIL_SEGMENTS, options);
      await cleanJail(report, jail, RETIRED_WHISPER_MLX_DIR_NAMES.map((name) => ({ name, kind: 'directory' })), {
        ...options,
        shouldContinue,
        removeJailWhenEmpty: true,
      });
    } catch (error) {
      report.errors.push({ path: pathModule.join(homeDir, ...MAC_MLX_JAIL_SEGMENTS), message: error.message });
    }
  }

  return report;
}

/**
 * List faster-whisper repo folders in the shared Hugging Face hub cache that
 * an earlier AvaNevis may have downloaded. Never deletes anything.
 */
async function listRetiredWhisperHubCaches({
  homeDir,
  platform = process.platform,
  fsModule = defaultFs,
  pathModule = defaultPath,
} = {}) {
  const options = { fsModule, pathModule, platform };
  if (!homeDir) return { items: [], refusedReason: null };
  const jail = await resolveJail(homeDir, HUB_JAIL_SEGMENTS, options);
  if (jail.status === 'missing') return { items: [], refusedReason: null };
  if (jail.status !== 'ok') return { items: [], refusedReason: jail.reason };
  const items = [];
  for (const name of RETIRED_WHISPER_HUB_REPO_NAMES) {
    try {
      const inspected = await inspectJailedEntry(jail, name, { kind: 'directory', measure: true, ...options });
      if (inspected.status === 'ok') {
        items.push({ id: name, path: inspected.target, bytes: inspected.bytes });
      }
    } catch (error) {
      if (error && (error.code === 'EACCES' || error.code === 'EPERM' || error.code === 'ENOENT')) {
        continue;
      }
      throw error;
    }
  }
  return { items, refusedReason: null };
}

/**
 * Remove one faster-whisper repo folder from the shared Hugging Face hub
 * cache on an explicit user request. `id` must be one of the exact names.
 */
async function removeRetiredWhisperHubCache({
  homeDir,
  id,
  platform = process.platform,
  fsModule = defaultFs,
  pathModule = defaultPath,
} = {}) {
  const options = { fsModule, pathModule, platform };
  if (!RETIRED_WHISPER_HUB_REPO_NAMES.includes(id)) {
    return { success: false, code: 'RETIRED_WHISPER_CACHE_UNKNOWN', error: 'This is not a retired Whisper model folder.' };
  }
  const jail = await resolveJail(homeDir, HUB_JAIL_SEGMENTS, options);
  if (jail.status === 'missing') return { success: true, removed: false, freedBytes: 0 };
  if (jail.status !== 'ok') {
    return { success: false, code: 'RETIRED_WHISPER_CACHE_REFUSED', error: `Left in place: ${jail.reason}.` };
  }
  const inspected = await inspectJailedEntry(jail, id, { kind: 'directory', measure: true, ...options });
  if (inspected.status === 'absent') return { success: true, removed: false, freedBytes: 0 };
  if (inspected.status !== 'ok') {
    return { success: false, code: 'RETIRED_WHISPER_CACHE_REFUSED', error: `Left in place: ${inspected.reason}.` };
  }
  const removal = await removeInspectedEntry(jail, id, 'directory', options);
  if (removal.status === 'absent') return { success: true, removed: false, freedBytes: 0 };
  if (removal.status !== 'ok') {
    return { success: false, code: 'RETIRED_WHISPER_CACHE_REFUSED', error: `Left in place: ${removal.reason}.` };
  }
  return { success: true, removed: true, path: inspected.target, freedBytes: Number(inspected.bytes) || 0 };
}

module.exports = {
  RETIRED_WHISPER_HUB_REPO_NAMES,
  RETIRED_WHISPER_MLX_DIR_NAMES,
  RETIRED_WHISPER_MODEL_SIZES,
  WINDOWS_CUDA_GENERATION_PATTERN,
  cleanJail,
  cleanupRetiredWhisperArtifacts,
  createReport,
  listRetiredWhisperHubCaches,
  removeRetiredWhisperHubCache,
  resolveJail,
};
