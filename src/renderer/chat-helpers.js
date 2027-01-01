(function initChatHelpers(root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('./formatters'), require('./summary-language-helpers'));
    return;
  }

  root.chatHelpers = factory(root.formatters, root.summaryLanguageHelpers);
}(typeof globalThis !== 'undefined' ? globalThis : this, function buildChatHelpers({ formatEnglishDate }, { resolveLanguageDisplayName }) {
  const DAY_MS = 24 * 60 * 60 * 1000;

  function toStartOfLocalDay(dateObj) {
    return Date.UTC(dateObj.getFullYear(), dateObj.getMonth(), dateObj.getDate());
  }

  function groupThreadsByRecency(threads, now = Date.now()) {
    const buckets = [
      { id: 'today', label: 'Today', threads: [] },
      { id: 'yesterday', label: 'Yesterday', threads: [] },
      { id: 'week', label: 'Previous 7 days', threads: [] },
      { id: 'older', label: 'Older', threads: [] },
    ];
    const nowDate = now instanceof Date ? now : new Date(now);
    const todayStart = toStartOfLocalDay(nowDate);

    for (const thread of Array.isArray(threads) ? threads : []) {
      if (!thread || !thread.id) {
        continue;
      }
      const parsed = new Date(thread.updatedAt || thread.createdAt || 0);
      if (Number.isNaN(parsed.getTime())) {
        buckets[3].threads.push(thread);
        continue;
      }
      const itemDayStart = toStartOfLocalDay(parsed);
      const dayDiff = Math.floor((todayStart - itemDayStart) / DAY_MS);
      if (dayDiff <= 0) {
        buckets[0].threads.push(thread);
      } else if (dayDiff === 1) {
        buckets[1].threads.push(thread);
      } else if (dayDiff <= 7) {
        buckets[2].threads.push(thread);
      } else {
        buckets[3].threads.push(thread);
      }
    }

    return buckets.filter((bucket) => bucket.threads.length > 0);
  }

  function filterChatThreads(threads, rawQuery) {
    const list = Array.isArray(threads) ? threads : [];
    const query = String(rawQuery || '').replace(/\s+/g, ' ').trim().toLowerCase();
    if (!query) {
      return list;
    }
    return list.filter((thread) => {
      const title = String(thread?.title || '').toLowerCase();
      const preview = String(thread?.lastMessagePreview || '').toLowerCase();
      return title.includes(query) || preview.includes(query);
    });
  }

  function formatDateWindowSuffix(scope) {
    const from = scope?.dateFrom ? String(scope.dateFrom).slice(0, 10) : '';
    const to = scope?.dateTo ? String(scope.dateTo).slice(0, 10) : '';
    if (from && to) {
      return `${from} – ${to}`;
    }
    if (from) {
      return `From ${from}`;
    }
    if (to) {
      return `Until ${to}`;
    }
    return '';
  }

  const DEFAULT_TAG_LABELS = {
    meeting: 'Meeting',
    appointment: 'Appointment',
    call: 'Phone / Support Call',
    interview: 'Interview',
    lecture: 'Lecture / Study',
    podcast: 'Podcast',
    video: 'Video',
    'voice-note': 'Voice Note',
    brainstorm: 'Brainstorm',
    music: 'Music',
    other: 'Other',
  };

  function formatTagScopeSuffix(scope, tagLabelResolver = null) {
    const tags = Array.isArray(scope?.tags)
      ? [...new Set(scope.tags.map((t) => String(t || '').trim().toLowerCase()).filter(Boolean))]
      : [];
    if (tags.length === 0) {
      return '';
    }
    if (tags.length === 1) {
      const slug = tags[0];
      if (typeof tagLabelResolver === 'function') {
        const resolved = tagLabelResolver(slug);
        if (resolved) {
          return String(resolved);
        }
      }
      return DEFAULT_TAG_LABELS[slug] || slug;
    }
    return `${tags.length} tags`;
  }

  /** Between these signs a right-to-left title keeps its own order inside an English line. */
  function isolateTitle(title) {
    return `\u2068${title}\u2069`;
  }

  /** The chosen recordings that are not in the list of recordings, each once. Without the list nothing can be said. */
  function listDeletedScopeIds(scope, meetingsById) {
    if (scope?.type !== 'selected_meetings' || !Array.isArray(scope.meetingIds) || !meetingsById) return [];
    return [...new Set(scope.meetingIds.filter(Boolean).map(String))].filter((id) => !meetingsById.has(id));
  }

  /**
   * `isListKnown` is false while the list of recordings was not read: a recording that is not in it is then not deleted.
   * With `isListDamaged` it may still be on the disk, so it is only not available.
   */
  function formatChatScopeLabel(scope, meetingsById = null, tagLabelResolver = null, { isListKnown = false, isListDamaged = false } = {}) {
    const normalized = scope && typeof scope === 'object' ? scope : { type: 'all' };
    if (normalized.type === 'none') {
      return 'General chat · No recordings';
    }
    const dateSuffix = formatDateWindowSuffix(normalized);
    const tagSuffix = formatTagScopeSuffix(normalized, tagLabelResolver);
    let base = 'All recordings';
    if (normalized.type === 'selected_meetings' && Array.isArray(normalized.meetingIds)) {
      const ids = normalized.meetingIds.filter(Boolean);
      const deleted = isListKnown ? listDeletedScopeIds(normalized, meetingsById).length : 0;
      if (deleted > 0) {
        const here = new Set(ids.map(String)).size - deleted;
        base = `${here} ${here === 1 ? 'recording' : 'recordings'} · ${deleted} ${isListDamaged ? 'not available right now' : 'deleted'}`;
      } else if (ids.length === 1) {
        const lookup = meetingsById instanceof Map
          ? meetingsById.get(String(ids[0]))
          : (meetingsById && typeof meetingsById === 'object' ? meetingsById[String(ids[0])] : null);
        const title = lookup && lookup.title ? String(lookup.title).trim() : '';
        base = title ? isolateTitle(title.length > 32 ? `${title.slice(0, 31).trimEnd()}…` : title) : '1 recording';
      } else if (ids.length > 1) {
        base = `${ids.length} recordings`;
      } else {
        base = 'No recordings selected';
      }
    }
    return [base, tagSuffix, dateSuffix].filter(Boolean).join(' · ');
  }

  function buildModelMemoryPillView(modelState) {
    const status = String(modelState?.status || 'unloaded').trim().toLowerCase();
    const modelName = String(modelState?.modelName || modelState?.modelId || 'Local Model').trim();
    if (status === 'loading') {
      return {
        status: 'loading',
        label: `Loading ${modelName}…`,
        tone: 'loading',
        showUnload: false,
        busy: true,
      };
    }
    if (status === 'loaded') {
      return {
        status: 'loaded',
        label: `Loaded · ${modelName}`,
        tone: 'loaded',
        showUnload: true,
        busy: false,
      };
    }
    if (status === 'unloading') {
      return {
        status: 'unloading',
        label: 'Unloading…',
        tone: 'unloading',
        showUnload: false,
        busy: true,
      };
    }
    if (status === 'release_error') {
      return {
        status: 'release_error',
        label: 'Still unloading',
        tone: 'unloading',
        showUnload: true,
        busy: false,
      };
    }
    return {
      status: 'unloaded',
      label: 'Not loaded',
      tone: 'unloaded',
      showUnload: false,
      busy: false,
    };
  }

  function buildStarterPrompts(meetings, scope = null) {
    if (scope?.type === 'none') {
      return [
        'Help me outline an agenda for my next meeting.',
        'Draft a concise follow-up email after a project sync.',
        'Brainstorm 5 questions to ask in a technical interview.',
      ];
    }
    const scopedIds = Array.isArray(scope?.meetingIds) ? scope.meetingIds.filter(Boolean) : [];
    const list = Array.isArray(meetings) ? meetings : [];
    if (scope?.type === 'selected_meetings' && scopedIds.length === 1) {
      const target = list.find((m) => String(m?.id) === String(scopedIds[0]));
      const label = target?.title ? `"${isolateTitle(target.title.slice(0, 42))}"` : 'this recording';
      return [
        `Summarize the main points from ${label}.`,
        `What decisions, tasks, or follow-ups came up in ${label}?`,
        `What questions or issues were left open in ${label}?`,
      ];
    }
    if (list.length > 0) {
      return [
        'What key points or decisions came up in my recent recordings?',
        'List any follow-ups, tasks, or deadlines mentioned recently.',
        'What open questions or issues were raised recently?',
      ];
    }
    return [
      'Record or import audio first to ask questions here.',
    ];
  }

  function isScopeFiltered(scope) {
    if (!scope || typeof scope !== 'object' || scope.type === 'none') {
      return false;
    }
    if (scope.type === 'selected_meetings') {
      return true;
    }
    if (scope.dateFrom || scope.dateTo) {
      return true;
    }
    if (Array.isArray(scope.tags) && scope.tags.length > 0) {
      return true;
    }
    return false;
  }

  const PERIOD_MONTH = { month: 'long' };

  /** '1 to 5 December 2026' for the stored '2026-12-01 – 2026-12-05', or null when it cannot be read. */
  function formatSearchedPeriod(detectedDateFilter) {
    const readDay = (iso) => {
      const [year, month, day] = iso.split('-').map(Number);
      const date = new Date(year, month - 1, day);
      const valid = date.getFullYear() === year && date.getMonth() === month - 1 && date.getDate() === day;
      return valid ? { year, month: formatEnglishDate(date, PERIOD_MONTH), day } : null;
    };
    const parts = String(detectedDateFilter || '').split(' / ').map((part) => {
      const match = /^(\d{4}-\d{2}-\d{2})(?: – (\d{4}-\d{2}-\d{2}))?$/.exec(part.trim());
      const from = match && readDay(match[1]);
      const to = match && readDay(match[2] || match[1]);
      if (!from || !to) return null;
      const last = `${to.day} ${to.month} ${to.year}`;
      if (from.year !== to.year) return `${from.day} ${from.month} ${from.year} to ${last}`;
      if (from.month !== to.month) return `${from.day} ${from.month} to ${last}`;
      return from.day === to.day ? last : `${from.day} to ${last}`;
    });
    if (parts.includes(null)) return null;
    return parts.length === 1 ? parts[0] : `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}`;
  }

  /** The period that the question named and the search was limited to, with the way out of it. */
  function buildSearchedPeriodView(message, scope = null) {
    if (message?.role !== 'assistant' || message.chatMode === 'general' || !message.detectedDateFilter) {
      return null;
    }
    const period = formatSearchedPeriod(message.detectedDateFilter);
    let actionLabel = isScopeFiltered(scope) ? 'Search without this period' : 'Search everything';
    // General chat searches nothing.
    if (scope?.type === 'none') actionLabel = '';
    return {
      text: period ? `Searched ${period} only.` : 'Searched only the dates in your question.',
      actionLabel,
    };
  }

  /** What a question without a match searched. An older message does not know whether its scope had a filter. */
  function buildNoMatchTitle({ scopeFiltered }, searchedCount, detectedDateFilter) {
    if (searchedCount === 0) {
      if (scopeFiltered === undefined) return 'No recordings with a transcript were searched.';
      return scopeFiltered ? 'No recordings match the current filter.' : 'No transcribed recordings yet.';
    }
    if (detectedDateFilter) {
      const period = formatSearchedPeriod(detectedDateFilter) || 'the dates in your question';
      return scopeFiltered ? `Nothing found for ${period} in the current filter.` : `Nothing found for ${period}.`;
    }
    if (scopeFiltered === undefined) return 'No matching passages found.';
    return scopeFiltered
      ? 'No matching passages found in the selected recordings.'
      : 'No matching passages found in your recordings.';
  }

  /** "Read 2 of 7 recordings" when the question narrowed the search. An older answer has no total. */
  function describeSearchedRecordings(message) {
    const count = (value) => (Number.isFinite(Number(value)) ? Math.max(0, Math.floor(Number(value))) : 0);
    const searched = count(message?.searchedMeetingCount);
    const total = count(message?.scopeMeetingCount);
    if (searched > 0 && total > searched) return `Read ${searched} of ${total} recordings`;
    return `Searched ${searched} recording${searched === 1 ? '' : 's'}`;
  }

  /** The text follows the message. Only the buttons follow `scope`, the one the chat has now. */
  function buildAssistantNoticeView(message, scope = null) {
    const status = String(message?.status || '').trim();
    if (!['no_matching_excerpts', 'insufficient_evidence', 'verification_failed'].includes(status)) {
      return null;
    }

    const searchedCount = Number.isFinite(Number(message?.searchedMeetingCount))
      ? Math.max(0, Math.floor(Number(message.searchedMeetingCount)))
      : 0;
    const evidenceCount = Number.isFinite(Number(message?.evidenceCount))
      ? Math.max(0, Math.floor(Number(message.evidenceCount)))
      : 0;
    const detectedDateFilter = String(message?.detectedDateFilter || '').trim();
    const filtered = isScopeFiltered(scope);
    const hasInspectedSources = Array.isArray(message?.inspectedSources) && message.inspectedSources.length > 0;
    const searchedLabel = describeSearchedRecordings(message);
    const canAskWithoutRecordings = scope?.type !== 'none';

    if (status === 'no_matching_excerpts') {
      const actions = [];
      if (filtered && scope?.type === 'selected_meetings') {
        actions.push({ id: 'search_all', label: 'Search all recordings' });
      }
      if (filtered && (scope?.dateFrom || scope?.dateTo || (Array.isArray(scope?.tags) && scope.tags.length > 0))) {
        actions.push({ id: 'reset_filters', label: 'Reset filters' });
      }
      if (canAskWithoutRecordings) {
        actions.push({ id: 'ask_without_recordings', label: 'Ask without recordings' });
      }
      if (!filtered) {
        actions.push({ id: 'retry', label: 'Retry' });
      }
      return {
        variant: 'no_matching_excerpts',
        title: buildNoMatchTitle(message, searchedCount, detectedDateFilter),
        explanation: '',
        detail: searchedLabel,
        actions,
        showInspectedSources: false,
      };
    }

    if (status === 'verification_failed' && message.failureReason === 'length_limit') {
      return {
        variant: 'verification_failed',
        title: 'This answer reached the length limit.',
        explanation: '',
        detail: 'Ask for a shorter answer or a narrower question.',
        actions: [{ id: 'retry', label: 'Retry' }],
        showInspectedSources: hasInspectedSources,
      };
    }

    if (status === 'verification_failed') {
      const actions = [{ id: 'retry', label: 'Retry' }];
      if (filtered) {
        actions.push({ id: 'search_all', label: 'Search all recordings' });
      }
      return {
        variant: 'verification_failed',
        title: 'Couldn’t verify sources for this answer.',
        explanation: '',
        detail: 'Skipped because it couldn’t be matched to your transcripts. Try again.',
        actions,
        showInspectedSources: hasInspectedSources,
      };
    }

    // insufficient_evidence
    const messageContent = String(message?.content || '').trim();
    const title = evidenceCount > 0
      ? `Found ${evidenceCount} matching passage${evidenceCount === 1 ? '' : 's'}, but they don’t answer that question.`
      : (messageContent || 'Not enough matching information in your recordings to answer that.');
    const explanation = evidenceCount > 0 ? messageContent : '';
    const actions = [];
    if (filtered) {
      actions.push({ id: 'search_all', label: 'Search all recordings' });
    }
    if (canAskWithoutRecordings) {
      actions.push({ id: 'ask_without_recordings', label: 'Ask without recordings' });
    }
    actions.push({ id: 'retry', label: 'Retry' });
    return {
      variant: 'insufficient_evidence',
      title,
      explanation,
      detail: searchedCount > 0 ? searchedLabel : '',
      actions,
      showInspectedSources: hasInspectedSources,
    };
  }

  function formatAssistantTurnMeta(message, modelNameResolver = null) {
    if (!message || typeof message !== 'object') {
      return '';
    }
    const metaParts = [];
    const modelLabel = message.modelName
      || (message.modelId && typeof modelNameResolver === 'function' ? modelNameResolver(message.modelId) : message.modelId)
      || '';
    if (modelLabel) {
      metaParts.push(String(modelLabel).trim());
    }
    const cutPart = message.status === 'answered' && message.failureReason === 'length_limit'
      ? 'Cut off at the length limit'
      : '';
    const searchedNum = Number(message.searchedMeetingCount);
    const hasSearched = Number.isFinite(searchedNum) && searchedNum > 0;
    if (message.chatMode === 'general') {
      metaParts.push('General chat (no recordings)', cutPart);
      return metaParts.filter(Boolean).join(' · ');
    }
    if (hasSearched) {
      const evidence = Math.max(0, Math.floor(Number(message.evidenceCount) || 0));
      metaParts.push(describeSearchedRecordings(message));
      metaParts.push(`${evidence} matching passage${evidence === 1 ? '' : 's'}`);
    }
    metaParts.push(cutPart);
    return metaParts.filter(Boolean).join(' · ');
  }

  const POST_STREAM_BANNER_PHASES = new Set(['verifying', 'citation-repair', 'json-repair']);

  function shouldShowChatProgressBanner({ sendVisible, streamingDraft, progress } = {}) {
    if (!sendVisible) {
      return false;
    }
    const phase = String(progress?.phase || '').trim().toLowerCase();
    if (POST_STREAM_BANNER_PHASES.has(phase)) {
      return true;
    }
    return !streamingDraft;
  }

  function resolveNoticeActionScope(actionId, currentScope = null) {
    if (actionId === 'search_all') {
      return { type: 'all', meetingIds: [], dateFrom: null, dateTo: null, tags: [] };
    }
    if (actionId === 'ask_without_recordings') {
      return { type: 'none', meetingIds: [], dateFrom: null, dateTo: null, tags: [] };
    }
    if (actionId === 'reset_filters') {
      if (currentScope?.type === 'none') {
        return { type: 'none', meetingIds: [], dateFrom: null, dateTo: null, tags: [] };
      }
      const meetingIds = Array.isArray(currentScope?.meetingIds)
        ? currentScope.meetingIds.map((id) => String(id || '').trim()).filter(Boolean)
        : [];
      // An empty choice stays one: only "Search all recordings" widens it.
      const keepSelected = currentScope?.type === 'selected_meetings';
      return {
        type: keepSelected ? 'selected_meetings' : 'all',
        meetingIds: keepSelected ? meetingIds : [],
        dateFrom: null,
        dateTo: null,
        tags: [],
      };
    }
    return null;
  }

  const SCOPE_DATE = { month: 'short', day: 'numeric', year: 'numeric' };
  const SCOPE_DATE_THIS_YEAR = { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' };
  const SCOPE_DATE_FULL = { month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' };

  function formatScopeMeetingDate(dateString, now = Date.now()) {
    if (!dateString) {
      return '';
    }
    const date = new Date(dateString);
    if (Number.isNaN(date.getTime())) {
      return '';
    }
    const nowDate = now instanceof Date ? now : new Date(now);
    const sameYear = !Number.isNaN(nowDate.getTime()) && date.getFullYear() === nowDate.getFullYear();
    if (sameYear) {
      return formatEnglishDate(date, SCOPE_DATE_THIS_YEAR);
    }
    return formatEnglishDate(date, SCOPE_DATE);
  }

  function formatScopeMeetingDateTooltip(dateString) {
    if (!dateString) {
      return '';
    }
    const date = new Date(dateString);
    if (Number.isNaN(date.getTime())) {
      return '';
    }
    return formatEnglishDate(date, SCOPE_DATE_FULL);
  }

  function formatCitationTimestampPlain(seconds) {
    if (seconds == null || seconds === '') {
      return '';
    }
    const num = Number(seconds);
    if (!Number.isFinite(num) || num < 0) {
      return '';
    }
    const total = Math.floor(num);
    const hrs = Math.floor(total / 3600);
    const mins = Math.floor((total % 3600) / 60);
    const secs = total % 60;
    const mm = String(mins).padStart(2, '0');
    const ss = String(secs).padStart(2, '0');
    return hrs > 0 ? `${hrs}:${mm}:${ss}` : `${mm}:${ss}`;
  }

  function formatAssistantAnswerCopyText(content, citations = []) {
    const raw = String(content || '').trim();
    if (!raw) return '';
    const byId = new Map();
    for (const c of Array.isArray(citations) ? citations : []) {
      if (c && c.evidenceId) {
        const title = c.meetingTitle || 'Recording';
        const ts = formatCitationTimestampPlain(c.startSec);
        const isSummary = c.startSec == null && (
          String(c.kind || '').trim().toLowerCase() === 'summary'
          || String(c.sourceType || '').trim().toLowerCase() === 'summary'
          || /summary/i.test(String(c.passageKey || ''))
        );
        const label = ts ? `${title} · ${ts}` : (isSummary ? `${title} · Summary` : title);
        byId.set(String(c.evidenceId).toUpperCase(), `[${label}]`);
      }
    }
    return raw.replace(/\[(E\d+)\]/gi, (match, id) => byId.get(id.toUpperCase()) || match);
  }

  /**
   * The hint about languages that Main puts on an answer: a model that may be weak in other
   * languages, once in a chat, or recordings in another language than a question that found nothing.
   */
  function buildChatLanguageHintView(message) {
    const modelName = message?.modelName || 'This model';
    switch (message?.languageHint) {
      case 'model_best_in_english':
        return { hint: message.languageHint, text: `${modelName} works best in English. Answers in other languages may be less accurate or mix in English.` };
      case 'model_language_unstated':
        return { hint: message.languageHint, text: `${modelName} may give less accurate answers outside English, or mix in English.` };
      case 'recordings_in_other_language': {
        const names = (message.hintLanguages || []).map(resolveLanguageDisplayName).filter(Boolean);
        if (names.length === 0) return null;
        const asking = names.length === 1 ? names[0] : 'those languages';
        return { hint: message.languageHint, text: `These recordings are mostly in ${names.join(' and ')}. Asking in ${asking} may find more.` };
      }
      default:
        return null;
    }
  }

  /** What the app says itself when the recordings do not answer a question (citation_verifier.py), today and in old chats. */
  const APP_SAYS_NO_ANSWER = new Set([
    'Not enough matching information in the selected transcripts or summaries to answer that.',
    'I couldn\'t find enough grounded evidence in the matched local meeting transcripts or summaries to answer that confidently.',
  ]);

  /** Whether a model wrote the text of a turn. It can also explain why the recordings do not answer the question. */
  function isWrittenByAi(message) {
    if (message?.status === 'answered') return true;
    const text = String(message?.content || '').trim();
    return message?.status === 'insufficient_evidence' && Boolean(text) && !APP_SAYS_NO_ANSWER.has(text);
  }

  /** What an answer says when paragraphs were left out because no passage says them, or ''. */
  function describeLeftOutLines(message) {
    return message?.status === 'answered' && Number.isSafeInteger(message.leftOutLines) && message.leftOutLines > 0
      ? 'Part of this answer was left out because it was not found in your recordings.'
      : '';
  }

  /** 'send', 'stop' or null. Enter and a held key never stop an answer: it can belong to another chat. */
  function resolveChatSubmitAction({ trigger, repeat = false, sending = false } = {}) {
    if (sending) return trigger === 'button' ? 'stop' : null;
    return repeat ? null : 'send';
  }

  /** The toast for the result of `unload-history-qa-model`. */
  function describeModelUnload(result) {
    if (result?.unloaded) return { message: 'Model unloaded.', tone: 'success' };
    if (result?.deferred) {
      return { message: 'A summary is using this model. It will unload when the summary finishes.', tone: 'info' };
    }
    if (result?.busy) {
      return { message: 'Couldn’t unload while a summary or setup is running. Try again when it finishes.', tone: 'info' };
    }
    return { message: 'Could not unload the local model. Try again.', tone: 'error' };
  }

  /** Chat's own advice for a coded failure, or '' when the shared wording fits. */
  function describeChatFailure(errorCode, scope = null) {
    switch (errorCode) {
      case 'SUMMARY_CONTEXT_OVERFLOW':
        return scope?.type === 'none'
          ? 'This chat is too long for this model. Start a new chat, ask a shorter question, or choose another model.'
          : 'This question needs more text than this model can hold. Choose fewer recordings or a shorter date range, or start a new chat.';
      case 'SUMMARY_REQUEST_REJECTED':
        return 'The chat software couldn’t run this question. Repair this model in Settings > AI Add-ons.';
      case 'SUMMARY_SERVER_ERROR':
        return 'The model stopped with an error while answering. Ask again.';
      default:
        return '';
    }
  }

  /** Main keeps this many characters of a question, and the page refuses a longer one. */
  const MAX_QUESTION_CHARS = 2000;

  function canSendChatInput(rawValue) {
    return String(rawValue || '').trim().length > 0;
  }

  return {
    MAX_QUESTION_CHARS,
    buildAssistantNoticeView,
    buildChatLanguageHintView,
    buildModelMemoryPillView,
    buildSearchedPeriodView,
    buildStarterPrompts,
    canSendChatInput,
    describeChatFailure,
    describeLeftOutLines,
    describeModelUnload,
    filterChatThreads,
    formatAssistantAnswerCopyText,
    formatAssistantTurnMeta,
    formatChatScopeLabel,
    listDeletedScopeIds,
    formatScopeMeetingDate,
    formatScopeMeetingDateTooltip,
    groupThreadsByRecency,
    isScopeFiltered,
    isWrittenByAi,
    resolveChatSubmitAction,
    resolveNoticeActionScope,
    shouldShowChatProgressBanner,
  };
}));
