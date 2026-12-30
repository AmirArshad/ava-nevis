'use strict';

/**
 * Atomic, serialized JSON thread store for local History Chat (`userData/chat/threads.json`).
 */

const crypto = require('crypto');
const { normalizeTagsFilter } = require('../renderer/tag-helpers');
const { isScopeFiltered } = require('../renderer/chat-helpers');
const { MODEL_LANGUAGE_HINTS } = require('./history-qa/answer-language');
const { RECORDINGS_LANGUAGE_HINT, readHintLanguages } = require('./history-qa/search-words');
const { renameWithRetry, renameWithRetrySync } = require('../main-process/rename-retry');

const SCHEMA_VERSION = 1;
const DEFAULT_THREAD_TITLE = 'New chat';
const MAX_SELECTED_RECORDINGS = 5000;
const TEMP_FILE_RE = /^\.threads\.\d+\.\d+\.tmp$/;
// What the user asked for, or `auto` for the language of each message again.
const LANGUAGE_REQUEST_RE = /^(?:auto|[a-z]{2,3})$/;
const VALID_ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}(?:[T\s]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?Z?)?$/;

function nowIso() {
  return new Date().toISOString();
}

function makeId(prefix) {
  return `${prefix}_${crypto.randomUUID()}`;
}

function sanitizeOptionalIsoDate(value) {
  const raw = typeof value === 'string' ? value.trim() : '';
  if (!raw || !VALID_ISO_DATE_RE.test(raw)) {
    return null;
  }
  return raw;
}

function sanitizeThreadTitle(value, fallback = DEFAULT_THREAD_TITLE) {
  const cleaned = String(value == null ? '' : value)
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120);
  return cleaned || fallback;
}

function autoTitleFromQuestion(question) {
  const cleaned = String(question || '').replace(/\s+/g, ' ').trim();
  if (!cleaned) {
    return DEFAULT_THREAD_TITLE;
  }
  if (cleaned.length <= 64) {
    return cleaned;
  }
  const slice = cleaned.slice(0, 64);
  const lastSpace = slice.lastIndexOf(' ');
  const cut = lastSpace >= 24 ? slice.slice(0, lastSpace) : slice;
  return `${cut.trimEnd()}…`;
}

function sanitizeScope(rawScope) {
  if (rawScope != null && (typeof rawScope !== 'object' || Array.isArray(rawScope))) {
    throw new Error('Invalid chat scope.');
  }
  const raw = rawScope || {};
  if (raw.type === undefined && (raw.meetingIds !== undefined || raw.meetingId !== undefined)) {
    throw new Error('Missing chat scope type.');
  }
  const rawType = raw.type === undefined ? 'all' : raw.type;
  const normalizedRawType = typeof rawType === 'string' ? rawType.trim().toLowerCase() : '';
  if (!['all', 'selected_meetings', 'single_meeting', 'none'].includes(normalizedRawType)) {
    throw new Error('Invalid chat scope type.');
  }
  for (const key of ['dateFrom', 'dateTo']) {
    if (raw[key] != null && (typeof raw[key] !== 'string' || (raw[key].trim() && !sanitizeOptionalIsoDate(raw[key])))) {
      throw new Error('Invalid chat scope date.');
    }
  }
  if (raw.meetingIds != null && (!Array.isArray(raw.meetingIds) || raw.meetingIds.some((id) => typeof id !== 'string' || !id.trim()))) {
    throw new Error('Invalid chat scope meeting IDs.');
  }
  if (raw.meetingId != null && (typeof raw.meetingId !== 'string' || !raw.meetingId.trim())) {
    throw new Error('Invalid chat scope meeting ID.');
  }
  let tags = [];
  if (raw.tags != null) {
    try {
      tags = normalizeTagsFilter(raw.tags);
    } catch (_error) {
      throw new Error('Invalid chat scope tags.');
    }
  }
  if (normalizedRawType === 'none') {
    return {
      type: 'none',
      meetingIds: [],
      dateFrom: null,
      dateTo: null,
      tags: [],
    };
  }
  const type = normalizedRawType === 'all' ? 'all' : 'selected_meetings';
  let meetingIds = [];
  if (type === 'selected_meetings') {
    const candidates = Array.isArray(raw.meetingIds) ? [...raw.meetingIds] : [];
    if (raw.meetingId != null && String(raw.meetingId).trim()) {
      candidates.push(raw.meetingId);
    }
    meetingIds = [
      ...new Set(
        candidates
          .map((item) => String(item == null ? '' : item).trim().slice(0, 120))
          .filter(Boolean),
      ),
    ];
    if (meetingIds.length > MAX_SELECTED_RECORDINGS) {
      throw new Error(`A chat can use at most ${MAX_SELECTED_RECORDINGS.toLocaleString('en-US')} selected recordings. Choose fewer, or choose all recordings.`);
    }
  }

  return {
    type,
    meetingIds,
    dateFrom: sanitizeOptionalIsoDate(raw.dateFrom),
    dateTo: sanitizeOptionalIsoDate(raw.dateTo),
    tags,
  };
}

