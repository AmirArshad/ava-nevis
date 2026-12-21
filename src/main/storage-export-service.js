'use strict';

/**
 * Local storage telemetry, safe transient-cache cleanup, and streaming ZIP64
 * user-data export service for the AvaNevis main process.
 *
 * Owns 6 IPC channels:
 * - `get-storage-usage`
 * - `open-data-folder`
 * - `clear-transient-caches`
 * - `remove-retired-whisper-cache`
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
  listRetiredWhisperHubCaches,
  removeRetiredWhisperHubCache,
} = require('../main-process/retired-whisper-cleanup');
const { checkFreeDiskSpace } = require('../ai-addon/download-helpers');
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

// Resumable downloads keep a `<partial>.meta.json` validator sidecar next to
// the partial file (src/ai-addon/download-helpers.js getDownloadMetaPath).
const DOWNLOAD_META_SUFFIX = '.meta.json';

const TRANSIENT_FILE_SUFFIXES = [
  '.download',
  '.incomplete',
  '.part',
  '.partial', // Parakeet model/VAD downloads (src/main/parakeet-setup.js)
  '.zip.tmp',
  '.tmp',
];

// App-written partials whose suffix carries a per-attempt token:
// Speakrs `<file>.download-<attemptId>` and atomic `<file>.tmp-<pid>-<ts>`.
const TRANSIENT_FILE_TOKEN_SUFFIX_RE = /\.(?:download-[a-z0-9-]+|tmp-\d+-\d+)$/;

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

const TRANSIENT_DIR_SUFFIXES = [
  '.download.hf-download',
];

function isSafeTransientCacheDir(dirName) {
  const lower = String(dirName || '').toLowerCase();
  if (!lower) {
    return false;
  }
  return TRANSIENT_DIR_SUFFIXES.some((suffix) => lower.endsWith(suffix));
}

function isSafeTransientCacheFile(fileName) {
  let lower = String(fileName || '').toLowerCase();
  if (lower.endsWith(DOWNLOAD_META_SUFFIX)) {
    // A resume sidecar is transient only together with its partial download.
    lower = lower.slice(0, -DOWNLOAD_META_SUFFIX.length);
  }
  if (!lower) {
    return false;
  }
  return TRANSIENT_FILE_SUFFIXES.some((suffix) => lower.endsWith(suffix))
    || TRANSIENT_FILE_TOKEN_SUFFIX_RE.test(lower);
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

// App-written diagnostic text in meeting records. These may quote absolute host
// paths (and so the OS user name) from failing subprocesses. User content
// fields (titles, tags, speaker names, transcripts, summaries) are never here.
const TOP_LEVEL_DIAGNOSTIC_KEYS = new Set(['transcriptionError']);
const AI_FEATURE_DIAGNOSTIC_KEYS = new Set(['error']); // ai.summary.error, ai.diarization.error

const DIAGNOSTIC_PATH_PATTERNS = [
  /file:\/\/[^\s"'<>]+/gi,
  /\\\\[^\s"'<>|]+/g, // UNC
  /(?<![A-Za-z0-9])[A-Za-z]:[\\/][^\s"'<>|]*/g, // drive-letter
  /(?<=^|[\s"'(=,:[])\/[^\s"'<>)\]]+\/[^\s"'<>)\]]+/g, // POSIX, 2+ segments
];

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Redact absolute host paths inside app-written diagnostic text, keeping the
 * rest of the message. Known private roots (home, userData) are replaced
 * exactly first so user names containing spaces never survive.
 */
function redactHostPathsInDiagnosticText(text, { privateRoots = [], caseInsensitive = false } = {}) {
  let out = String(text);
  const roots = privateRoots
    .filter((root) => typeof root === 'string' && root.length > 1)
    .sort((a, b) => b.length - a.length);
  for (const root of roots) {
    out = out.replace(new RegExp(escapeRegExp(root), caseInsensitive ? 'gi' : 'g'), '[path]');
  }
  for (const pattern of DIAGNOSTIC_PATH_PATTERNS) {
    out = out.replace(pattern, '[path]');
  }
  return out;
}

