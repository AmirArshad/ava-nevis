'use strict';

// What a user-data export holds: the archive entries, and the portable form of settings, meetings and chats.

const crypto = require('crypto');
const defaultPath = require('path');
const defaultFs = require('fs');
const {
  isPathInsideDirectory,
  resolveExistingRealPath,
} = require('../../main-process/path-safety-helpers');
const {
  applySpeakerNamesToMarkdown,
  convertTranscriptMarkdownToPlainText,
} = require('../../renderer/subtitle-export-helpers');
const { describeLeftOutLines } = require('../../renderer/chat-helpers');
const { SOURCE_UNREADABLE, toSourceReadError } = require('../zip64-writer');
const { createExportError, createOmissionChecks } = require('./export-omissions');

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

const OS_JUNK_FILENAMES = new Set([
  '.ds_store',
  'thumbs.db',
  'desktop.ini',
  'icon\r', // Finder writes it when a folder gets its own picture.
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

function isExcludedRecordingDirName(dirName) {
  const lower = String(dirName || '').toLowerCase();
  return (
    lower === '.capture'
    || lower.startsWith('.capture')
    || lower.endsWith('.capture') // Raw audio of a recording that is not finished.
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
  // Written by backend/meetings/leftovers.py: a file that a delete renamed, and the record of the ones in doubt.
  if (lower === '.library-leftovers-to-keep' || /^\..+\.deleting\.\d+(?:\.\d+)?$/.test(lower)) {
    return true;
  }
  if (
    lower.endsWith('.pcm.tmp')
    || lower.endsWith('.pcm.part')
    || lower.endsWith('.recovering.opus')
    || lower.endsWith('.recovering.wav')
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
 * host filesystem path. A path inside a longer text becomes `[path]`.
 */
function sanitizePortableSettings(rawSettings, seen = new WeakSet(), redactOpts = {}) {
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
      clean[key] = redactHostPathsInDiagnosticText(value, redactOpts);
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
            sanitizedItems.push(redactHostPathsInDiagnosticText(item, redactOpts));
          }
        } else if (item && typeof item === 'object' && !Array.isArray(item)) {
          sanitizedItems.push(sanitizePortableSettings(item, seen, redactOpts));
        }
      }
      clean[key] = sanitizedItems;
      continue;
    }
    if (typeof value === 'object') {
      clean[key] = sanitizePortableSettings(value, seen, redactOpts);
    }
  }
  return clean;
}