function sanitizeCitation(raw) {
  if (!raw || typeof raw !== 'object') {
    return null;
  }
  const evidenceId = String(raw.evidenceId || '').trim().slice(0, 16);
  const meetingId = String(raw.meetingId || '').trim().slice(0, 120);
  if (!evidenceId || !meetingId) {
    return null;
  }
  const startSecNum = raw.startSec === null || raw.startSec === undefined || raw.startSec === ''
    ? null
    : Number(raw.startSec);
  const endSecNum = raw.endSec === null || raw.endSec === undefined || raw.endSec === ''
    ? null
    : Number(raw.endSec);

  return {
    evidenceId,
    meetingId,
    meetingTitle: String(raw.meetingTitle || 'Untitled recording').slice(0, 160),
    meetingDate: String(raw.meetingDate || '').slice(0, 64),
    startSec: Number.isFinite(startSecNum) && startSecNum >= 0 ? startSecNum : null,
    endSec: Number.isFinite(endSecNum) && endSecNum >= 0 ? endSecNum : null,
    speaker: String(raw.speaker || '').slice(0, 120),
    tag: String(raw.tag || '').trim().slice(0, 40),
    kind: raw.kind === 'summary' || raw.kind === 'transcript' ? raw.kind : '',
    ...(typeof raw.passageKey === 'string' && raw.passageKey.trim()
      ? { passageKey: raw.passageKey.trim().slice(0, 160) }
      : {}),
    excerpt: String(raw.excerpt || '').slice(0, 500),
    sourceTranscriptHash: String(raw.sourceTranscriptHash || '').slice(0, 128),
  };
}

function sanitizeMessage(raw) {
  if (!raw || typeof raw !== 'object') {
    return null;
  }
  const role = raw.role === 'assistant' ? 'assistant' : 'user';
  const entry = {
    id: String(raw.id || makeId('msg')).slice(0, 80),
    role,
    content: String(raw.content || ''),
    createdAt: sanitizeOptionalIsoDate(raw.createdAt) || nowIso(),
  };
  if (role === 'assistant') {
    const allowedStatuses = new Set([
      'answered',
      'no_matching_excerpts',
      'insufficient_evidence',
      'verification_failed',
      'error',
      'cancelled',
    ]);
    entry.status = allowedStatuses.has(raw.status) ? raw.status : 'answered';
    if (typeof raw.modelId === 'string') entry.modelId = raw.modelId.slice(0, 120);
    if (typeof raw.modelName === 'string') entry.modelName = raw.modelName.slice(0, 160);
    entry.citations = Array.isArray(raw.citations)
      ? raw.citations.map(sanitizeCitation).filter(Boolean)
      : [];
    entry.searchedMeetingCount = Number.isFinite(Number(raw.searchedMeetingCount))
      ? Math.max(0, Math.floor(Number(raw.searchedMeetingCount)))
      : 0;
    // Only an answer saved with the size of its scope has it.
    if (Number(raw.scopeMeetingCount) > 0) entry.scopeMeetingCount = Math.floor(Number(raw.scopeMeetingCount));
    entry.evidenceCount = Number.isFinite(Number(raw.evidenceCount))
      ? Math.max(0, Math.floor(Number(raw.evidenceCount)))
      : 0;
    if (typeof raw.failureReason === 'string' && raw.failureReason.trim()) {
      entry.failureReason = raw.failureReason.trim().slice(0, 80);
    }
    if (typeof raw.detectedDateFilter === 'string' && raw.detectedDateFilter.trim()) {
      entry.detectedDateFilter = raw.detectedDateFilter.trim().slice(0, 400);
    }
    if (entry.status === 'answered' && Number.isSafeInteger(raw.leftOutLines) && raw.leftOutLines > 0) {
      // Beside the answer and not in it, so that no later question sends it to the model.
      entry.leftOutLines = raw.leftOutLines;
    }
    if (entry.status === 'no_matching_excerpts' && typeof raw.scopeFiltered === 'boolean') {
      // The scope of the chat can change later. The note keeps saying what was searched for its question.
      entry.scopeFiltered = raw.scopeFiltered;
    }
    if (raw.ignorePeriod === true) {
      // The question was asked over everything, and Retry asks it that way again.
      entry.ignorePeriod = true;
    }
    const hintLanguages = readHintLanguages(raw.hintLanguages);
    if (MODEL_LANGUAGE_HINTS.includes(raw.languageHint)) {
      entry.languageHint = raw.languageHint;
    } else if (raw.languageHint === RECORDINGS_LANGUAGE_HINT && hintLanguages.length > 0) {
      Object.assign(entry, { languageHint: raw.languageHint, hintLanguages });
    }
    if (raw.chatMode === 'general' || raw.chatMode === 'grounded') {
      entry.chatMode = raw.chatMode;
    }
    if (raw.retrievalMode === 'direct_full' || raw.retrievalMode === 'overview' || raw.retrievalMode === 'targeted') {
      entry.retrievalMode = raw.retrievalMode;
    }
    if (Array.isArray(raw.inspectedSources) && raw.inspectedSources.length > 0) {
      entry.inspectedSources = raw.inspectedSources.map(sanitizeCitation).filter(Boolean).slice(0, 8);
    }
  }
  return entry;
}

