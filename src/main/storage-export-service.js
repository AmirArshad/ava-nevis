'use strict';

/**
 * Local storage telemetry, safe transient-cache cleanup, and streaming ZIP64
 * user-data export service for the AvaNevis main process.
 *
 * Owns 5 IPC channels:
 * - `get-storage-usage`
 * - `open-data-folder`
 * - `clear-transient-caches`
 * - `export-user-data-zip`
 * - `cancel-data-export`
 */

const defaultPath = require('path');
const defaultFs = require('fs');
const defaultOs = require('os');

const { createZip64Writer } = require('./zip64-writer');
const {
  isPathInsideDirectory,
  resolveExistingRealPath,
} = require('../main-process/path-safety-helpers');
const {
  getModelDownloadCacheDir,
  getMacMLXCacheDir,
} = require('../main-process/transcription-model-helpers');
const {
  applySpeakerNamesToMarkdown,
  convertTranscriptMarkdownToPlainText,
} = require('../renderer/subtitle-export-helpers');

const EXPORT_SCHEMA_VERSION = 'avanevis-export-v1';
const EXPORT_PROGRESS_CHANNEL = 'data-export-progress';
const DISK_SPACE_HEADROOM_BYTES = 64 * 1024 * 1024; // 64 MiB
const PROGRESS_THROTTLE_MS = 50;

const SECRET_KEY_RE = /token|secret|password|key|auth|credential|cookie|bearer|safestorage/i;
const OPAQUE_DEVICE_ID_KEY_RE = /(?:deviceid|sinkid|sourceid|adapterid|hardwareid|audioid)$/i;
const PATH_FIELD_KEY_RE = /(?:^path$|Path$)/;