function tryRelativizeRecordingPath(rawPath, recordingsDir, { path = defaultPath, fs = defaultFs, entryNameMap = null } = {}) {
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
        const nativeRel = rel.split(path.sep).join('/');
        if (entryNameMap?.has(`recordings/${nativeRel}`)) return `recordings/${nativeRel}`;
        const posixRel = nativeRel.replace(/\\/g, '/');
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

// In other JSON files, everything under these keys was spoken, written or chosen by the user, or is an
// answer or summary for the user. It is never changed. All other text in those files is written by the app.
const USER_TEXT_KEYS = new Set([
  'text', 'word', 'speaker', 'speakerNames', 'title', 'summary', 'content', 'excerpt', 'meetingTitle', 'tag', 'tags',
]);

// A folder name may hold spaces, so a space ends a path only after its last separator. Separators may be
// doubled, as in text that is itself JSON.
const DIAGNOSTIC_PATH_PATTERNS = [
  /file:\/\/[^\s"'<>]+/gi,
  // drive-letter, also behind \\?\
  /(?:\\{2,}[?.]\\+)?(?<![A-Za-z0-9])[A-Za-z]:(?:\\+(?:[^\\/:*?"<>|\r\n]+\\+)*|\/+(?:[^\\/:*?"<>|\r\n]+\/+)*)[^\s"'<>|]*/g,
  /\\{2,}(?:[?.]\\+)?(?:[^\\/:*?"<>|\r\n]+\\+)*[^\s"'<>|]+/g, // UNC
  // POSIX, 2+ segments, but not the end of a web address
  /(?<=^|[\s"'(=,:[])(?<!https?:)\/{1,2}[^\s"'<>)\]/]+\/(?:[^"'<>)\]/:\r\n]+\/)*[^\s"'<>)\]]+/g,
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
    const anySeparator = escapeRegExp(root).replace(/\\\\|\//g, '(?:\\\\+|/+)');
    out = out.replace(new RegExp(`${anySeparator}(?![A-Za-z0-9_-])`, caseInsensitive ? 'gi' : 'g'), '[path]');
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
 * userData) to redact first. With `opts.redactAppText` that holds for all text
 * except what stands under a key of USER_TEXT_KEYS.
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
    if (typeof node === 'string' && opts.redactAppText) {
      return redactHostPathsInDiagnosticText(node, redactOpts);
    }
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
      if (opts.redactAppText && USER_TEXT_KEYS.has(key)) {
        out[key] = value;
        continue;
      }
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

function getLibraryRows(library) {
  const rows = Array.isArray(library) ? library : library && library.meetings;
  return Array.isArray(rows) ? rows : null;
}

/** The value in a JSON file, or undefined when its text or its JSON is damaged. */
function parseJsonBytes(bytes) {
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch (_) {
    return undefined;
  }
}

/** The JSON file `name` without folders of this computer, or null when it is damaged. */
function toPortableJson(name, bytes, recordingsDir, opts) {
  const value = parseJsonBytes(bytes);
  if (value === undefined) {
    return null;
  }
  let portable;
  if (/^meetings\.corrupt\..*\.json$/i.test(name)) {
    portable = normalizePortableMeetingRecord(value, recordingsDir, opts);
  } else if (/\.summary\.json(?:\.bak)?$/i.test(name)) {
    // All of it is the summary, except the facts about its making.
    portable = normalizePortableMeetingRecord(value, recordingsDir, opts);
    if (portable && portable.metadata) {
      portable.metadata = normalizePortableMeetingRecord(portable.metadata, recordingsDir, { ...opts, redactAppText: true });
    }
  } else {
    portable = normalizePortableMeetingRecord(value, recordingsDir, { ...opts, redactAppText: true });
  }
  return JSON.stringify(portable) === JSON.stringify(value)
    ? bytes
    : Buffer.from(`${JSON.stringify(portable, null, 2)}\n`, 'utf8');
}

/** A placeholder for a missing transcript quotes the last error. Every other Markdown file is the user's text. */
function toPortableMarkdown(bytes, redactOpts) {
  const text = bytes.toString('utf8');
  if (!/^# Recording Awaiting Transcription\s*\n/.test(text)) {
    return bytes;
  }
  return Buffer.from(text.replace(
    /^\*\*Last error:\*\* .*$/m,
    (line) => redactHostPathsInDiagnosticText(line, redactOpts),
  ), 'utf8');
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

/** `listedIds` holds the recordings in History, or is null when the list cannot say which chosen ones were deleted. */
function formatChatScopeSummary(scope, listedIds) {
  if (!scope || typeof scope !== 'object') {
    return 'All recordings';
  }
  if (scope.type === 'none') {
    return 'General chat (no recordings)';
  }
  if (scope.type === 'selected_meetings') {
    const ids = new Set((Array.isArray(scope.meetingIds) ? scope.meetingIds : []).filter(Boolean).map(String));
    const deleted = listedIds ? [...ids].filter((id) => !listedIds.has(id)).length : 0;
    const count = ids.size - deleted;
    return `${count} selected ${count === 1 ? 'recording' : 'recordings'}${deleted ? ` · ${deleted} deleted` : ''}`;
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
function renderChatThreadMarkdown(thread, listedIds = null) {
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
  lines.push(`- **Scope:** ${formatChatScopeSummary(safeThread.scope, listedIds)}`);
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
    const leftOut = msg.role === 'assistant' ? describeLeftOutLines(msg) : '';
    if (leftOut) lines.push(`_${leftOut}_`, '');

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

function createExportPlan(context) {
  const {
    path, fs, platform, getUserDataDir, getHomeDir, walkDirectory, throwIfExportAborted,
  } = context;

  const { findCaptureLeftOut, unrecoveredTempLabel, countRecentlyDeleted } = createOmissionChecks({ path, fs });

  /** The bytes, or null when the file is gone. A file that cannot be read rejects with SOURCE_UNREADABLE. */
  async function readRegularFile(filePath, jailDir) {
    try {
      if (!isPathInsideDirectory(filePath, jailDir, fs)) {
        return null;
      }
      const stats = await fs.promises.lstat(filePath);
      if (stats.isSymbolicLink() || !stats.isFile()) {
        return null;
      }
      return await fs.promises.readFile(filePath);
    } catch (err) {
      if (err && err.code === 'ENOENT') return null;
      throw toSourceReadError(err);
    }
  }

  /** Reads a list that the export cannot do without. */
  async function readIndexFile(filePath, jailDir, what) {
    try {
      return await readRegularFile(filePath, jailDir);
    } catch (err) {
      if (err.code !== SOURCE_UNREADABLE) throw err;
      throw createExportError('LIBRARY_UNREADABLE', `AvaNevis could not read the list of ${what}. Another program may be using it. Try the export again.`, err);
    }
  }

  /** False when there is no recordings folder. Rejects when there is one that leads nowhere, as with a missing drive. */
  async function hasRecordingsFolder(recordingsDir) {
    try {
      await fs.promises.lstat(recordingsDir);
    } catch (err) {
      if (err && err.code === 'ENOENT') return false;
    }
    const stats = await fs.promises.stat(recordingsDir).catch(() => null);
    if (!stats || !stats.isDirectory()) {
      throw createRecordingsFolderError();
    }
    return true;
  }

  function createRecordingsFolderError() {
    return createExportError(
      'RECORDINGS_FOLDER_UNAVAILABLE',
      'The recordings folder cannot be reached. If it is on another drive, connect that drive, then export again.',
    );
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

  /**
   * A ZIP takes no control character, and a backslash would make a folder of its own. A name that has one gets
   * a mark of its own behind the last of them, made from the name up to there. So it meets no other file or
   * folder, and the files of one recording keep the same beginning.
   */
  function toZipName(name) {
    // eslint-disable-next-line no-control-regex
    const [odd] = name.match(/^.*[\x00-\x1f\x7f\\]/s) || [];
    if (!odd) return name;
    const mark = crypto.createHash('sha256').update(odd).digest('hex').slice(0, 8);
    // eslint-disable-next-line no-control-regex
    return `${odd.replace(/[\x00-\x1f\x7f\\]/g, '_')}~${mark}~${name.slice(odd.length)}`;
  }

  // Collect safe regular files from userData/recordings/
  async function planRecordingFiles(plan) {
    const { items, notes, existingEntryNamesLower, trackEntryName, recordingsDir, portableOpts, entryNameMap, signal } = plan;
    // The walk does not follow links, but the folder itself may be one.
    const realDir = resolveExistingRealPath(recordingsDir, fs) || recordingsDir;
    const recordingFiles = [];
    const noteUnreadable = (fullPath) => {
      notes.unreadable.push(path.relative(realDir, fullPath).split(path.sep).join('/') || 'recordings');
    };
    await walkDirectory(realDir, async ({ fullPath, name, stats, isDirectory }) => {
      throwIfExportAborted(signal);
      if (isDirectory) {
        if (/.\.capture$/i.test(name)) {
          const leftOut = await findCaptureLeftOut(fullPath);
          if (leftOut) notes[leftOut.note].push(leftOut.label);
        }
        return !isExcludedRecordingDirName(name);
      }
      if (isExcludedRecordingFileName(name)) {
        const label = await unrecoveredTempLabel(fullPath, stats.size);
        if (label) notes.captures.push(label);
        return true;
      }
      try {
        if (!isPathInsideDirectory(fullPath, recordingsDir, fs)) {
          return true;
        }
      } catch (err) {
        if (toSourceReadError(err).code !== SOURCE_UNREADABLE) throw err;
        noteUnreadable(fullPath);
        return true;
      }
      const rel = path.relative(realDir, fullPath).split(path.sep).join('/');
      if (!rel || rel.split('/').some((seg) => !seg || seg === '.' || seg === '..')) {
        return true;
      }
      recordingFiles.push({ portablePath: `recordings/${rel}`, filePath: fullPath, sizeBytes: stats.size, mtime: stats.mtime });
      return true;
    }, {
      // Raw audio too: it may be the only copy of a recording.
      onUnreadable: noteUnreadable,
    });
    throwIfExportAborted(signal);
    notes.captures.sort();
    notes.keptDesktop.sort();
    notes.withoutIndex.sort();
    notes.unreadable.sort();

    // Reserve generated entry names first so recordings never take them.
    trackEntryName('recordings/meetings.json');
    trackEntryName('settings.json');
    trackEntryName('manifest.json');
    trackEntryName('chat/threads.json');

    for (const file of recordingFiles) file.zipName = file.portablePath.split('/').map(toZipName).join('/');
    const isRenamed = (file) => file.zipName !== file.portablePath;
    // The files that can keep their name come first.
    recordingFiles.sort((a, b) => isRenamed(a) - isRenamed(b)
      || (a.portablePath < b.portablePath ? -1 : (a.portablePath > b.portablePath ? 1 : 0)));
    for (const file of recordingFiles) {
      const entryName = allocateCaseSafeEntryName(file.zipName, existingEntryNamesLower);
      if (entryName !== file.portablePath) {
        entryNameMap.set(file.portablePath, entryName);
      }
      trackEntryName(entryName);
      const item = {
        kind: 'file',
        entryName,
        sourcePath: entryName !== file.portablePath ? file.portablePath : null,
        filePath: file.filePath,
        sizeBytes: file.sizeBytes,
        mtime: file.mtime,
        category: 'recordings',
      };
      items.push(item);
      const isJson = /\.json(?:\.bak)?$/i.test(entryName);
      if (isJson || /\.md$/i.test(entryName)) {
        item.kind = 'lazy';
        item.produce = async () => {
          const bytes = await readRegularFile(file.filePath, recordingsDir);
          if (bytes === null || !isJson) {
            return bytes && toPortableMarkdown(bytes, portableOpts);
          }
          const portable = toPortableJson(path.basename(file.filePath), bytes, recordingsDir, portableOpts);
          if (portable === null) {
            notes.damaged.push(path.basename(file.filePath));
          }
          return portable || bytes;
        };
      }
    }
  }

  // Read & normalize recordings/meetings.json + plan readable .txt transcripts
  async function planLibrary(plan) {
    const { items, existingEntryNames, existingEntryNamesLower, trackEntryName, recordingsDir, portableOpts, notes, signal } = plan;
    const fileItemsByEntryName = new Map(items.map((item) => [item.entryName, item]));
    const meetingsJsonPath = path.join(recordingsDir, 'meetings.json');
    const rawMeetingsJson = await readIndexFile(meetingsJsonPath, recordingsDir, 'recordings');
    throwIfExportAborted(signal);
    if (rawMeetingsJson !== null) {
      const parsedMeetings = parseJsonBytes(rawMeetingsJson);
      const rows = getLibraryRows(parsedMeetings);
      if (!rows || rows.some((row) => !row || typeof row !== 'object' || Array.isArray(row))) {
        notes.damaged.push('meetings.json');
      } else {
        plan.listedIds = new Set(rows.map((row) => String(row.id)));
      }

      if (!rows) {
        // Nobody can tell what is in it, so it goes in as it is.
        items.push({
          kind: 'buffer',
          entryName: 'recordings/meetings.json',
          buffer: rawMeetingsJson,
          sizeBytes: rawMeetingsJson.length,
          category: 'recordings',
        });
      } else {
        const normalizedPayload = normalizePortableMeetingRecord(parsedMeetings, recordingsDir, portableOpts);
        const meetingsList = getLibraryRows(normalizedPayload);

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
              const mdBytes = await readRegularFile(absTranscriptPath, recordingsDir);
              if (mdBytes === null) {
                return null;
              }
              const resolvedMd = applySpeakerNamesToMarkdown(
                toPortableMarkdown(mdBytes, portableOpts).toString('utf8'),
                speakerNames,
              );
              return Buffer.from(convertTranscriptMarkdownToPlainText(resolvedMd), 'utf8');
            },
            // Plain text is never larger than the Markdown it is derived from
            // by more than a few speaker-name substitutions.
            sizeBytes: mdItem.sizeBytes,
            derived: true,
            derivedFrom: mdItem.sourcePath || mdItem.entryName,
            category: 'recordings',
          });
        }
      }
    }
  }

  // Read chat/threads.json and generate readable Markdown chat exports.
  // Questions, answers and excerpts are user data and are exported verbatim.
  async function planChats(plan) {
    const { items, existingEntryNames, existingEntryNamesLower, trackEntryName, chatDir, recordingsDir, portableOpts, notes, signal } = plan;
    const threadsJsonPath = path.join(chatDir, 'threads.json');
    const rawThreadsJson = await readIndexFile(threadsJsonPath, chatDir, 'chats');
    throwIfExportAborted(signal);
    if (rawThreadsJson !== null) {
      const savedThreads = parseJsonBytes(rawThreadsJson);
      const isSound = Array.isArray(savedThreads) || Boolean(savedThreads && Array.isArray(savedThreads.threads));

      if (!isSound) {
        notes.damaged.push('threads.json');
        items.push({
          kind: 'buffer',
          entryName: 'chat/threads.json',
          buffer: rawThreadsJson,
          sizeBytes: rawThreadsJson.length,
          category: 'chat',
        });
      } else {
        const parsedThreads = normalizePortableMeetingRecord(savedThreads, recordingsDir, { ...portableOpts, redactAppText: true });
        const threadsBuf = Buffer.from(`${JSON.stringify(parsedThreads, null, 2)}\n`, 'utf8');
        items.push({
          kind: 'buffer',
          entryName: 'chat/threads.json',
          buffer: threadsBuf,
          sizeBytes: threadsBuf.length,
          category: 'chat',
        });

        const threadArray = Array.isArray(parsedThreads) ? parsedThreads : parsedThreads.threads;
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
          const mdBuf = Buffer.from(renderChatThreadMarkdown(thread, plan.listedIds), 'utf8');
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
  }

  /** Chats that a damaged `threads.json` held. The chat store moved that file aside under a new name. */
  async function planDamagedChatFiles(plan) {
    const { items, chatDir, notes, signal } = plan;
    const orUnreadable = (name, none) => (error) => {
      if (error.code === 'ENOENT') return none;
      if (error.code !== SOURCE_UNREADABLE && toSourceReadError(error).code !== SOURCE_UNREADABLE) throw error;
      notes.unreadable.push(name);
      return none;
    };
    const names = await fs.promises.readdir(chatDir).catch(orUnreadable('chat', []));
    for (const name of names.filter((item) => /^threads\.corrupt\.\d+\.json$/.test(item)).sort()) {
      const buffer = await readRegularFile(path.join(chatDir, name), chatDir).catch(orUnreadable(name, null));
      throwIfExportAborted(signal);
      if (buffer === null) continue;
      notes.damaged.push(name);
      items.push({ kind: 'buffer', entryName: `chat/${name}`, buffer, sizeBytes: buffer.length, category: 'chat' });
    }
  }

  // Sanitized portable settings.json
  function planSettings(plan, settingsSnapshot) {
    const { items, portableOpts } = plan;
    const cleanSettings = sanitizePortableSettings(settingsSnapshot, new WeakSet(), portableOpts);
    const settingsBuf = Buffer.from(`${JSON.stringify(cleanSettings, null, 2)}\n`, 'utf8');
    items.push({
      kind: 'buffer',
      entryName: 'settings.json',
      buffer: settingsBuf,
      sizeBytes: settingsBuf.length,
      category: 'settings',
    });
  }

  async function buildExportPlan(settingsSnapshot, { signal = null } = {}) {
    const userDataDir = getUserDataDir();
    const existingEntryNames = new Set();
    const existingEntryNamesLower = new Set();
    const recordingsDir = path.join(userDataDir, 'recordings');
    const hadRecordingsFolder = await hasRecordingsFolder(recordingsDir);
    // Portable path of a recording file that got another name in the archive -> that name.
    const entryNameMap = new Map();
    const caseInsensitivePaths = platform === 'win32';
    const plan = {
      /**
       * kind 'file': streamed from disk; kind 'buffer': already in memory;
       * kind 'lazy': generated at archive time by `produce()` (returns a Buffer or
       * null to skip), with `sizeBytes` as an estimate for progress/disk checks.
       */
      items: [],
      existingEntryNames,
      existingEntryNamesLower,
      trackEntryName: (name) => {
        existingEntryNames.add(name);
        existingEntryNamesLower.add(name.toLowerCase());
      },
      recordingsDir,
      chatDir: path.join(userDataDir, 'chat'),
      entryNameMap,
      portableOpts: {
        path,
        fs,
        entryNameMap,
        privateRoots: [userDataDir, resolveExistingRealPath(recordingsDir, fs), getHomeDir()].filter(Boolean),
        caseInsensitivePaths,
        caseInsensitive: caseInsensitivePaths,
      },
      // What the result has to say: recordings that are left out, damaged files, files that vanished.
      notes: {
        captures: [], keptDesktop: [], withoutIndex: [], damaged: [], missing: [], unreadable: [], noRecordingsFolder: !hadRecordingsFolder,
        recentlyDeleted: await countRecentlyDeleted(path.join(userDataDir, 'recently-deleted')),
      },
      // The IDs in the list of recordings. It stays null when that list is damaged or not there.
      listedIds: null,
      signal,
    };

    await planRecordingFiles(plan);
    await planLibrary(plan);
    throwIfExportAborted(signal);
    await planChats(plan);
    await planDamagedChatFiles(plan);
    planSettings(plan, settingsSnapshot);

    const { items, notes } = plan;
    items.sort((a, b) => (a.entryName < b.entryName ? -1 : (a.entryName > b.entryName ? 1 : 0)));
    const estimatedBytes = items.reduce((sum, item) => sum + item.sizeBytes, 0);
    /** A drive that goes away during the export must not end in a ZIP that only says that files are missing. */
    const confirmRecordingsFolder = async () => {
      if (hadRecordingsFolder && !await hasRecordingsFolder(recordingsDir)) throw createRecordingsFolderError();
    };
    return { items, estimatedBytes, notes, confirmRecordingsFolder };
  }

  return { buildExportPlan };
}

module.exports = {
  looksLikeAbsoluteHostPath,
  sanitizePortableSettings,
  redactHostPathsInDiagnosticText,
  normalizePortableMeetingRecord,
  renderChatThreadMarkdown,
  createExportPlan,
};