function isLanguageRequest(value) {
  return typeof value === 'string' && LANGUAGE_REQUEST_RE.test(value);
}

function sanitizeSavedScope(scope) {
  try {
    return sanitizeScope(scope);
  } catch (_error) {
    // Preserve old chat history while making an invalid saved scope match nothing.
    return sanitizeScope({ type: 'selected_meetings', meetingIds: [] });
  }
}

function sanitizeThreadRecord(raw) {
  if (!raw || typeof raw !== 'object') {
    return null;
  }
  const id = String(raw.id || '').trim().slice(0, 80);
  if (!id) {
    return null;
  }
  const createdAt = sanitizeOptionalIsoDate(raw.createdAt) || nowIso();
  const updatedAt = sanitizeOptionalIsoDate(raw.updatedAt) || createdAt;
  return {
    id,
    title: sanitizeThreadTitle(raw.title, DEFAULT_THREAD_TITLE),
    createdAt,
    updatedAt,
    scope: sanitizeSavedScope(raw.scope),
    modelId: typeof raw.modelId === 'string' ? raw.modelId.slice(0, 120) : null,
    ...(isLanguageRequest(raw.answerLanguage) && raw.answerLanguage !== 'auto' ? { answerLanguage: raw.answerLanguage } : {}),
    messages: Array.isArray(raw.messages)
      ? raw.messages.map(sanitizeMessage).filter(Boolean)
      : [],
  };
}

function summarizeThread(thread) {
  const messages = Array.isArray(thread.messages) ? thread.messages : [];
  const lastMsg = messages.length > 0 ? messages[messages.length - 1] : null;
  const preview = lastMsg
    ? String(lastMsg.content || '').replace(/\s+/g, ' ').trim().slice(0, 110)
    : '';
  return {
    id: thread.id,
    title: thread.title,
    createdAt: thread.createdAt,
    updatedAt: thread.updatedAt,
    scope: sanitizeScope(thread.scope),
    modelId: thread.modelId || null,
    messageCount: messages.length,
    lastMessagePreview: preview,
    // Whose words the answers keep, also after the recording was deleted.
    citedMeetingIds: [...new Set(messages.flatMap((message) => message.citations || []).map(({ meetingId }) => meetingId))],
  };
}

function sortThreadsNewestFirst(threads) {
  return [...threads].sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
}

/**
 * @param {object} deps
 * @param {import('electron').App} deps.app
 * @param {typeof import('path')} deps.path
 * @param {typeof import('fs')} deps.fs
 */