/**
 * Normalize a meeting record from `meetings.json` for portable export.
 *
 * Only path-typed fields (`path` or keys ending in `Path`) are rewritten:
 * values inside `recordingsDir` become portable `recordings/<relPath>` strings
 * and absolute host paths outside it are dropped. Every other key and value,
 * including free text that merely looks like a path, is preserved unchanged.
 * `meetings.json` never stores credentials (tokens live in safeStorage), so no
 * secret-pattern filtering is applied here.
 *
 * `opts.entryNameMap` optionally maps a portable path to the archive entry name
 * it was renamed to (case-collision disambiguation).
 *
 * App-written diagnostic text (`transcriptionError`, `ai.<feature>.error`) has
 * absolute host paths redacted; `opts.privateRoots` lists exact roots (home,
 * userData) to redact first.
 */
function normalizePortableMeetingRecord(record, recordingsDir, opts = {}) {
  if (!record || typeof record !== 'object') {
    return record;
  }
  const entryNameMap = opts.entryNameMap instanceof Map ? opts.entryNameMap : null;

  const normalizePathValue = (value) => {
    if (!value.trim()) {
      return value;
    }
    const portable = tryRelativizeRecordingPath(value, recordingsDir, opts);
    if (!portable) {
      return undefined;
    }
    return entryNameMap && entryNameMap.has(portable) ? entryNameMap.get(portable) : portable;
  };

  const redactOpts = {
    privateRoots: Array.isArray(opts.privateRoots) ? opts.privateRoots : [],
    caseInsensitive: opts.caseInsensitivePaths === true,
  };
  // A meeting record sits at depth 0 (single record), or inside the
  // `meetings` array / a top-level array of the payload.
  const isDiagnosticField = (key, parentKeys) => {
    const parent = parentKeys[parentKeys.length - 1];
    const grandparent = parentKeys[parentKeys.length - 2];
    if (TOP_LEVEL_DIAGNOSTIC_KEYS.has(key)) {
      return parent === undefined || parent === '[]';
    }
    return AI_FEATURE_DIAGNOSTIC_KEYS.has(key) && grandparent === 'ai' && parent !== '[]';
  };

  const visit = (node, seen, parentKeys) => {
    if (node === null || typeof node !== 'object') {
      return node;
    }
    if (seen.has(node)) {
      return null;
    }
    seen.add(node);

    if (Array.isArray(node)) {
      return node.map((item) => visit(item, seen, [...parentKeys, '[]']));
    }

    const out = {};
    for (const [key, value] of Object.entries(node)) {
      if (typeof value === 'string' && PATH_FIELD_KEY_RE.test(key)) {
        const portable = normalizePathValue(value);
        if (portable !== undefined) {
          out[key] = portable;
        }
        continue;
      }
      if (typeof value === 'string' && isDiagnosticField(key, parentKeys)) {
        out[key] = redactHostPathsInDiagnosticText(value, redactOpts);
        continue;
      }
      out[key] = visit(value, seen, [...parentKeys, key]);
    }
    return out;
  };

  return visit(record, new WeakSet(), []);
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
    isQuitCommitted = () => false,
    platform = process.platform,
    arch = process.arch,
    homeDir = null,
    nowFn = () => new Date(),
  } = deps;

  const storageState = { activeExport: null,
    activeCacheMutation: null };

  async function isCacheMutationBusy() {
    if (storageState.activeExport || storageState.activeCacheMutation || isQuitCommitted()) {
      return true;
    }
    return Boolean(await Promise.resolve(hasActiveDownloadsOrCompute()));
  }

  function hasActiveCacheMutation() {
    return Boolean(storageState.activeCacheMutation);
  }

  async function waitForCacheMutationIdle() {
    if (storageState.activeCacheMutation) {
      await storageState.activeCacheMutation.catch(() => {});
    }
  }

  function getUserDataDir() {
    return app.getPath('userData');
  }

  function getHomeDir() {
    return homeDir || os.homedir();
  }

  /**
   * App-owned AI storage roots. Retired Whisper model folders in the shared
   * Hugging Face hub cache are not app-owned: they are listed separately
   * (`retiredWhisperCaches`) and only removed on an explicit user request.
   */
  function getAiCacheRoots() {
    return [path.resolve(path.join(getUserDataDir(), 'ai-addons'))];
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
      await walkDirectory(rootDir, async ({ fullPath, name, stats, isDirectory }) => {
        if (isDirectory) {
          if (isSafeTransientCacheDir(name)) {
            const measured = await measureDirectory(fullPath);
            transientCaches.bytes += measured.bytes;
            transientCaches.fileCount += measured.fileCount;
            return false;
          }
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
      retiredWhisperCaches: await getRetiredWhisperCaches(),
    };
  }

  /**
   * faster-whisper model folders an earlier AvaNevis may have downloaded into
   * the shared Hugging Face hub cache (outside userData). Not counted in
   * `totalBytes`: other tools can own the same folders.
   */
  async function getRetiredWhisperCaches() {
    try {
      const listed = await listRetiredWhisperHubCaches({ homeDir: getHomeDir(), platform, fsModule: fs, pathModule: path });
      return listed.items.map((item) => ({ id: item.id, path: item.path, bytes: item.bytes }));
    } catch (error) {
      console.warn('Could not list retired Whisper model folders:', error.message);
      return [];
    }
  }

  async function removeRetiredWhisperCache(options = {}) {
    const id = options && typeof options.id === 'string' ? options.id : '';
    const busy = await isCacheMutationBusy();
    if (busy) {
      return {
        success: false,
        code: 'CACHE_CLEAR_BUSY',
        error: 'Cannot remove model files while downloads, recordings, export, cache cleanup, or local AI jobs are active.',
      };
    }
    // Re-check synchronously after the async busy check to prevent concurrent
    // callers from entering deletion together.
    if (storageState.activeExport || storageState.activeCacheMutation || isQuitCommitted()) {
      return {
        success: false,
        code: 'CACHE_CLEAR_BUSY',
        error: 'Cannot remove model files while downloads, recordings, export, cache cleanup, or local AI jobs are active.',
      };
    }
    const work = (async () => {
      try {
        const result = await removeRetiredWhisperHubCache({ homeDir: getHomeDir(), id, platform, fsModule: fs, pathModule: path });
        if (result.success && result.removed) {
          console.log('Removed retired Whisper model folder on request:', JSON.stringify({ path: result.path, freedBytes: result.freedBytes }));
        } else if (!result.success) {
          console.warn('Retired Whisper model folder left in place:', JSON.stringify({ id, code: result.code, error: result.error }));
        }
        return result;
      } catch (error) {
        console.warn('Could not remove retired Whisper model folder:', error.message);
        return { success: false, code: 'RETIRED_WHISPER_CACHE_FAILED', error: error.message };
      }
    })();
    storageState.activeCacheMutation = work;
    try {
      return await work;
    } finally {
      if (storageState.activeCacheMutation === work) {
        storageState.activeCacheMutation = null;
      }
    }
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
    const busy = await isCacheMutationBusy();
    if (busy || storageState.activeExport || storageState.activeCacheMutation || isQuitCommitted()) {
      return {
        success: false,
        code: 'CACHE_CLEAR_BUSY',
        error: 'Cannot clear temporary caches while downloads, recordings, export, cache cleanup, or local AI jobs are active.',
      };
    }

    const work = (async () => {
      let freedBytes = 0;
      let removedCount = 0;

      for (const rootDir of getAiCacheRoots()) {
        const candidates = [];
        const dirCandidates = [];
        await walkDirectory(rootDir, ({ fullPath, name, stats, isDirectory }) => {
          if (isDirectory) {
            if (isSafeTransientCacheDir(name)) {
              dirCandidates.push({ fullPath });
              return false;
            }
            return true;
          }
          if (isSafeTransientCacheFile(name)) {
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

        for (const dirCandidate of dirCandidates) {
          if (!isPathInsideDirectory(dirCandidate.fullPath, rootDir, fs)) {
            continue;
          }
          let stats;
          try {
            stats = await fs.promises.lstat(dirCandidate.fullPath);
          } catch (err) {
            if (err && err.code === 'ENOENT') continue;
            throw err;
          }
          if (stats.isSymbolicLink() || !stats.isDirectory()) {
            continue;
          }
          const measured = await measureDirectory(dirCandidate.fullPath);
          try {
            await fs.promises.rm(dirCandidate.fullPath, { recursive: true, force: true });
            freedBytes += measured.bytes;
            removedCount += Math.max(1, measured.fileCount);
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
    })();
    storageState.activeCacheMutation = work;
    try {
      return await work;
    } finally {
      if (storageState.activeCacheMutation === work) {
        storageState.activeCacheMutation = null;
      }
    }
  }

  function checkDestinationFreeSpace(targetPath, requiredBytes) {
    // Walks up to the nearest existing ancestor, so a destination folder that
    // does not exist yet is still checked on the right volume.
    const check = checkFreeDiskSpace({ targetPath, requiredBytes, fsModule: fs });
    if (check.ok) {
      return { ok: true };
    }
    return {
      ok: false,
      code: 'INSUFFICIENT_DISK_SPACE',
      requiredBytes: check.requiredBytes,
      availableBytes: check.availableBytes,
      error: `Not enough free disk space on the destination drive. Free at least ${check.shortfallGb} GB more space and try again.`,
    };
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

  function throwIfExportAborted(signal) {
    if (signal && signal.aborted) {
      const abortErr = new Error('Export cancelled');
      abortErr.name = 'AbortError';
      abortErr.code = 'ABORT_ERR';
      throw abortErr;
    }
  }

  function isExportAbortError(err) {
    return Boolean(err && (err.name === 'AbortError' || err.code === 'ABORT_ERR'));
  }

  /**
   * Give each archive entry a name that stays unique when extracted on a
   * case-insensitive filesystem (Windows/macOS). The first name in sorted
   * order keeps its path; later case-variants get a deterministic `~N` suffix.
   */
  function allocateCaseSafeEntryName(entryName, usedLower) {
    if (!usedLower.has(entryName.toLowerCase())) {
      return entryName;
    }
    const slash = entryName.lastIndexOf('/');
    const dir = entryName.slice(0, slash + 1);
    const base = entryName.slice(slash + 1);
    const dot = base.lastIndexOf('.');
    const stem = dot > 0 ? base.slice(0, dot) : base;
    const ext = dot > 0 ? base.slice(dot) : '';
    for (let n = 2; ; n += 1) {
      const candidate = `${dir}${stem}~${n}${ext}`;
      if (!usedLower.has(candidate.toLowerCase())) {
        return candidate;
      }
    }
  }

  async function buildExportPlan(settingsSnapshot, { signal = null } = {}) {
    const userDataDir = getUserDataDir();
    const recordingsDir = path.join(userDataDir, 'recordings');
    const chatDir = path.join(userDataDir, 'chat');

    /**
     * kind 'file': streamed from disk; kind 'buffer': already in memory;
     * kind 'lazy': generated at archive time by `produce()` (returns a Buffer or
     * null to skip), with `sizeBytes` as an estimate for progress/disk checks.
     */
    const items = [];
    const existingEntryNames = new Set();
    const existingEntryNamesLower = new Set();
    const trackEntryName = (name) => {
      existingEntryNames.add(name);
      existingEntryNamesLower.add(name.toLowerCase());
    };

    // 1. Collect safe regular files from userData/recordings/
    const recordingFiles = [];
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
      recordingFiles.push({ portablePath: `recordings/${rel}`, filePath: fullPath, sizeBytes: stats.size });
      return true;
    });
    throwIfExportAborted(signal);

    // Reserve generated entry names first so recordings never take them.
    trackEntryName('recordings/meetings.json');
    trackEntryName('settings.json');
    trackEntryName('manifest.json');
    trackEntryName('chat/threads.json');

    recordingFiles.sort((a, b) => (a.portablePath < b.portablePath ? -1 : (a.portablePath > b.portablePath ? 1 : 0)));
    const entryNameMap = new Map();
    for (const file of recordingFiles) {
      const entryName = allocateCaseSafeEntryName(file.portablePath, existingEntryNamesLower);
      if (entryName !== file.portablePath) {
        entryNameMap.set(file.portablePath, entryName);
      }
      trackEntryName(entryName);
      items.push({
        kind: 'file',
        entryName,
        sourcePath: entryName !== file.portablePath ? file.portablePath : null,
        filePath: file.filePath,
        sizeBytes: file.sizeBytes,
        category: 'recordings',
      });
    }

    const fileItemsByEntryName = new Map(items.map((item) => [item.entryName, item]));

    // 2. Read & normalize recordings/meetings.json + plan readable .txt transcripts
    const meetingsJsonPath = path.join(recordingsDir, 'meetings.json');
    const rawMeetingsJson = await readRegularUtf8File(meetingsJsonPath, recordingsDir);
    throwIfExportAborted(signal);
    if (rawMeetingsJson !== null) {
      let parsedMeetings = null;
      try {
        parsedMeetings = JSON.parse(rawMeetingsJson);
      } catch (_) {
        parsedMeetings = null;
      }

      if (parsedMeetings && typeof parsedMeetings === 'object') {
        const normalizeOpts = {
          path,
          fs,
          entryNameMap,
          privateRoots: [userDataDir, getHomeDir()].filter(Boolean),
          caseInsensitivePaths: platform === 'win32',
        };
        let normalizedPayload;
        let meetingsList = [];
        if (Array.isArray(parsedMeetings)) {
          normalizedPayload = parsedMeetings.map((rec) =>
            normalizePortableMeetingRecord(rec, recordingsDir, normalizeOpts));
          meetingsList = normalizedPayload;
        } else {
          normalizedPayload = normalizePortableMeetingRecord(parsedMeetings, recordingsDir, normalizeOpts);
          meetingsList = Array.isArray(normalizedPayload.meetings) ? normalizedPayload.meetings : [];
        }

        const meetingsBuf = Buffer.from(`${JSON.stringify(normalizedPayload, null, 2)}\n`, 'utf8');
        items.push({
          kind: 'buffer',
          entryName: 'recordings/meetings.json',
          buffer: meetingsBuf,
          sizeBytes: meetingsBuf.length,
          category: 'recordings',
        });

        // Plan a human-readable plain-text <stem>.txt alongside each meeting's
        // .md transcript. The text is generated lazily while archiving so large
        // libraries are never held in memory all at once.
        for (const meeting of meetingsList) {
          if (!meeting || typeof meeting !== 'object' || typeof meeting.transcriptPath !== 'string') {
            continue;
          }
          const portableTranscript = meeting.transcriptPath;
          if (!portableTranscript.startsWith('recordings/') || !portableTranscript.toLowerCase().endsWith('.md')) {
            continue;
          }
          const mdItem = fileItemsByEntryName.get(portableTranscript);
          if (!mdItem) {
            continue;
          }
          const txtEntryName = `${portableTranscript.slice(0, -3)}.txt`;
          if (existingEntryNames.has(txtEntryName) || existingEntryNamesLower.has(txtEntryName.toLowerCase())) {
            continue;
          }
          const absTranscriptPath = mdItem.filePath;
          const speakerNames = meeting.ai?.diarization?.speakerNames || {};
          trackEntryName(txtEntryName);
          items.push({
            kind: 'lazy',
            entryName: txtEntryName,
            produce: async () => {
              const mdText = await readRegularUtf8File(absTranscriptPath, recordingsDir);
              if (mdText === null) {
                return null;
              }
              const resolvedMd = applySpeakerNamesToMarkdown(mdText, speakerNames);
              return Buffer.from(convertTranscriptMarkdownToPlainText(resolvedMd), 'utf8');
            },
            // Plain text is never larger than the Markdown it is derived from
            // by more than a few speaker-name substitutions.
            sizeBytes: mdItem.sizeBytes,
            category: 'recordings',
          });
        }
      }
    }
    throwIfExportAborted(signal);

    // 3. Read chat/threads.json and generate readable Markdown chat exports.
    // Thread content is user data and is exported verbatim: the chat store
    // holds no host paths or credentials (src/main/chat-thread-store.js).
    const threadsJsonPath = path.join(chatDir, 'threads.json');
    const rawThreadsJson = await readRegularUtf8File(threadsJsonPath, chatDir);
    throwIfExportAborted(signal);
    if (rawThreadsJson !== null) {
      let parsedThreads = null;
      try {
        parsedThreads = JSON.parse(rawThreadsJson);
      } catch (_) {
        parsedThreads = null;
      }

      if (parsedThreads && typeof parsedThreads === 'object') {
        const threadsBuf = Buffer.from(`${JSON.stringify(parsedThreads, null, 2)}\n`, 'utf8');
        items.push({
          kind: 'buffer',
          entryName: 'chat/threads.json',
          buffer: threadsBuf,
          sizeBytes: threadsBuf.length,
          category: 'chat',
        });

        const threadArray = Array.isArray(parsedThreads)
          ? parsedThreads
          : (Array.isArray(parsedThreads.threads) ? parsedThreads.threads : []);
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
    if (storageState.activeExport) {
      return {
        success: false,
        code: 'EXPORT_ALREADY_IN_PROGRESS',
        error: 'A data export is already in progress.',
      };
    }

    const controller = new AbortController();
    storageState.activeExport = { controller, tempPath: null, writeStream: null };
    const exportState = storageState.activeExport;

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

      if (!dialogResult || dialogResult.canceled || !dialogResult.filePath || controller.signal.aborted) {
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

      let plan;
      try {
        plan = await buildExportPlan(opts.settingsSnapshot, { signal: controller.signal });
        throwIfExportAborted(controller.signal);
      } catch (planErr) {
        if (!controller.signal.aborted && !isExportAbortError(planErr)) {
          throw planErr;
        }
        emitProgress({
          phase: 'cancelled',
          completedFiles: 0,
          totalFiles: plan ? plan.items.length : 0,
          bytesWritten: 0,
          totalBytes: plan ? plan.estimatedBytes : 0,
          percent: 0,
          currentFile: '',
        });
        return { success: false, cancelled: true };
      }
      const { items, estimatedBytes } = plan;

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

      await fs.promises.mkdir(path.dirname(targetPath), { recursive: true });
      if (controller.signal.aborted) {
        // Cancelled (or app quitting) before the temp archive exists: never
        // create a file that only asynchronous cleanup could remove.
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
      const writeStream = fs.createWriteStream(tempPath);
      exportState.tempPath = tempPath;
      exportState.writeStream = writeStream;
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
          throwIfExportAborted(controller.signal);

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
            const buffer = item.kind === 'lazy' ? await item.produce() : item.buffer;
            throwIfExportAborted(controller.signal);
            if (!buffer) {
              // Source vanished since planning; skip the derived entry.
              bytesWritten += item.sizeBytes;
              continue;
            }
            entryMeta = await zip.addBuffer(item.entryName, buffer, {
              signal: controller.signal,
            });
            bytesWritten += entryMeta.sizeBytes;
          }

          manifestFiles.push({
            path: entryMeta.entryName,
            sizeBytes: entryMeta.sizeBytes,
            sha256: entryMeta.sha256,
            category: item.category,
            ...(item.sourcePath ? { sourcePath: item.sourcePath } : {}),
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
        // 'finish' only means data was flushed; rename after the descriptor is
        // closed so Windows AV/indexers and the OS never see an open file.
        if (!writeStream.closed) {
          await new Promise((resolve) => writeStream.once('close', resolve));
        }
        if (writeStreamError) {
          throw writeStreamError;
        }
        throwIfExportAborted(controller.signal);

        await fs.promises.rename(tempPath, targetPath);
        exportState.tempPath = null;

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
        exportState.tempPath = null;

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
      if (storageState.activeExport === exportState) {
        storageState.activeExport = null;
      }
    }
  }

  /**
   * Quit hook: abort an in-flight export and remove its partial temp archive
   * synchronously (best effort, never waits), so quitting never leaves a
   * `<dest>.*.zip.tmp` file in the folder the user chose.
   */
  function abortActiveExportForQuit() {
    const state = storageState.activeExport;
    if (!state) {
      return false;
    }
    if (state.controller && !state.controller.signal.aborted) {
      state.controller.abort();
    }
    const { writeStream, tempPath } = state;
    if (writeStream && tempPath && !writeStream.closed) {
      // The descriptor may open (or close) after this synchronous pass; remove
      // the file again once the stream has fully closed.
      writeStream.once('close', () => {
        fs.promises.rm(tempPath, { force: true }).catch(() => {});
      });
    }
    if (writeStream && !writeStream.destroyed) {
      try {
        writeStream.destroy();
      } catch (_) {
        // Best effort.
      }
    }
    if (tempPath) {
      try {
        fs.rmSync(tempPath, { force: true });
        state.tempPath = null;
      } catch (_) {
        // A still-open handle on Windows can refuse the unlink; the export's own
        // abort path retries asynchronously if the process lives long enough.
      }
    }
    return true;
  }

  function cancelDataExport() {
    if (storageState.activeExport && storageState.activeExport.controller && !storageState.activeExport.controller.signal.aborted) {
      storageState.activeExport.controller.abort();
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

    ipcMain.handle('remove-retired-whisper-cache', async (event, options = {}) => {
      if (typeof assertTrustedRendererSender === 'function') {
        assertTrustedRendererSender(event);
      }
      return removeRetiredWhisperCache(options);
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
    removeRetiredWhisperCache,
    exportUserDataZip,
    cancelDataExport,
    abortActiveExportForQuit,
    hasActiveCacheMutation,
    waitForCacheMutationIdle,
    registerIpcHandlers,
  };
}

module.exports = {
  createStorageExportService,
  sanitizePortableSettings,
  normalizePortableMeetingRecord,
  redactHostPathsInDiagnosticText,
  renderChatThreadMarkdown,
  looksLikeAbsoluteHostPath,
  isSafeTransientCacheFile,
  EXPORT_SCHEMA_VERSION,
  EXPORT_PROGRESS_CHANNEL,
  DISK_SPACE_HEADROOM_BYTES,
};