const SECRET_VALUE_RE = /^(?:hf_[A-Za-z0-9]{10,}|sk-[A-Za-z0-9_-]{16,}|Bearer\s+\S+|ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/i;
const WINDOWS_ABS_PATH_RE = /^[A-Za-z]:[\\/]/;
const UNC_PATH_RE = /^\\\\[^\\]/;
const FILE_URI_RE = /^file:\/\//i;
const UNIX_KNOWN_ROOT_RE = /^\/(?:Users|home|root|Volumes|private|var|tmp|etc|opt|usr|mnt|media|Library|Applications|System|srv|run|proc|dev|bin|sbin)(?:\/|$)/i;
const UNIX_MULTI_SEGMENT_ABS_RE = /^\/[^/\s]+\/[^/\s]+/;
const TILDE_PATH_RE = /^~[\\/]/;

const TRANSIENT_FILE_SUFFIXES = [
  '.download',
  '.incomplete',
  '.part',
  '.zip.tmp',
  '.tmp',
];

const OS_JUNK_FILENAMES = new Set([
  '.ds_store',
  'thumbs.db',
  'desktop.ini',
]);

function looksLikeAbsoluteHostPath(value) {
  if (typeof value !== 'string') {
    return false;
  }
  const trimmed = value.trim();
  if (!trimmed) {
    return false;
  }
  return (
    WINDOWS_ABS_PATH_RE.test(trimmed)
    || UNC_PATH_RE.test(trimmed)
    || FILE_URI_RE.test(trimmed)
    || UNIX_KNOWN_ROOT_RE.test(trimmed)
    || UNIX_MULTI_SEGMENT_ABS_RE.test(trimmed)
    || TILDE_PATH_RE.test(trimmed)
  );
}

function isSafeTransientCacheFile(fileName) {
  const lower = String(fileName || '').toLowerCase();
  if (!lower) {
    return false;
  }
  return TRANSIENT_FILE_SUFFIXES.some((suffix) => lower.endsWith(suffix));
}

function isExcludedRecordingDirName(dirName) {
  const lower = String(dirName || '').toLowerCase();
  return (
    lower === '.capture'
    || lower.startsWith('.capture')
    || lower.startsWith('.audio-import-')
    || lower.startsWith('.meeting-import-')
  );
}

function isExcludedRecordingFileName(fileName) {
  const lower = String(fileName || '').toLowerCase();
  if (!lower) {
    return true;
  }
  if (lower === 'meetings.json') {
    return true;
  }
  if (OS_JUNK_FILENAMES.has(lower) || lower.startsWith('._')) {
    return true;
  }
  if (lower.startsWith('.meeting-import-') || lower.startsWith('.audio-import-')) {
    return true;
  }
  if (
    lower.endsWith('.pcm.tmp')
    || lower.endsWith('.temp.wav')
    || lower.endsWith('.lock')
    || lower.endsWith('.recovery-request.json')
    || lower.endsWith('.tmp')
  ) {
    return true;
  }
  return false;
}

/**
 * Sanitize a renderer settings snapshot for portable export.
 *
 * Strips any key matching secret/credential patterns, opaque hardware device
 * IDs, secret-looking values, and any string value that resembles an absolute
 * host filesystem path.
 */
function sanitizePortableSettings(rawSettings, seen = new WeakSet()) {
  if (!rawSettings || typeof rawSettings !== 'object' || Array.isArray(rawSettings)) {
    return {};
  }
  if (seen.has(rawSettings)) {
    return {};
  }
  seen.add(rawSettings);

  const clean = {};
  for (const [key, value] of Object.entries(rawSettings)) {
    if (SECRET_KEY_RE.test(key) || OPAQUE_DEVICE_ID_KEY_RE.test(key)) {
      continue;
    }
    if (value === undefined) {
      continue;
    }
    if (value === null || typeof value === 'boolean' || typeof value === 'number') {
      if (typeof value === 'number' && !Number.isFinite(value)) {
        continue;
      }
      clean[key] = value;
      continue;
    }
    if (typeof value === 'string') {
      if (looksLikeAbsoluteHostPath(value) || SECRET_VALUE_RE.test(value.trim())) {
        continue;
      }
      clean[key] = value;
      continue;
    }
    if (Array.isArray(value)) {
      const sanitizedItems = [];
      for (const item of value) {
        if (item === null || typeof item === 'boolean') {
          sanitizedItems.push(item);
        } else if (typeof item === 'number' && Number.isFinite(item)) {
          sanitizedItems.push(item);
        } else if (typeof item === 'string') {
          if (!looksLikeAbsoluteHostPath(item) && !SECRET_VALUE_RE.test(item.trim())) {
            sanitizedItems.push(item);
          }
        } else if (item && typeof item === 'object' && !Array.isArray(item)) {
          sanitizedItems.push(sanitizePortableSettings(item, seen));
        }
      }
      clean[key] = sanitizedItems;
      continue;
    }
    if (typeof value === 'object') {
      clean[key] = sanitizePortableSettings(value, seen);
    }
  }
  return clean;
}

function tryRelativizeRecordingPath(rawPath, recordingsDir, { path = defaultPath, fs = defaultFs } = {}) {
  if (typeof rawPath !== 'string') {
    return null;
  }
  const trimmed = rawPath.trim();
  if (!trimmed) {
    return null;
  }

  // Already a safe portable relative path under recordings/
  if (!looksLikeAbsoluteHostPath(trimmed) && !path.isAbsolute(trimmed)) {
    const posix = trimmed.replace(/\\/g, '/').replace(/^\.\//, '');
    const parts = posix.split('/').filter(Boolean);
    if (parts.length === 0 || parts.some((p) => p === '.' || p === '..')) {
      return null;
    }
    return parts[0] === 'recordings' ? parts.join('/') : `recordings/${parts.join('/')}`;
  }

  if (!recordingsDir) {
    return null;
  }

  // Reject cross-OS absolute paths that cannot live inside the host recordingsDir
  if (process.platform !== 'win32' && (WINDOWS_ABS_PATH_RE.test(trimmed) || UNC_PATH_RE.test(trimmed))) {
    return null;
  }
  if (FILE_URI_RE.test(trimmed)) {
    return null;
  }

  const candidateBases = [path.resolve(recordingsDir)];
  try {
    const realBase = resolveExistingRealPath(recordingsDir, fs);
    if (realBase && !candidateBases.includes(realBase)) {
      candidateBases.push(realBase);
    }
  } catch (_) {
    // Ignore realpath errors for non-existent test fixtures.
  }

  const candidateTargets = [path.resolve(trimmed)];
  try {
    const realTarget = resolveExistingRealPath(trimmed, fs);
    if (realTarget && !candidateTargets.includes(realTarget)) {
      candidateTargets.push(realTarget);
    }
  } catch (_) {
    // Ignore realpath errors.
  }

  for (const base of candidateBases) {
    for (const target of candidateTargets) {
      const rel = path.relative(base, target);
      if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
        const posixRel = rel.split(path.sep).join('/').replace(/\\/g, '/');
        if (posixRel && !posixRel.split('/').some((seg) => !seg || seg === '.' || seg === '..')) {
          return `recordings/${posixRel}`;
        }
      }
    }
  }

  return null;
}

/**
 * Normalize a meeting record from `meetings.json` so all file paths inside
 * `recordingsDir` become portable `recordings/<relPath>` strings and any
 * absolute host paths outside `recordingsDir` are stripped.
 */
function normalizePortableMeetingRecord(record, recordingsDir, opts = {}) {
  if (!record || typeof record !== 'object' || Array.isArray(record)) {
    return record;
  }

  const visit = (node, seen = new WeakSet()) => {
    if (node === null || node === undefined || typeof node !== 'object') {
      return node;
    }
    if (seen.has(node)) {
      return null;
    }
    seen.add(node);

    if (Array.isArray(node)) {
      return node.map((item) => {
        if (typeof item === 'string') {
          if (SECRET_VALUE_RE.test(item.trim())) {
            return undefined;
          }
          if (looksLikeAbsoluteHostPath(item)) {
            return tryRelativizeRecordingPath(item, recordingsDir, opts) ?? undefined;
          }
          return item;
        }
        return visit(item, seen);
      }).filter((item) => item !== undefined);
    }

    const out = {};
    for (const [key, value] of Object.entries(node)) {
      if (SECRET_KEY_RE.test(key)) {
        continue;
      }
      if (typeof value === 'string') {
        if (SECRET_VALUE_RE.test(value.trim())) {
          continue;
        }
        if (PATH_FIELD_KEY_RE.test(key)) {
          const portable = tryRelativizeRecordingPath(value, recordingsDir, opts);
          if (portable) {
            out[key] = portable;
          }
          continue;
        }
        if (looksLikeAbsoluteHostPath(value)) {
          const portable = tryRelativizeRecordingPath(value, recordingsDir, opts);
          if (portable) {
            out[key] = portable;
          }
          continue;
        }
        out[key] = value;
        continue;
      }
      out[key] = visit(value, seen);
    }
    return out;
  };

  return visit(record);
}

function sanitizeExportSlug(rawTitle, fallback = 'chat') {
  const cleaned = String(rawTitle || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60)
    .replace(/-+$/g, '');
  return cleaned || fallback;
}

function formatChatScopeSummary(scope) {
  if (!scope || typeof scope !== 'object') {
    return 'All recordings';
  }
  if (scope.type === 'none') {
    return 'General chat (no recordings)';
  }
  if (scope.type === 'selected_meetings') {
    const count = Array.isArray(scope.meetingIds) ? scope.meetingIds.length : 0;
    return count === 1 ? '1 selected recording' : `${count} selected recordings`;
  }
  const parts = ['All recordings'];
  if (scope.dateFrom || scope.dateTo) {
    parts.push(`date ${scope.dateFrom || '...'} to ${scope.dateTo || '...'}`);
  }
  if (Array.isArray(scope.tags) && scope.tags.length > 0) {
    parts.push(`tags: ${scope.tags.join(', ')}`);
  }
  return parts.join(' · ');
}

/**
 * Render a single AvaNevis chat thread into a human-readable Markdown document.
 */
function renderChatThreadMarkdown(thread) {
  const safeThread = thread && typeof thread === 'object' ? thread : {};
  const title = typeof safeThread.title === 'string' && safeThread.title.trim()
    ? safeThread.title.trim()
    : 'Untitled Chat';
  const lines = [`# ${title}`, ''];

  if (safeThread.id) {
    lines.push(`- **Thread ID:** ${safeThread.id}`);
  }
  if (safeThread.createdAt) {
    lines.push(`- **Created:** ${safeThread.createdAt}`);
  }
  if (safeThread.updatedAt) {
    lines.push(`- **Updated:** ${safeThread.updatedAt}`);
  }
  lines.push(`- **Scope:** ${formatChatScopeSummary(safeThread.scope)}`);
  if (safeThread.modelId) {
    lines.push(`- **Model:** ${safeThread.modelId}`);
  }

  lines.push('', '---', '');

  const messages = Array.isArray(safeThread.messages) ? safeThread.messages : [];
  if (messages.length === 0) {
    lines.push('_No messages in this thread._', '');
    return `${lines.join('\n').trimEnd()}\n`;
  }

  for (const msg of messages) {
    if (!msg || typeof msg !== 'object') {
      continue;
    }
    const roleLabel = msg.role === 'assistant' ? 'Assistant' : 'User';
    const metaBits = [];
    if (msg.createdAt) {
      metaBits.push(msg.createdAt);
    }
    if (msg.role === 'assistant' && (msg.modelName || msg.modelId)) {
      metaBits.push(msg.modelName || msg.modelId);
    }
    const headerSuffix = metaBits.length > 0 ? ` (${metaBits.join(' · ')})` : '';
    lines.push(`## ${roleLabel}${headerSuffix}`, '');
    const body = typeof msg.content === 'string' ? msg.content.trim() : '';
    lines.push(body || '_Empty message_', '');

    if (msg.role === 'assistant' && Array.isArray(msg.citations) && msg.citations.length > 0) {
      lines.push('### Citations', '');
      for (const citation of msg.citations) {
        if (!citation || typeof citation !== 'object') continue;
        const ev = citation.evidenceId ? `[${citation.evidenceId}] ` : '';
        const mt = citation.meetingTitle || citation.meetingId || 'Recording';
        const datePart = citation.meetingDate ? ` (${citation.meetingDate})` : '';
        const excerpt = citation.excerpt ? ` — ${String(citation.excerpt).replace(/\s+/g, ' ').trim()}` : '';
        lines.push(`- ${ev}${mt}${datePart}${excerpt}`);
      }
      lines.push('');
    }
  }

  return `${lines.join('\n').trimEnd()}\n`;
}

function formatDateStamp(date) {
  const d = date instanceof Date && Number.isFinite(date.getTime()) ? date : new Date();
  const yyyy = String(d.getFullYear());
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
}

/**
 * Create the storage telemetry, cache-cleanup, and ZIP64 export service.
 *
 * @param {object} deps
 * @param {import('electron').App} deps.app
 * @param {typeof import('path')} [deps.path]
 * @param {typeof import('fs')} [deps.fs]
 * @param {typeof import('os')} [deps.os]
 * @param {import('electron').Dialog} deps.dialog
 * @param {typeof import('electron').BrowserWindow} [deps.BrowserWindow]
 * @param {import('electron').Shell} deps.shell
 * @param {Function} [deps.sendToRenderer]
 * @param {Function} [deps.assertTrustedRendererSender]
 * @param {Function} [deps.hasActiveDownloadsOrCompute]
 * @param {string} [deps.platform]
 * @param {string} [deps.arch]
 * @param {string} [deps.homeDir]
 * @param {Function} [deps.nowFn]
 */
function createStorageExportService(deps = {}) {
  const {
    app,
    path = defaultPath,
    fs = defaultFs,
    os = defaultOs,
    dialog,
    BrowserWindow = null,
    shell,
    sendToRenderer = () => {},
    assertTrustedRendererSender = null,
    hasActiveDownloadsOrCompute = () => false,
    platform = process.platform,
    homeDir = null,
    nowFn = () => new Date(),
  } = deps;

  let activeExport = null;

  function getUserDataDir() {
    return app.getPath('userData');
  }

  function getHomeDir() {
    return homeDir || os.homedir();
  }

  function getAiCacheRoots() {
    const userDataDir = getUserDataDir();
    const resolvedHome = getHomeDir();
    const candidates = [
      path.join(userDataDir, 'ai-addons'),
      getModelDownloadCacheDir(resolvedHome),
    ];
    if (platform === 'darwin') {
      candidates.push(getMacMLXCacheDir(resolvedHome));
    }

    const seen = new Set();
    const unique = [];
    for (const dir of candidates) {
      const resolved = path.resolve(dir);
      const key = platform === 'win32' ? resolved.toLowerCase() : resolved;
      if (!seen.has(key)) {
        seen.add(key);
        unique.push(resolved);
      }
    }
    return unique;
  }

  async function walkDirectory(rootDir, visitor) {
    let rootStats;
    try {
      rootStats = await fs.promises.lstat(rootDir);
    } catch (err) {
      if (err && (err.code === 'ENOENT' || err.code === 'EACCES' || err.code === 'EPERM')) {
        return;
      }
      throw err;
    }
    if (rootStats.isSymbolicLink() || !rootStats.isDirectory()) {
      return;
    }

    const stack = [rootDir];
    while (stack.length > 0) {
      const currentDir = stack.pop();
      let entries;
      try {
        entries = await fs.promises.readdir(currentDir, { withFileTypes: true });
      } catch (err) {
        if (err && (err.code === 'ENOENT' || err.code === 'EACCES' || err.code === 'EPERM')) {
          continue;
        }
        throw err;
      }

      for (const entry of entries) {
        const fullPath = path.join(currentDir, entry.name);
        let stats;
        try {
          stats = await fs.promises.lstat(fullPath);
        } catch (err) {
          if (err && (err.code === 'ENOENT' || err.code === 'EACCES' || err.code === 'EPERM')) {
            continue;
          }
          throw err;
        }
        if (stats.isSymbolicLink()) {
          continue;
        }
        if (stats.isDirectory()) {
          const shouldDescend = await visitor({
            fullPath,
            name: entry.name,
            stats,
            isDirectory: true,
          });
          if (shouldDescend !== false) {
            stack.push(fullPath);
          }
        } else if (stats.isFile()) {
          await visitor({
            fullPath,
            name: entry.name,
            stats,
            isDirectory: false,
          });
        }
      }
    }
  }

  async function measureDirectory(rootDir) {
    let bytes = 0;
    let fileCount = 0;
    await walkDirectory(rootDir, ({ stats, isDirectory }) => {
      if (!isDirectory) {
        bytes += stats.size;
        fileCount += 1;
      }
    });
    return { bytes, fileCount };
  }

  async function getStorageUsage() {
    const userDataDir = getUserDataDir();
    const [recordings, chat, searchIndex] = await Promise.all([
      measureDirectory(path.join(userDataDir, 'recordings')),
      measureDirectory(path.join(userDataDir, 'chat')),
      measureDirectory(path.join(userDataDir, 'search')),
    ]);

    const aiModels = { bytes: 0, fileCount: 0 };
    const transientCaches = { bytes: 0, fileCount: 0 };

    for (const rootDir of getAiCacheRoots()) {
      await walkDirectory(rootDir, ({ name, stats, isDirectory }) => {
        if (isDirectory) {
          return true;
        }
        if (isSafeTransientCacheFile(name)) {
          transientCaches.bytes += stats.size;
          transientCaches.fileCount += 1;
        } else {
          aiModels.bytes += stats.size;
          aiModels.fileCount += 1;
        }
        return true;
      });
    }

    const totalBytes = (
      recordings.bytes
      + chat.bytes
      + searchIndex.bytes
      + aiModels.bytes
      + transientCaches.bytes
    );

    return {
      recordings,
      chat,
      searchIndex,
      aiModels,
      transientCaches,
      totalBytes,
      dataDir: userDataDir,
    };
  }

  async function openDataFolder() {
    const dataDir = getUserDataDir();
    await fs.promises.mkdir(dataDir, { recursive: true });
    const openError = await shell.openPath(dataDir);
    if (openError) {
      return {
        success: false,
        path: dataDir,
        error: openError,
      };
    }
    return {
      success: true,
      path: dataDir,
    };
  }

  async function clearTransientCaches() {
    const busy = await Promise.resolve(hasActiveDownloadsOrCompute());
    if (busy) {
      return {
        success: false,
        code: 'CACHE_CLEAR_BUSY',
        error: 'Cannot clear temporary caches while downloads, recordings, or local AI jobs are active.',
      };
    }

    let freedBytes = 0;
    let removedCount = 0;

    for (const rootDir of getAiCacheRoots()) {
      const candidates = [];
      await walkDirectory(rootDir, ({ fullPath, name, stats, isDirectory }) => {
        if (!isDirectory && isSafeTransientCacheFile(name)) {
          candidates.push({ fullPath, size: stats.size });
        }
        return true;
      });

      for (const candidate of candidates) {
        if (!isPathInsideDirectory(candidate.fullPath, rootDir, fs)) {
          continue;
        }
        let stats;
        try {
          stats = await fs.promises.lstat(candidate.fullPath);
        } catch (err) {
          if (err && err.code === 'ENOENT') continue;
          throw err;
        }
        if (stats.isSymbolicLink() || !stats.isFile()) {
          continue;
        }
        try {
          await fs.promises.unlink(candidate.fullPath);
          freedBytes += stats.size;
          removedCount += 1;
        } catch (err) {
          if (err && err.code !== 'ENOENT') {
            throw err;
          }
        }
      }
    }

    return {
      success: true,
      freedBytes,
      removedCount,
    };
  }

  function checkDestinationFreeSpace(targetPath, requiredBytes) {
    if (typeof fs.statfsSync !== 'function') {
      return { ok: true };
    }
    try {
      const dir = path.dirname(targetPath);
      const stats = fs.statfsSync(dir);
      const availableBytes = Number(stats.bavail) * Number(stats.bsize);
      if (Number.isFinite(availableBytes) && availableBytes < requiredBytes) {
        const shortfallBytes = requiredBytes - availableBytes;
        const shortfallGb = (shortfallBytes / (1024 ** 3)).toFixed(2);
        return {
          ok: false,
          code: 'INSUFFICIENT_DISK_SPACE',
          requiredBytes,
          availableBytes,
          error: `Not enough free disk space on the destination drive. Free at least ${shortfallGb} GB more space and try again.`,
        };
      }
    } catch (_) {
      // If statfsSync fails on an unusual mount, let the write surface any real I/O error.
    }
    return { ok: true };
  }

  async function readRegularUtf8File(filePath, jailDir) {
    if (!isPathInsideDirectory(filePath, jailDir, fs)) {
      return null;
    }
    let stats;
    try {
      stats = await fs.promises.lstat(filePath);
    } catch (err) {
      if (err && err.code === 'ENOENT') return null;
      throw err;
    }
    if (stats.isSymbolicLink() || !stats.isFile()) {
      return null;
    }
    return fs.promises.readFile(filePath, 'utf8');
  }

  function isSameOrInsidePath(candidatePath, basePath) {
    const resolvedCandidate = path.resolve(candidatePath);
    const resolvedBase = path.resolve(basePath);
    const normCandidate = platform === 'win32' ? resolvedCandidate.toLowerCase() : resolvedCandidate;
    const normBase = platform === 'win32' ? resolvedBase.toLowerCase() : resolvedBase;
    if (normCandidate === normBase) {
      return true;
    }
    const prefix = normBase.endsWith(path.sep) ? normBase : `${normBase}${path.sep}`;
    return normCandidate.startsWith(prefix);
  }

  function isDestinationInsideUserData(targetPath, userDataDir) {
    if (!targetPath || !userDataDir) {
      return false;
    }
    if (isPathInsideDirectory(targetPath, userDataDir, fs)) {
      return true;
    }

    const baseCandidates = [path.resolve(userDataDir)];
    try {
      const realUserData = resolveExistingRealPath(userDataDir, fs);
      if (realUserData && !baseCandidates.includes(realUserData)) {
        baseCandidates.push(realUserData);
      }
    } catch (_) {
      // Ignore realpath errors if userDataDir does not exist yet.
    }

    const resolvedTarget = path.resolve(targetPath);
    if (baseCandidates.some((base) => isSameOrInsidePath(resolvedTarget, base))) {
      return true;
    }

    const trailingSegments = [];
    let current = resolvedTarget;
    while (true) {
      let realCurrent = null;
      try {
        realCurrent = resolveExistingRealPath(current, fs);
      } catch (_) {
        realCurrent = null;
      }
      if (realCurrent) {
        const reconstructed = trailingSegments.length > 0
          ? path.join(realCurrent, ...trailingSegments.reverse())
          : realCurrent;
        return baseCandidates.some((base) => isSameOrInsidePath(reconstructed, base));
      }
      const parent = path.dirname(current);
      if (parent === current) {
        break;
      }
      trailingSegments.push(path.basename(current));
      current = parent;
    }

    return false;
  }

  async function buildExportPlan(settingsSnapshot) {
    const userDataDir = getUserDataDir();
    const recordingsDir = path.join(userDataDir, 'recordings');
    const chatDir = path.join(userDataDir, 'chat');

    /** @type {Array<{ kind: 'file', entryName: string, filePath: string, sizeBytes: number, category: string } | { kind: 'buffer', entryName: string, buffer: Buffer, sizeBytes: number, category: string }>} */
    const items = [];
    const existingEntryNames = new Set();
    const existingEntryNamesLower = new Set();
    const trackEntryName = (name) => {
      existingEntryNames.add(name);
      existingEntryNamesLower.add(name.toLowerCase());
    };

    // 1. Collect safe regular files from userData/recordings/
    await walkDirectory(recordingsDir, ({ fullPath, name, stats, isDirectory }) => {
      if (isDirectory) {
        return !isExcludedRecordingDirName(name);
      }
      if (isExcludedRecordingFileName(name)) {
        return true;
      }
      if (!isPathInsideDirectory(fullPath, recordingsDir, fs)) {
        return true;
      }
      const rel = path.relative(recordingsDir, fullPath).split(path.sep).join('/');
      if (!rel || rel.split('/').some((seg) => !seg || seg === '.' || seg === '..')) {
        return true;
      }
      const entryName = `recordings/${rel}`;
      trackEntryName(entryName);
      items.push({
        kind: 'file',
        entryName,
        filePath: fullPath,
        sizeBytes: stats.size,
        category: 'recordings',
      });
      return true;
    });

    // 2. Read & normalize recordings/meetings.json + generate readable .txt transcripts
    const meetingsJsonPath = path.join(recordingsDir, 'meetings.json');
    const rawMeetingsJson = await readRegularUtf8File(meetingsJsonPath, recordingsDir);
    if (rawMeetingsJson !== null) {
      let parsedMeetings = null;
      try {
        parsedMeetings = JSON.parse(rawMeetingsJson);
      } catch (_) {
        parsedMeetings = null;
      }

      if (parsedMeetings && typeof parsedMeetings === 'object') {
        let normalizedPayload;
        let meetingsList = [];
        if (Array.isArray(parsedMeetings)) {
          normalizedPayload = parsedMeetings.map((rec) =>
            normalizePortableMeetingRecord(rec, recordingsDir, { path, fs }));
          meetingsList = normalizedPayload;
        } else {
          normalizedPayload = normalizePortableMeetingRecord(parsedMeetings, recordingsDir, { path, fs });
          meetingsList = Array.isArray(normalizedPayload.meetings) ? normalizedPayload.meetings : [];
        }

        const meetingsBuf = Buffer.from(`${JSON.stringify(normalizedPayload, null, 2)}\n`, 'utf8');
        trackEntryName('recordings/meetings.json');
        items.push({
          kind: 'buffer',
          entryName: 'recordings/meetings.json',
          buffer: meetingsBuf,
          sizeBytes: meetingsBuf.length,
          category: 'recordings',
        });

        // Generate human-readable plain-text <stem>.txt alongside each meeting's .md transcript
        for (const meeting of meetingsList) {
          if (!meeting || typeof meeting !== 'object' || typeof meeting.transcriptPath !== 'string') {
            continue;
          }
          const portableTranscript = tryRelativizeRecordingPath(
            meeting.transcriptPath,
            recordingsDir,
            { path, fs },
          );
          if (!portableTranscript || !portableTranscript.toLowerCase().endsWith('.md')) {
            continue;
          }
          const relFromRecordings = portableTranscript.slice('recordings/'.length);
          const absTranscriptPath = path.join(recordingsDir, ...relFromRecordings.split('/'));
          const txtEntryName = `${portableTranscript.slice(0, -3)}.txt`;
          if (existingEntryNames.has(txtEntryName) || existingEntryNamesLower.has(txtEntryName.toLowerCase())) {
            continue;
          }
          const mdText = await readRegularUtf8File(absTranscriptPath, recordingsDir);
          if (mdText === null) {
            continue;
          }
          const speakerNames = meeting.ai?.diarization?.speakerNames || {};
          const resolvedMd = applySpeakerNamesToMarkdown(mdText, speakerNames);
          const plainText = convertTranscriptMarkdownToPlainText(resolvedMd);
          const txtBuf = Buffer.from(plainText, 'utf8');
          trackEntryName(txtEntryName);
          items.push({
            kind: 'buffer',
            entryName: txtEntryName,
            buffer: txtBuf,
            sizeBytes: txtBuf.length,
            category: 'recordings',
          });
        }
      }
    }

    // 3. Read chat/threads.json and generate readable Markdown chat exports
    const threadsJsonPath = path.join(chatDir, 'threads.json');
    const rawThreadsJson = await readRegularUtf8File(threadsJsonPath, chatDir);
    if (rawThreadsJson !== null) {
      let parsedThreads = null;
      try {
        parsedThreads = JSON.parse(rawThreadsJson);
      } catch (_) {
        parsedThreads = null;
      }

      if (parsedThreads && typeof parsedThreads === 'object') {
        const sanitizedThreads = Array.isArray(parsedThreads)
          ? parsedThreads.map((entry) => sanitizePortableSettings(entry))
          : sanitizePortableSettings(parsedThreads);
        const threadsBuf = Buffer.from(`${JSON.stringify(sanitizedThreads, null, 2)}\n`, 'utf8');
        trackEntryName('chat/threads.json');
        items.push({
          kind: 'buffer',
          entryName: 'chat/threads.json',
          buffer: threadsBuf,
          sizeBytes: threadsBuf.length,
          category: 'chat',
        });

        const threadArray = Array.isArray(sanitizedThreads)
          ? sanitizedThreads
          : (Array.isArray(sanitizedThreads.threads) ? sanitizedThreads.threads : []);
        const usedChatNames = new Set();
        for (let i = 0; i < threadArray.length; i += 1) {
          const thread = threadArray[i];
          if (!thread || typeof thread !== 'object') continue;
          const slug = sanitizeExportSlug(thread.title, `chat-${i + 1}`);
          const rawId = String(thread.id || i + 1).replace(/[^a-zA-Z0-9]/g, '');
          const shortId = (rawId.slice(-8) || String(i + 1)).toLowerCase();
          let candidate = `chat/readable/${slug}-${shortId}.md`;
          let suffix = 2;
          while (
            usedChatNames.has(candidate)
            || existingEntryNames.has(candidate)
            || existingEntryNamesLower.has(candidate.toLowerCase())
          ) {
            candidate = `chat/readable/${slug}-${shortId}-${suffix}.md`;
            suffix += 1;
          }
          usedChatNames.add(candidate);
          trackEntryName(candidate);
          const mdBuf = Buffer.from(renderChatThreadMarkdown(thread), 'utf8');
          items.push({
            kind: 'buffer',
            entryName: candidate,
            buffer: mdBuf,
            sizeBytes: mdBuf.length,
            category: 'chat',
          });
        }
      }
    }

    // 4. Sanitized portable settings.json
    const cleanSettings = sanitizePortableSettings(settingsSnapshot);
    const settingsBuf = Buffer.from(`${JSON.stringify(cleanSettings, null, 2)}\n`, 'utf8');
    trackEntryName('settings.json');
    items.push({
      kind: 'buffer',
      entryName: 'settings.json',
      buffer: settingsBuf,
      sizeBytes: settingsBuf.length,
      category: 'settings',
    });

    items.sort((a, b) => (a.entryName < b.entryName ? -1 : (a.entryName > b.entryName ? 1 : 0)));
    const estimatedBytes = items.reduce((sum, item) => sum + item.sizeBytes, 0);
    return { items, estimatedBytes };
  }

  async function exportUserDataZip(event, options = {}) {
    if (activeExport) {
      return {
        success: false,
        code: 'EXPORT_ALREADY_IN_PROGRESS',
        error: 'A data export is already in progress.',
      };
    }

    const controller = new AbortController();
    activeExport = { controller, tempPath: null };

    const emitProgress = (payload) => {
      try {
        sendToRenderer('data-export-progress', payload);
      } catch (_) {
        // Renderer notification errors must not break export.
      }
    };

    try {
      const win = BrowserWindow && event && event.sender && typeof BrowserWindow.fromWebContents === 'function'
        ? BrowserWindow.fromWebContents(event.sender)
        : null;
      const defaultFileName = `avanevis-export-${formatDateStamp(nowFn())}.zip`;
      const dialogResult = await dialog.showSaveDialog(win, {
        title: 'Export AvaNevis Data',
        defaultPath: defaultFileName,
        filters: [
          { name: 'ZIP Archive', extensions: ['zip'] },
          { name: 'All Files', extensions: ['*'] },
        ],
      });

      if (!dialogResult || dialogResult.canceled || !dialogResult.filePath) {
        return { success: false, cancelled: true };
      }

      const targetPath = dialogResult.filePath;
      const userDataDir = getUserDataDir();
      if (isDestinationInsideUserData(targetPath, userDataDir)) {
        return {
          success: false,
          code: 'INVALID_EXPORT_DESTINATION',
          error: 'Choose a destination folder outside AvaNevis data storage.',
        };
      }
      const opts = options && typeof options === 'object' && !Array.isArray(options) ? options : {};

      emitProgress({
        phase: 'scanning',
        completedFiles: 0,
        totalFiles: 0,
        bytesWritten: 0,
        totalBytes: 0,
        percent: 0,
        currentFile: '',
      });

      const { items, estimatedBytes } = await buildExportPlan(opts.settingsSnapshot);

      if (controller.signal.aborted) {
        emitProgress({
          phase: 'cancelled',
          completedFiles: 0,
          totalFiles: items.length,
          bytesWritten: 0,
          totalBytes: estimatedBytes,
          percent: 0,
          currentFile: '',
        });
        return { success: false, cancelled: true };
      }

      const requiredBytes = estimatedBytes + DISK_SPACE_HEADROOM_BYTES;
      const spaceCheck = checkDestinationFreeSpace(targetPath, requiredBytes);
      if (!spaceCheck.ok) {
        return {
          success: false,
          code: spaceCheck.code,
          error: spaceCheck.error,
          requiredBytes: spaceCheck.requiredBytes,
          availableBytes: spaceCheck.availableBytes,
        };
      }

      const tempPath = `${targetPath}.${process.pid}.${Date.now()}.zip.tmp`;
      activeExport.tempPath = tempPath;

      await fs.promises.mkdir(path.dirname(targetPath), { recursive: true });
      const writeStream = fs.createWriteStream(tempPath);
      let writeStreamError = null;
      const onWriteStreamError = (err) => {
        if (!writeStreamError) {
          writeStreamError = err || new Error('Export output stream error.');
        }
      };
      writeStream.on('error', onWriteStreamError);
      writeStream.once('close', () => {
        writeStream.removeListener('error', onWriteStreamError);
      });
      const zip = createZip64Writer(writeStream);

      const totalFiles = items.length;
      const totalBytes = estimatedBytes;
      let completedFiles = 0;
      let bytesWritten = 0;
      let lastProgressAt = 0;
      const manifestFiles = [];

      const reportProgress = (phase, currentFile, force = false) => {
        const now = Date.now();
        if (!force && now - lastProgressAt < PROGRESS_THROTTLE_MS) {
          return;
        }
        lastProgressAt = now;
        const percent = totalBytes > 0
          ? Math.min(99, Math.round((bytesWritten / totalBytes) * 100))
          : (totalFiles > 0 ? Math.min(99, Math.round((completedFiles / totalFiles) * 100)) : 0);
        emitProgress({
          phase,
          completedFiles,
          totalFiles,
          bytesWritten,
          totalBytes,
          percent,
          currentFile,
        });
      };

      try {
        for (const item of items) {
          if (controller.signal.aborted) {
            const abortErr = new Error('Export cancelled');
            abortErr.name = 'AbortError';
            abortErr.code = 'ABORT_ERR';
            throw abortErr;
          }

          reportProgress('archiving', item.entryName, true);
          let entryMeta;
          if (item.kind === 'file') {
            entryMeta = await zip.addFile(item.entryName, item.filePath, {
              signal: controller.signal,
              onBytes: (delta) => {
                bytesWritten += delta;
                reportProgress('archiving', item.entryName, false);
              },
            });
          } else {
            entryMeta = await zip.addBuffer(item.entryName, item.buffer, {
              signal: controller.signal,
            });
            bytesWritten += entryMeta.sizeBytes;
          }

          manifestFiles.push({
            path: entryMeta.entryName,
            sizeBytes: entryMeta.sizeBytes,
            sha256: entryMeta.sha256,
            category: item.category,
          });
          completedFiles += 1;
          reportProgress('archiving', item.entryName, true);
        }

        manifestFiles.sort((a, b) => (a.path < b.path ? -1 : (a.path > b.path ? 1 : 0)));
        const totalUncompressedBytes = manifestFiles.reduce((sum, f) => sum + f.sizeBytes, 0);
        const manifest = {
          schema: EXPORT_SCHEMA_VERSION,
          appVersion: typeof app.getVersion === 'function' ? app.getVersion() : '0.0.0',
          exportedAt: nowFn().toISOString(),
          platform,
          excluded: ['ai-addons', 'whisper-cache', 'search-index', 'tokens'],
          totals: {
            fileCount: manifestFiles.length,
            totalUncompressedBytes,
          },
          files: manifestFiles,
        };

        reportProgress('finalizing', 'manifest.json', true);
        await zip.addBuffer('manifest.json', `${JSON.stringify(manifest, null, 2)}\n`, {
          signal: controller.signal,
        });
        await zip.finalize({ signal: controller.signal });
        if (writeStreamError) {
          throw writeStreamError;
        }

        await fs.promises.rename(tempPath, targetPath);
        activeExport.tempPath = null;

        emitProgress({
          phase: 'completed',
          completedFiles: totalFiles,
          totalFiles,
          bytesWritten: totalUncompressedBytes,
          totalBytes: totalUncompressedBytes,
          percent: 100,
          currentFile: '',
        });

        return {
          success: true,
          filePath: targetPath,
          fileCount: manifestFiles.length,
          totalBytes: totalUncompressedBytes,
        };
      } catch (err) {
        if (!writeStream.closed) {
          await new Promise((resolve) => {
            writeStream.once('close', resolve);
            if (!writeStream.destroyed) {
              writeStream.destroy();
            }
          });
        }
        await fs.promises.unlink(tempPath).catch(() => {});
        activeExport.tempPath = null;

        if (controller.signal.aborted || (err && (err.name === 'AbortError' || err.code === 'ABORT_ERR'))) {
          emitProgress({
            phase: 'cancelled',
            completedFiles,
            totalFiles,
            bytesWritten,
            totalBytes,
            percent: 0,
            currentFile: '',
          });
          return { success: false, cancelled: true };
        }

        emitProgress({
          phase: 'error',
          completedFiles,
          totalFiles,
          bytesWritten,
          totalBytes,
          percent: 0,
          currentFile: '',
        });
        return {
          success: false,
          code: 'EXPORT_FAILED',
          error: err && err.message ? err.message : 'Data export failed.',
        };
      }
    } finally {
      activeExport = null;
    }
  }

  function cancelDataExport() {
    if (activeExport && activeExport.controller && !activeExport.controller.signal.aborted) {
      activeExport.controller.abort();
    }
    return { success: true };
  }

  function registerIpcHandlers(ipcMain) {
    ipcMain.handle('get-storage-usage', async (event) => {
      if (typeof assertTrustedRendererSender === 'function') {
        assertTrustedRendererSender(event);
      }
      return getStorageUsage();
    });

    ipcMain.handle('open-data-folder', async (event) => {
      if (typeof assertTrustedRendererSender === 'function') {
        assertTrustedRendererSender(event);
      }
      return openDataFolder();
    });

    ipcMain.handle('clear-transient-caches', async (event) => {
      if (typeof assertTrustedRendererSender === 'function') {
        assertTrustedRendererSender(event);
      }
      return clearTransientCaches();
    });

    ipcMain.handle('export-user-data-zip', async (event, options = {}) => {
      if (typeof assertTrustedRendererSender === 'function') {
        assertTrustedRendererSender(event);
      }
      return exportUserDataZip(event, options);
    });

    ipcMain.handle('cancel-data-export', async (event) => {
      if (typeof assertTrustedRendererSender === 'function') {
        assertTrustedRendererSender(event);
      }
      return cancelDataExport();
    });
  }

  return {
    getStorageUsage,
    openDataFolder,
    clearTransientCaches,
    exportUserDataZip,
    cancelDataExport,
    registerIpcHandlers,
  };
}

module.exports = {
  createStorageExportService,
  sanitizePortableSettings,
  normalizePortableMeetingRecord,
  renderChatThreadMarkdown,
  looksLikeAbsoluteHostPath,
  isSafeTransientCacheFile,
  EXPORT_SCHEMA_VERSION,
  EXPORT_PROGRESS_CHANNEL,
  DISK_SPACE_HEADROOM_BYTES,
};