function createChatThreadStore(deps) {
  const { app, path, fs } = deps;
  let queueTail = Promise.resolve();
  let leftoversRemoved = false;

  function getChatDir() {
    return path.join(app.getPath('userData'), 'chat');
  }

  function getThreadsPath() {
    return path.join(getChatDir(), 'threads.json');
  }

  function enqueueMutation(action) {
    const run = queueTail.catch(() => {}).then(action);
    queueTail = run.catch(() => {});
    return run;
  }

  /** A save that was stopped leaves the text of all chats behind, also of a chat deleted later. */
  async function removeLeftovers(chatDir) {
    if (leftoversRemoved) return;
    leftoversRemoved = true;
    const names = await fs.promises.readdir(chatDir).catch(() => []);
    await Promise.all(names.filter((name) => TEMP_FILE_RE.test(name))
      .map((name) => fs.promises.unlink(path.join(chatDir, name)).catch(() => {})));
  }

  async function writeStoreAtomic(payload, beforeCommit = null) {
    const chatDir = getChatDir();
    const targetPath = getThreadsPath();
    await fs.promises.mkdir(chatDir, { recursive: true });
    await removeLeftovers(chatDir);
    const tmpPath = path.join(chatDir, `.threads.${process.pid}.${Date.now()}.tmp`);
    const body = JSON.stringify(
      {
        schemaVersion: SCHEMA_VERSION,
        threads: payload.threads,
      },
      null,
      2,
    );
    try {
      const handle = await fs.promises.open(tmpPath, 'w', 0o600);
      try {
        await handle.writeFile(body, 'utf8');
        await handle.sync();
      } finally {
        await handle.close();
      }
      if (beforeCommit) {
        beforeCommit();
        // No event-loop turn may interleave invalidation and the commit.
        renameWithRetrySync(tmpPath, targetPath, fs);
      } else {
        await renameWithRetry(tmpPath, targetPath, fs);
      }
    } catch (error) {
      await fs.promises.unlink(tmpPath).catch(() => {});
      throw error;
    }
  }

  /** With `readOnly` a damaged file stays as it is, and the answer is null. */
  async function readStoreUnsafe({ readOnly = false } = {}) {
    const targetPath = getThreadsPath();
    let rawText;
    try {
      rawText = await fs.promises.readFile(targetPath, 'utf8');
    } catch (error) {
      if (error.code === 'ENOENT') return { schemaVersion: SCHEMA_VERSION, threads: [] };
      throw error;
    }
    let parsed;
    try {
      parsed = JSON.parse(rawText);
      if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.threads)) {
        throw new Error('Invalid chat thread store structure.');
      }
    } catch (_error) {
      if (readOnly) return null;
      const backupPath = path.join(getChatDir(), `threads.corrupt.${Date.now()}.json`);
      // Never replace the original unless the corrupt file was safely moved.
      await fs.promises.rename(targetPath, backupPath);
      const empty = { schemaVersion: SCHEMA_VERSION, threads: [] };
      await writeStoreAtomic(empty);
      return empty;
    }
    const threads = parsed.threads.map(sanitizeThreadRecord).filter(Boolean);
    return { schemaVersion: SCHEMA_VERSION, threads };
  }

  /** The chats, newest first. With `readOnly` nothing is repaired, and a damaged file gives null. */
  function listThreads({ readOnly = false } = {}) {
    return enqueueMutation(async () => {
      const store = await readStoreUnsafe({ readOnly });
      return store && sortThreadsNewestFirst(store.threads).map(summarizeThread);
    });
  }

  function getThread(threadId) {
    const targetId = String(threadId || '').trim();
    return enqueueMutation(async () => {
      const store = await readStoreUnsafe();
      const found = store.threads.find((t) => t.id === targetId);
      if (!found) {
        throw new Error('Chat not found.');
      }
      return structuredClone(found);
    });
  }

  /** A new thread that is not stored yet: `appendTurn` stores it with its first answer. */
  function buildThread({ title = DEFAULT_THREAD_TITLE, scope = null, modelId = null } = {}) {
    const now = nowIso();
    return {
      id: makeId('thread'),
      title: sanitizeThreadTitle(title, DEFAULT_THREAD_TITLE),
      createdAt: now,
      updatedAt: now,
      scope: sanitizeScope(scope),
      modelId: typeof modelId === 'string' && modelId.trim() ? modelId.trim().slice(0, 120) : null,
      messages: [],
    };
  }

  function createThread(options) {
    return enqueueMutation(async () => {
      const thread = buildThread(options);
      const store = await readStoreUnsafe();
      store.threads.unshift(thread);
      await writeStoreAtomic(store);
      return structuredClone(thread);
    });
  }

  function renameThread(threadId, newTitle) {
    const targetId = String(threadId || '').trim();
    const cleaned = sanitizeThreadTitle(newTitle, '');
    if (!cleaned) {
      return Promise.reject(new Error('Chat title cannot be empty.'));
    }
    return enqueueMutation(async () => {
      const store = await readStoreUnsafe();
      const thread = store.threads.find((t) => t.id === targetId);
      if (!thread) {
        throw new Error('Chat not found.');
      }
      thread.title = cleaned;
      thread.updatedAt = nowIso();
      await writeStoreAtomic(store);
      return structuredClone(thread);
    });
  }

  function deleteThread(threadId) {
    const targetId = String(threadId || '').trim();
    return enqueueMutation(async () => {
      const store = await readStoreUnsafe();
      const before = store.threads.length;
      store.threads = store.threads.filter((t) => t.id !== targetId);
      const deleted = store.threads.length < before;
      if (deleted) {
        await writeStoreAtomic(store);
      }
      return { success: true, deleted, threadId: targetId };
    });
  }

  function updateThreadScope(threadId, scope) {
    const targetId = String(threadId || '').trim();
    const sanitized = sanitizeScope(scope);
    return enqueueMutation(async () => {
      const store = await readStoreUnsafe();
      const thread = store.threads.find((t) => t.id === targetId);
      if (!thread) {
        throw new Error('Chat not found.');
      }
      thread.scope = sanitized;
      thread.updatedAt = nowIso();
      await writeStoreAtomic(store);
      return structuredClone(thread);
    });
  }

  function updateThreadModel(threadId, modelId) {
    return enqueueMutation(async () => {
      const store = await readStoreUnsafe();
      const thread = store.threads.find((t) => t.id === String(threadId || '').trim());
      if (!thread) throw new Error('Chat not found.');
      thread.modelId = modelId;
      thread.updatedAt = nowIso();
      await writeStoreAtomic(store);
      return structuredClone(thread);
    });
  }

  function appendTurn(
    threadId,
    {
      question,
      status = 'answered',
      answerMarkdown,
      citations = [],
      searchedMeetingCount = 0,
      scopeMeetingCount = 0,
      evidenceCount = 0,
      failureReason = null,
      detectedDateFilter = null,
      chatMode = null,
      retrievalMode = null,
      inspectedSources = [],
      leftOutLines = 0,
      ignorePeriod = false,
      languageRequest = null,
      languageHint = null,
      hintLanguages = [],
      modelId = null,
      modelName = null,
      scope = null,
    },
    { beforeCommit = null, newThread = null } = {},
  ) {
    const targetId = String(threadId || '').trim();
    return enqueueMutation(async () => {
      const store = await readStoreUnsafe();
      let thread = store.threads.find((t) => t.id === targetId);
      if (!thread && newThread?.id === targetId) {
        thread = structuredClone(newThread);
        store.threads.unshift(thread);
      }
      if (!thread) {
        throw new Error('Chat not found.');
      }
      if (scope && typeof scope === 'object') {
        thread.scope = sanitizeScope(scope);
      }
      const userTime = nowIso();
      const assistantTime = nowIso();
      const userMessage = sanitizeMessage({
        id: makeId('msg'),
        role: 'user',
        content: String(question || '').trim(),
        createdAt: userTime,
      });
      const assistantMessage = sanitizeMessage({
        id: makeId('msg'),
        role: 'assistant',
        content: String(answerMarkdown || ''),
        createdAt: assistantTime,
        status,
        citations,
        searchedMeetingCount,
        scopeMeetingCount,
        evidenceCount,
        failureReason,
        detectedDateFilter,
        chatMode,
        retrievalMode,
        inspectedSources,
        leftOutLines,
        ignorePeriod,
        scopeFiltered: isScopeFiltered(thread.scope),
        languageHint,
        hintLanguages,
        modelId,
        modelName,
      });
      thread.messages.push(userMessage, assistantMessage);
      if (thread.title === DEFAULT_THREAD_TITLE && userMessage.content) {
        thread.title = autoTitleFromQuestion(userMessage.content);
      }
      if (isLanguageRequest(languageRequest)) {
        // It holds for every later question of the chat.
        if (languageRequest === 'auto') delete thread.answerLanguage;
        else thread.answerLanguage = languageRequest;
      }
      thread.updatedAt = assistantTime;
      await writeStoreAtomic(store, beforeCommit);
      return {
        thread: structuredClone(thread),
        userMessage: structuredClone(userMessage),
        assistantMessage: structuredClone(assistantMessage),
      };
    });
  }

  return {
    getChatDir,
    getThreadsPath,
    listThreads,
    getThread,
    buildThread,
    createThread,
    renameThread,
    deleteThread,
    updateThreadScope,
    updateThreadModel,
    appendTurn,
    sanitizeScope,
  };
}

module.exports = {
  createChatThreadStore,
  DEFAULT_THREAD_TITLE,
  autoTitleFromQuestion,
  sanitizeScope,
};
