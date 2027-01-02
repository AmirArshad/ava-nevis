// Chat threads, scope, sending a question and set-up.

const CHAT_LIST_NOT_REFRESHED = 'The list of chats could not be refreshed. Open Chat again to reload it.';
const CHAT_FILE_FAULTS = {
  full: 'The disk is full. Free some space, then try again.',
  denied: 'A file could not be opened. Close other programs that may use it, then try again.',
  missing: 'A file that Chat needs was not found. Restart AvaNevis, then try again.',
};
/** What main refuses in words for a person, which stay. */
const CHAT_REFUSALS = [
  [/^A chat can use at most/],
  [/^A local Q&A response is already being generated/],
  [/^A recording used for this answer changed/],
  [/^Cannot answer questions while the app is quitting/],
  [/^Enter a question to search your recordings/],
  [/^The Chat model changed/],
  [/^Local AI setup is in progress/, 'A model is being set up. Ask again when that is done.'],
  [/^Chat on Linux needs an NVIDIA GPU/, 'Chat on Linux needs an NVIDIA GPU with a driver that supports CUDA 13.'],
];

/** Says in plain words that something in Chat failed. `fallback` is the sentence of what was tried. */
function showChatFailure(error, fallback) {
  const { message, details } = window.errorMessageHelpers.describeError(error, {
    texts: [...window.errorMessageHelpers.fileFaultTexts(CHAT_FILE_FAULTS), ...CHAT_REFUSALS], fallback,
  });
  addLog(joinErrorDetails(message, details), 'error');
  showAppToast(message, 'error', undefined, { details });
}

async function refreshChatThreadList({ selectThreadId = null } = {}) {
  if (!window.electronAPI || typeof window.electronAPI.listChatThreads !== 'function') return;
  const navigation = chatState.navigation;
  const request = ++chatState.listRequest;
  let res;
  try {
    res = await window.electronAPI.listChatThreads();
  } catch (error) {
    if (request === chatState.listRequest) {
      chatState.listFailed = true;
      renderChatThreadSidebar();
    }
    throw error;
  }
  if (request !== chatState.listRequest) return;
  chatState.listFailed = false;
  chatState.threads = Array.isArray(res && res.threads) ? res.threads : [];
  renderChatThreadSidebar();
  if (navigation !== chatState.navigation) return;
  const targetId = selectThreadId || chatState.activeThread?.id;
  if (targetId && chatState.threads.some((t) => t.id === targetId)) {
    const detail = await window.electronAPI.getChatThread(targetId);
    if (navigation !== chatState.navigation || request !== chatState.listRequest) return;
    chatState.activeThread = detail && detail.thread ? detail.thread : null;
  } else if (chatState.activeThread && !chatState.threads.some((t) => t.id === chatState.activeThread.id)) {
    chatState.activeThread = null;
  }
  renderChatThreadSidebar();
  renderChatOnboardingAndComposer();
  renderChatStream();
}

async function selectChatThread(threadId) {
  const navigation = ++chatState.navigation;
  switchChatDraft(`thread:${threadId}`);
  chatState.activeThread = null;
  renderChatThreadSidebar();
  renderChatOnboardingAndComposer();
  renderChatStream();
  try {
    const res = await window.electronAPI.getChatThread(threadId);
    if (navigation !== chatState.navigation) return;
    chatState.activeThread = res && res.thread ? res.thread : null;
    closeChatMobileSidebar();
    renderChatThreadSidebar();
    renderChatOnboardingAndComposer();
    renderChatStream();
  } catch (error) {
    if (navigation === chatState.navigation) showChatFailure(error, 'This chat could not be loaded. Try again.');
  }
}

/**
 * There is one new chat at a time, and `pendingScope` and `pendingModelId` belong to it. While it holds text or a
 * question that is being answered, New chat goes back to it as it was, so no text is out of reach and a second try
 * searches what the first one did. Only an empty one starts over with all recordings.
 */
async function startNewChatThread() {
  ++chatState.navigation;
  switchChatDraft(chatState.newDraftKey);
  chatState.activeThread = null;
  const isInUse = chatState.drafts.get(chatState.newDraftKey)?.trim()
    || (chatState.sending && chatState.sendingKey === chatState.newDraftKey);
  if (!isInUse) chatState.pendingScope = { type: 'all', meetingIds: [], dateFrom: null, dateTo: null, tags: [] };
  closeChatMobileSidebar();
  renderChatThreadSidebar();
  renderChatOnboardingAndComposer();
  renderChatStream();
  document.getElementById('chat-input')?.focus();
}

async function deleteChatThreadWithConfirm(threadId, title) {
  if (!confirm(`Delete "${title || 'New chat'}"? This cannot be undone.`)) return;
  try {
    await window.electronAPI.deleteChatThread(threadId);
    if (chatState.draftKey === `thread:${threadId}`) {
      await startNewChatThread();
    }
    chatState.drafts.delete(`thread:${threadId}`);
    await refreshChatThreadList();
  } catch (error) {
    showChatFailure(error, 'This chat could not be deleted. Try again.');
  }
}

function renderScopePopover(focusedTag) {
  const allBtn = document.getElementById('chat-scope-all-btn');
  const selBtn = document.getElementById('chat-scope-selected-btn');
  const noneBtn = document.getElementById('chat-scope-none-btn');
  const noneNote = document.getElementById('chat-scope-none-note');
  const selPanel = document.getElementById('chat-scope-selected-panel');
  const tagsSection = document.getElementById('chat-scope-tags-section');
  const datesRow = document.getElementById('chat-scope-dates-row');
  const listEl = document.getElementById('chat-scope-meetings-list');
  const tagsRow = document.getElementById('chat-scope-tags-row');
  const tagsToggleBtn = document.getElementById('chat-scope-tags-toggle-btn');
  const fromEl = document.getElementById('chat-scope-date-from');
  const toEl = document.getElementById('chat-scope-date-to');
  const draft = chatState.scopeDraft || getCurrentChatScope();
  const isNone = draft.type === 'none';

  for (const [button, type] of [[allBtn, 'all'], [selBtn, 'selected_meetings'], [noneBtn, 'none']]) {
    button?.classList.toggle('is-selected', draft.type === type);
    button?.setAttribute('aria-pressed', String(draft.type === type));
  }
  if (noneNote) noneNote.hidden = !isNone;
  if (selPanel) selPanel.hidden = draft.type !== 'selected_meetings';
  if (tagsSection) tagsSection.hidden = isNone;
  if (datesRow) datesRow.hidden = isNone;
  if (fromEl) fromEl.value = draft.dateFrom ? String(draft.dateFrom).slice(0, 10) : '';
  if (toEl) toEl.value = draft.dateTo ? String(draft.dateTo).slice(0, 10) : '';

  if (tagsRow) {
    if (focusedTag === undefined && tagsRow.contains(document.activeElement)) {
      focusedTag = document.activeElement.dataset.tag;
    }
    clearElement(tagsRow);
    const usedEntries = getUsedRecordingTags(meetings);
    const usedSlugs = new Set(usedEntries.map((entry) => entry.slug));
    const selectedTags = new Set(
      (Array.isArray(draft.tags) ? draft.tags : [])
        .map((t) => normalizeTag(t))
        .filter(Boolean),
    );
    const showAll = usedEntries.length === 0 || chatState.showAllScopeTags;
    const entriesToShow = showAll
      ? RECORDING_TAGS
      : RECORDING_TAGS.filter((entry) => usedSlugs.has(entry.slug) || selectedTags.has(entry.slug));

    if (tagsToggleBtn) {
      tagsToggleBtn.hidden = usedEntries.length === 0 || usedEntries.length >= RECORDING_TAGS.length;
      tagsToggleBtn.textContent = chatState.showAllScopeTags ? 'Used tags' : 'All 11 types';
    }

    let focusTarget = tagsToggleBtn;
    for (const entry of entriesToShow) {
      const selected = selectedTags.has(entry.slug);
      const pill = document.createElement('button');
      pill.type = 'button';
      pill.className = 'chat-scope-tag-pill';
      pill.dataset.tag = entry.slug;
      pill.setAttribute('aria-pressed', String(selected));
      if (selected) {
        pill.classList.add('is-selected');
      }

      const dot = document.createElement('span');
      dot.className = 'recording-tag-dot';
      dot.setAttribute('aria-hidden', 'true');
      pill.appendChild(dot);
      pill.appendChild(document.createTextNode(entry.shortLabel || entry.label));

      pill.addEventListener('click', () => {
        if (!chatState.scopeDraft) {
          chatState.scopeDraft = {
            type: draft.type === 'selected_meetings' ? 'selected_meetings' : 'all',
            meetingIds: Array.isArray(draft.meetingIds) ? [...draft.meetingIds] : [],
            dateFrom: draft.dateFrom || null,
            dateTo: draft.dateTo || null,
            tags: [...selectedTags],
          };
        }
        const nextSet = new Set(
          (Array.isArray(chatState.scopeDraft.tags) ? chatState.scopeDraft.tags : [])
            .map((t) => normalizeTag(t))
            .filter(Boolean),
        );
        if (nextSet.has(entry.slug)) {
          nextSet.delete(entry.slug);
        } else {
          nextSet.add(entry.slug);
        }
        chatState.scopeDraft.tags = [...nextSet];
        renderScopePopover(entry.slug);
      });

      tagsRow.appendChild(pill);
      if (focusedTag === entry.slug) focusTarget = pill;
    }
    if (focusedTag !== undefined) focusTarget?.focus({ preventScroll: true });
  }

  if (listEl) renderScopeRecordings(listEl, draft);
  placeChatScopePopover();
}

/** What a recording that is not in the list is called: the title that Recently Deleted still has, else a number of its own. */
function describeDeletedScopeRecording(id) {
  const { reply } = recentlyDeleted;
  const entry = window.recentlyDeletedHelpers.isList(reply) ? reply.entries.find((item) => String(item.recordingId) === id) : null;
  const title = String(entry?.title || '').trim();
  if (title) return { title, button: `Remove "${title}" from chat`, isTitleKnown: true };
  const numbers = chatState.scopeDeletedNumbers;
  if (!numbers.has(id)) numbers.set(id, numbers.size + 1);
  if (chatState.recordingsDamaged) return { title: `Recording ${numbers.get(id)}` };
  return { title: `Deleted recording ${numbers.get(id)}`, button: `Remove deleted recording ${numbers.get(id)} from chat`, isTitleKnown: false };
}

function createDeletedScopeRow(id) {
  const { title, button, isTitleKnown } = describeDeletedScopeRecording(id);
  const row = document.createElement('div');
  row.className = 'chat-scope-meeting-option is-deleted';
  const name = document.createElement('span');
  name.className = 'chat-scope-meeting-title';
  name.setAttribute('dir', 'auto');
  name.textContent = title;
  name.title = title;
  row.append(name);
  if (isTitleKnown || chatState.recordingsDamaged) {
    const state = document.createElement('span');
    state.className = 'chat-scope-meeting-date';
    state.textContent = chatState.recordingsDamaged ? 'Not available right now' : 'Deleted';
    row.append(state);
  }
  // It may come back with the list, so nothing offers to take it out.
  if (chatState.recordingsDamaged) return row;
  const remove = document.createElement('button');
  remove.type = 'button';
  remove.className = 'btn btn-secondary btn-small chat-scope-remove-btn';
  remove.textContent = 'Remove';
  remove.setAttribute('aria-label', button);
  remove.dataset.meetingId = id;
  remove.addEventListener('click', () => removeDeletedScopeRecording(id));
  row.append(remove);
  return row;
}

/** Takes a deleted recording out of the open choice. "Apply scope" saves it, as every other change there. */
function removeDeletedScopeRecording(id) {
  if (!chatState.scopeDraft) return;
  const listEl = document.getElementById('chat-scope-meetings-list');
  const buttons = () => listEl.querySelectorAll('.chat-scope-remove-btn');
  const index = listDeletedScopeIds(chatState.scopeDraft, getMeetingsMapById()).indexOf(id);
  chatState.scopeDraft.meetingIds = chatState.scopeDraft.meetingIds.filter((item) => String(item) !== id);
  renderScopePopover();
  const left = buttons();
  (left[index] || left[index - 1] || document.getElementById('chat-scope-meeting-filter'))?.focus();
  const live = document.querySelector('#chat-scope-popover .chat-scope-live');
  if (live) live.textContent = 'Removed from selection';
}

/** The recordings to choose from. Chosen ones that are not in the list stand first, also during a search. */
function renderScopeRecordings(listEl, draft) {
  const popover = document.getElementById('chat-scope-popover');
  let live = popover?.querySelector('.chat-scope-live');
  if (popover && !live) {
    live = document.createElement('p');
    live.className = 'sr-only chat-scope-live';
    live.setAttribute('role', 'status');
    popover.append(live);
  }
  if (live) live.textContent = '';
  const focusedId = listEl.contains(document.activeElement) ? document.activeElement.dataset.meetingId : undefined;
  const { scrollTop } = listEl;
  clearElement(listEl);
  const deletedIds = chatState.recordingsKnown ? listDeletedScopeIds(draft, getMeetingsMapById()) : [];
  listEl.append(...deletedIds.map(createDeletedScopeRow));
  const filterTerm = chatState.scopeFilter.trim().toLowerCase();
  const visible = filterTerm
    ? meetings.filter((m) => String(m.title || '').toLowerCase().includes(filterTerm))
    : meetings;
  if (!visible.length) {
    const note = document.createElement('p');
    note.className = 'placeholder';
    note.textContent = 'No matching recordings';
    listEl.append(note);
  }
  const selectedSet = new Set(Array.isArray(draft.meetingIds) ? draft.meetingIds.map(String) : []);
  listEl.append(...visible.map((m) => createScopeRecordingRow(m, selectedSet.has(String(m.id)))));
  if (focusedId === undefined) return;
  // The row with the keyboard was drawn again, also when its recording was deleted or restored meanwhile.
  const same = [...listEl.querySelectorAll('input, button')].find((control) => control.dataset.meetingId === focusedId);
  (same || document.getElementById('chat-scope-meeting-filter'))?.focus({ preventScroll: true });
  listEl.scrollTop = scrollTop;
}

/** One recording of the library with its tick box. */
function createScopeRecordingRow(m, isChosen) {
  const label = document.createElement('label');
  label.className = 'chat-scope-meeting-option';
  const cb = document.createElement('input');
  cb.type = 'checkbox';
  cb.checked = isChosen;
  cb.dataset.meetingId = String(m.id);
  cb.addEventListener('change', () => {
    const nextIds = new Set(Array.isArray(chatState.scopeDraft.meetingIds) ? chatState.scopeDraft.meetingIds : []);
    if (cb.checked) nextIds.add(String(m.id));
    else nextIds.delete(String(m.id));
    chatState.scopeDraft.meetingIds = [...nextIds];
  });
  const titleText = m.title || 'Untitled recording';
  const span = document.createElement('span');
  span.className = 'chat-scope-meeting-title';
  span.setAttribute('dir', 'auto');
  span.textContent = titleText;
  span.title = titleText;
  label.append(cb, span);
  const shortDate = formatScopeMeetingDate(m.date);
  if (shortDate) {
    const dateEl = document.createElement('span');
    dateEl.className = 'chat-scope-meeting-date';
    dateEl.textContent = shortDate;
    const fullDate = formatScopeMeetingDateTooltip(m.date);
    if (fullDate) {
      dateEl.title = fullDate;
    }
    label.appendChild(dateEl);
  }
  return label;
}

/**
 * After the list of recordings was read, or could not be. Chat is only drawn again when recordings came or went,
 * so a chosen one is called deleted, and one that is restored counts again. "Needs attention" says whether the list
 * is damaged. Until its first answer nothing is called deleted.
 */
function noteRecordingsForChat(isRead = chatState.recordingsRead) {
  chatState.recordingsRead = isRead;
  const { request, reply } = historyAttention;
  const isKnown = isRead && (request === 0 || reply !== null);
  const isDamaged = Boolean(reply?.damagedList?.current);
  const key = isKnown ? meetings.map((meeting) => meeting.id).join('\n') : '';
  if (chatState.recordingsKnown === isKnown && chatState.recordingsDamaged === isDamaged && chatState.recordingsKey === key) return;
  chatState.recordingsKnown = isKnown;
  chatState.recordingsDamaged = isDamaged;
  chatState.recordingsKey = key;
  renderChatThreadSidebar();
  renderChatOnboardingAndComposer();
  if (chatState.popoverOpen) renderScopePopover();
}

async function applyChatScope(nextScope) {
  if (chatState.sending || chatState.scopeUpdatePending || chatThreadDetailPending()) return false;

  const navigation = chatState.navigation;
  toggleChatScopePopover(false);
  if (!chatState.activeThread) {
    chatState.pendingScope = nextScope;
    renderChatOnboardingAndComposer();
    renderChatStream();
    return true;
  }

  chatState.scopeUpdatePending = true;
  renderChatOnboardingAndComposer();
  renderChatStream();
  try {
    const { thread } = await window.electronAPI.updateChatThreadScope(chatState.activeThread.id, nextScope);
    if (navigation === chatState.navigation) chatState.activeThread = thread;
    try {
      await refreshChatThreadList();
    } catch (error) {
      showChatFailure(error, CHAT_LIST_NOT_REFRESHED);
    }
    return navigation === chatState.navigation;
  } catch (error) {
    if (navigation === chatState.navigation) showChatFailure(error, 'Couldn’t update which recordings this chat searches. Try again.');
    return false;
  } finally {
    chatState.scopeUpdatePending = false;
    renderChatOnboardingAndComposer();
    renderChatStream();
  }
}

/** Over the box of the question, where it also stays when the page scrolls or its content gets higher. */
function placeChatScopePopover() {
  if (!chatState.popoverOpen) return;
  placeAtAnchor(document.getElementById('chat-scope-popover'), document.getElementById('chat-composer-dock'), { align: 'start', gap: 10 });
}

function toggleChatScopePopover(forceOpen = null) {
  const popover = document.getElementById('chat-scope-popover');
  const btn = document.getElementById('chat-scope-btn');
  if (!popover || !btn) return;
  const open = forceOpen !== null ? forceOpen : !chatState.popoverOpen;
  if (open && typeof isChatModelEligible === 'function' && !isChatModelEligible()) {
    return;
  }
  chatState.popoverOpen = open;
  if (!open) popover.hidePopover?.();
  popover.hidden = !open;
  if (open) popover.showPopover?.();
  btn.setAttribute('aria-expanded', String(open));
  if (open) {
    const cur = getCurrentChatScope();
    const curType = cur.type === 'selected_meetings'
      ? 'selected_meetings'
      : (cur.type === 'none' ? 'none' : 'all');
    chatState.showAllScopeTags = false;
    chatState.scopeDeletedNumbers.clear();
    chatState.scopeDraft = curType === 'none'
      ? { type: 'none', meetingIds: [], dateFrom: null, dateTo: null, tags: [] }
      : {
        type: curType,
        meetingIds: Array.isArray(cur.meetingIds) ? [...cur.meetingIds] : [],
        dateFrom: cur.dateFrom || null,
        dateTo: cur.dateTo || null,
        tags: Array.isArray(cur.tags) ? [...cur.tags] : [],
      };
    renderScopePopover();
    const chosen = { all: 'chat-scope-all-btn', selected_meetings: 'chat-scope-selected-btn', none: 'chat-scope-none-btn' }[curType];
    document.getElementById(chosen)?.focus();
  }
}

let chatMobileDrawerOpener = null;
let chatMobileDrawerAnimTimer = null;

function openChatMobileSidebar(opener = null) {
  const tab = document.getElementById('chat-tab');
  const scrim = document.getElementById('chat-sidebar-scrim');
  const main = tab?.querySelector('.chat-main');
  const sidebar = document.getElementById('chat-sidebar');
  if (!tab) return;
  toggleChatScopePopover(false);
  chatMobileDrawerOpener = opener || document.activeElement || document.getElementById('chat-sidebar-open-btn');
  if (chatMobileDrawerAnimTimer) {
    clearTimeout(chatMobileDrawerAnimTimer);
    chatMobileDrawerAnimTimer = null;
  }
  tab.classList.add('is-sidebar-drawer-animating');
  tab.classList.add('is-sidebar-drawer-open');
  if (scrim) scrim.hidden = false;
  if (main) main.inert = true;
  chatMobileDrawerAnimTimer = setTimeout(() => {
    chatMobileDrawerAnimTimer = null;
    tab.classList.remove('is-sidebar-drawer-animating');
  }, 180);
  const firstFocusable = sidebar?.querySelector('button:not([disabled]):not([hidden]), input:not([disabled]):not([hidden])');
  firstFocusable?.focus();
}

function closeChatMobileSidebar({ restoreFocus = false, animate = true } = {}) {
  const tab = document.getElementById('chat-tab');
  const scrim = document.getElementById('chat-sidebar-scrim');
  const main = tab?.querySelector('.chat-main');
  if (!tab) return;
  const wasOpen = tab.classList.contains('is-sidebar-drawer-open');
  if (chatMobileDrawerAnimTimer) {
    clearTimeout(chatMobileDrawerAnimTimer);
    chatMobileDrawerAnimTimer = null;
  }
  if (animate && wasOpen) {
    tab.classList.add('is-sidebar-drawer-animating');
    chatMobileDrawerAnimTimer = setTimeout(() => {
      chatMobileDrawerAnimTimer = null;
      tab.classList.remove('is-sidebar-drawer-animating');
    }, 180);
  } else {
    tab.classList.remove('is-sidebar-drawer-animating');
  }
  tab.classList.remove('is-sidebar-drawer-open');
  if (scrim) scrim.hidden = true;
  if (main) main.inert = false;
  // The closed list cannot hold the focus.
  if (document.getElementById('chat-sidebar')?.contains(document.activeElement)) restoreFocus = true;
  const openerTarget = chatMobileDrawerOpener;
  chatMobileDrawerOpener = null;
  if (restoreFocus && wasOpen) {
    const target = openerTarget?.isConnected
      ? openerTarget
      : document.getElementById('chat-sidebar-open-btn');
    target?.focus();
  }
}

/** False while the person uses another field, such as the search of the chat list. */
function isChatKeyboardFree() {
  const active = document.activeElement;
  return !active || active === document.body || Boolean(document.getElementById('chat-composer-dock')?.contains(active));
}

async function sendChatQuestionText(rawQuestion, { overrideScope = null, restoreInputOnError = false, ignorePeriod = false } = {}) {
  if (chatState.sending || chatState.scopeUpdatePending || chatThreadDetailPending()) {
    return;
  }
  const question = String(rawQuestion || '').trim();
  if (!question) {
    return;
  }

  const input = document.getElementById('chat-input');
  const navigation = chatState.navigation;
  const originKey = chatState.draftKey;
  const originThreadId = chatState.activeThread?.id || null;
  const library = summaryLibrary();
  const newThreadOverride = chatState.activeThread ? null : chatState.pendingModelId;
  const effectiveModelId = (chatState.activeThread ? chatState.activeThread.modelId : newThreadOverride) || library?.defaultModelId;
  if (library ? !usableSummaryModels(library).some((model) => model.modelId === effectiveModelId) : (chatState.eligibility && chatState.eligibility.eligible === false)) {
    if (restoreInputOnError && input) {
      const currentDraft = chatState.draftKey === originKey ? input.value : (chatState.drafts.get(originKey) || '');
      const restored = currentDraft ? `${question}\n${currentDraft}` : question;
      chatState.drafts.set(originKey, restored);
      if (chatState.draftKey === originKey) {
        input.value = restored;
        if (typeof autoResizeChatInput === 'function') autoResizeChatInput();
      }
    }
    return;
  }

  const scope = overrideScope || getCurrentChatScope();
  chatState.sending = true;
  chatState.sendingKey = originKey;
  chatState.followsEnd = true;
  chatState.optimisticQuestion = question;
  chatState.streamingDraft = '';
  sayInChat('');
  let answered = null;
  chatState.progress = scope.type === 'none'
    ? { phase: 'generating', message: 'Thinking on this computer…' }
    : { phase: 'retrieving', message: 'Searching your transcripts…' };
  renderChatOnboardingAndComposer();
  renderChatStream();

  lastHistoryQaErrorEvent = null;
  try {
    const res = await window.electronAPI.askHistory({
      threadId: originThreadId,
      question,
      scope,
      ...(ignorePeriod ? { ignorePeriod } : {}),
      ...(effectiveModelId ? { modelId: effectiveModelId } : {}),
      ...(!originThreadId && newThreadOverride ? { threadModelId: newThreadOverride } : {}),
    });
    if (res && res.thread) {
      // The person may have opened another chat and come back meanwhile, so the chat counts, not the steps.
      const stillOpen = chatState.draftKey === originKey;
      const threadKey = `thread:${res.thread.id}`;
      if (originKey !== threadKey) {
        const draft = chatState.draftKey === originKey && input ? input.value : chatState.drafts.get(originKey);
        if (draft) chatState.drafts.set(threadKey, draft);
        if (stillOpen) chatState.draftKey = threadKey;
        if (chatState.newDraftKey === originKey) {
          chatState.newDraftKey = `new:${++chatState.nextDraft}`;
          chatState.pendingModelId = null;
        }
      }
      if (stillOpen) chatState.activeThread = res.thread;
      answered = { threadKey, message: res.thread.messages?.at(-1) };
    }
    chatState.optimisticQuestion = null;
    chatState.streamingDraft = '';
    try {
      await refreshChatThreadList();
    } catch (error) {
      showChatFailure(error, CHAT_LIST_NOT_REFRESHED);
    }
  } catch (error) {
    chatState.optimisticQuestion = null;
    chatState.streamingDraft = '';
    if (restoreInputOnError && input) {
      const currentDraft = chatState.draftKey === originKey ? input.value : (chatState.drafts.get(originKey) || '');
      const restored = currentDraft ? `${question}\n${currentDraft}` : question;
      chatState.drafts.set(originKey, restored);
      if (chatState.draftKey === originKey) {
        input.value = restored;
        autoResizeChatInput();
      }
    }
    const isCancelled = error && (error.code === 'HISTORY_QA_CANCELLED' || /stopped|cancell?ed/i.test(error.message || ''));
    const qaErrorEvent = lastHistoryQaErrorEvent;
    lastHistoryQaErrorEvent = null;
    if (isCancelled) {
      showAppToast('Answer stopped.', 'info');
    } else {
      const failureView = formatSummaryFailureView({
        errorCode: qaErrorEvent?.errorCode || error?.code,
        errorDetails: qaErrorEvent?.errorDetails || error?.details,
      });
      if (failureView.coded) {
        // The shared wording of most codes is about a summary of a recording, so Chat has its own.
        const message = describeChatFailure(failureView.code, scope) || failureView.message;
        showAppToast(message, 'error', undefined, { details: failureView.detailsLine });
      } else {
        showChatFailure(error, 'Couldn’t generate a response. Try asking again.');
      }
      if (failureView.code === 'SUMMARY_RUNTIME_REPAIR_REQUIRED') {
        void refreshChatEligibility();
      }
    }
  } finally {
    lastHistoryQaErrorEvent = null;
    chatState.sending = false;
    chatState.sendingKey = null;
    chatState.streamingDraft = '';
    chatState.progress = null;
    renderChatOnboardingAndComposer();
    renderChatStream();
    if (navigation === chatState.navigation && input && isChatKeyboardFree()) input.focus();
    // After the focus, which would cut off what is being read.
    if (answered?.threadKey === chatState.draftKey) announceChatAnswer(answered.message);
  }
}

async function stopChatAnswer() {
  try {
    await window.electronAPI.cancelHistoryQa();
  } catch (_error) {
    // Ignore cancel errors.
  }
}

async function sendCurrentChatQuestion() {
  if (chatState.sending || chatState.scopeUpdatePending || chatThreadDetailPending()) return;
  const input = document.getElementById('chat-input');
  if (!input || input.disabled || (typeof isChatModelEligible === 'function' && !isChatModelEligible())) return;
  const question = input.value.trim();
  if (!question) {
    return;
  }

  // Text that a failed question gives back can make the field longer than typing can.
  if (question.length > MAX_QUESTION_CHARS) {
    const count = (value) => value.toLocaleString('en-US');
    showAppToast(`Questions can be up to ${count(MAX_QUESTION_CHARS)} characters (yours is ${count(question.length)}). Shorten it and try again.`, 'error');
    return;
  }

  const originKey = chatState.draftKey;
  input.value = '';
  chatState.drafts.set(originKey, '');
  autoResizeChatInput();
  await sendChatQuestionText(question, { restoreInputOnError: true });
}

async function openHistoryMeetingInChat(meetingId) {
  const targetId = String(meetingId || '').trim();
  if (!targetId) return;
  const meeting = meetings.find((m) => String(m.id) === targetId);
  const scope = { type: 'selected_meetings', meetingIds: [targetId], dateFrom: null, dateTo: null, tags: [] };

  activateTab('chat');
  try {
    await showChatForMeeting(targetId, meeting, scope);
  } catch (error) {
    console.warn('Ask in Chat failed:', error);
    showAppToast('Could not open this recording in Chat. Try again.', 'error');
  }
}

async function showChatForMeeting(targetId, meeting, scope) {
  const navigation = ++chatState.navigation;
  await initChatTab();
  if (navigation !== chatState.navigation) return;
  // Chat cannot run on this hardware: its empty state says why, so do not add a chat nobody can use.
  if (
    chatState.eligibility?.eligible === false
    && typeof isSummaryHardwareEligible === 'function'
    && !isSummaryHardwareEligible(getSummaryHardwareContext())
  ) return;

  // Reuse an empty thread already scoped solely to this meeting if present, else create one.
  const reusable = chatState.threads.find((t) => (
    t.messageCount === 0
    && t.scope?.type === 'selected_meetings'
    && Array.isArray(t.scope.meetingIds)
    && t.scope.meetingIds.length === 1
    && String(t.scope.meetingIds[0]) === targetId
    && (!Array.isArray(t.scope?.tags) || t.scope.tags.length === 0)
  ));

  if (reusable) {
    await selectChatThread(reusable.id);
  } else {
    const title = meeting?.title ? `Ask: ${meeting.title.slice(0, 60)}` : 'New chat';
    const created = await window.electronAPI.createChatThread({ title, scope });
    if (navigation !== chatState.navigation) { void refreshChatThreadList(); return; }
    if (!created?.thread) throw new Error('No chat was created.');
    switchChatDraft(`thread:${created.thread.id}`);
    chatState.activeThread = created.thread;
    await refreshChatThreadList({ selectThreadId: created.thread.id });
  }
  closeChatMobileSidebar({ restoreFocus: false, animate: false });
  document.getElementById('chat-input')?.focus();
}

async function initChatTab() {
  if (!window.electronAPI || typeof window.electronAPI.getHistoryQaEligibility !== 'function') {
    return;
  }
  try {
    if (typeof summaryLibrary === 'function' && !summaryLibrary() && typeof refreshHomeAiAddonPrompt === 'function') {
      await refreshHomeAiAddonPrompt();
      if (typeof openOnboardingWizardAfterDeviceCheck === 'function') {
        void openOnboardingWizardAfterDeviceCheck();
      }
    }
    const [elig, mState] = await Promise.all([
      window.electronAPI.getHistoryQaEligibility(),
      window.electronAPI.getHistoryQaModelState(),
    ]);
    chatState.eligibility = elig;
    if (mState) {
      chatState.modelState = mState;
    }
  } catch (error) {
    console.warn('Could not refresh Chat eligibility/model state:', error);
  }
  renderChatModelPill();
  await refreshChatThreadList({
    selectThreadId: chatState.activeThread ? chatState.activeThread.id : undefined,
  });
}

function setupChatWorkspace() {
  if (chatState.listenersBound) {
    return;
  }
  chatState.listenersBound = true;

  setupChatAnnouncer();
  listenForChatModelEvents();
  document.getElementById('chat-stream-scroll')?.addEventListener('scroll', noteChatScrollPosition, { passive: true });
  setupChatSidebarListeners();
  setupChatComposerListeners();
  setupChatScopeListeners();
}

function listenForChatModelEvents() {
  if (window.electronAPI && typeof window.electronAPI.onHistoryQaModelState === 'function') {
    registerCleanup(window.electronAPI.onHistoryQaModelState((state) => {
      if (state) {
        const prevStatus = chatState.modelState?.status;
        const unloadedFromResident = (prevStatus === 'loaded' || prevStatus === 'unloading' || prevStatus === 'release_error')
          && state.status === 'unloaded';
        chatState.modelState = state;
        if (unloadedFromResident) onSummaryModelUnloaded();
        renderChatModelPill();
        if (unloadedFromResident) {
          void refreshAiAddonSettings();
        } else {
          renderSummaryModelLibrary(summaryLibrary());
        }
        if (chatState.sending && state.status === 'unloading') {
          chatState.progress = { phase: 'releasing', message: `Unloading ${state.modelName || 'model'}…` };
          syncChatProgressBanner();
        }
      }
    }));
  }

  if (window.electronAPI && typeof window.electronAPI.onHistoryQaProgress === 'function') {
    registerCleanup(window.electronAPI.onHistoryQaProgress((progress) => {
      if (!progress || !chatState.sending) {
        return;
      }
      // One question runs at a time, so this is its failure, also while another chat is open.
      if (progress.phase === 'error') {
        if (progress.errorCode) {
          lastHistoryQaErrorEvent = {
            errorCode: progress.errorCode,
            errorDetails: progress.errorDetails || null,
          };
        }
        // Its text is raw. The answer of the question tells the failure.
        return;
      }
      if (progress.threadId && chatState.activeThread?.id && progress.threadId !== chatState.activeThread.id) {
        return;
      }
      const selectedId = (chatState.activeThread ? chatState.activeThread.modelId : chatState.pendingModelId) || summaryLibrary()?.defaultModelId;
      chatState.progress = progress.phase === 'loading_model'
        ? { ...progress, message: `Loading ${summaryModelName(selectedId)}…` }
        : progress.phase === 'queued' ? { ...progress, message: 'Waiting for current work…' } : progress;
      if (typeof progress.draftMarkdown === 'string' && progress.draftMarkdown) {
        const hadDraft = Boolean(chatState.streamingDraft);
        chatState.streamingDraft = progress.draftMarkdown;
        if (!chatSendVisible()) {
          return;
        }
        if (!hadDraft) {
          renderChatStream();
        } else {
          const draftEl = document.getElementById('chat-streaming-draft-body');
          if (draftEl) {
            renderChatMarkdown(draftEl, chatState.streamingDraft);
            syncChatProgressBanner();
            const scrollContainer = document.getElementById('chat-stream-scroll');
            if (scrollContainer && chatState.followsEnd) {
              scrollContainer.scrollTop = scrollContainer.scrollHeight;
            }
          } else {
            renderChatStream();
          }
        }
      } else if (chatSendVisible()) {
        syncChatProgressBanner();
      }
    }));
  }
}

function setupChatSidebarListeners() {
  document.getElementById('chat-new-thread-btn')?.addEventListener('click', () => {
    void startNewChatThread();
  });

  document.getElementById('chat-sidebar-toggle')?.addEventListener('click', () => {
    const tab = document.getElementById('chat-tab');
    if (!tab) return;
    if (window.innerWidth <= 900) {
      closeChatMobileSidebar({ restoreFocus: true });
    } else {
      tab.classList.toggle('is-sidebar-collapsed', true);
      document.getElementById('chat-sidebar-open-btn')?.focus();
    }
  });

  document.getElementById('chat-sidebar-open-btn')?.addEventListener('click', (event) => {
    const tab = document.getElementById('chat-tab');
    if (!tab) return;
    if (window.innerWidth <= 900) {
      if (tab.classList.contains('is-sidebar-drawer-open')) {
        closeChatMobileSidebar({ restoreFocus: true });
      } else {
        openChatMobileSidebar(event.currentTarget);
      }
    } else {
      tab.classList.remove('is-sidebar-collapsed');
      document.getElementById('chat-sidebar-toggle')?.focus();
    }
  });

  document.getElementById('chat-sidebar-scrim')?.addEventListener('click', () => {
    closeChatMobileSidebar({ restoreFocus: true });
  });

  document.addEventListener('keydown', (event) => {
    const tab = document.getElementById('chat-tab');
    if (!tab || !tab.classList.contains('active') || !tab.classList.contains('is-sidebar-drawer-open')) return;
    if (document.querySelector('.modal-overlay:not(.hidden)')) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      closeChatMobileSidebar({ restoreFocus: true });
      return;
    }
    if (event.key !== 'Tab') return;
    const sidebar = document.getElementById('chat-sidebar');
    if (!sidebar) return;
    const focusables = [...sidebar.querySelectorAll('button, input, select, textarea, [tabindex]:not([tabindex="-1"])')]
      .filter((el) => !el.disabled && !el.hidden && el.getClientRects().length);
    if (!focusables.length) return;
    const index = focusables.indexOf(document.activeElement);
    if (event.shiftKey && index <= 0) {
      event.preventDefault();
      focusables[focusables.length - 1].focus();
    } else if (!event.shiftKey && (index === focusables.length - 1 || index < 0)) {
      event.preventDefault();
      focusables[0].focus();
    }
  });

  if (typeof window.matchMedia === 'function') {
    const chatNarrowMq = window.matchMedia('(max-width: 900px)');
    const onChatBreakpointChange = (e) => {
      if (!e.matches) {
        closeChatMobileSidebar({ restoreFocus: false, animate: false });
      }
    };
    if (typeof chatNarrowMq.addEventListener === 'function') {
      chatNarrowMq.addEventListener('change', onChatBreakpointChange);
    }
  }

  document.getElementById('chat-thread-search')?.addEventListener('input', (e) => {
    chatState.threadFilter = e.target.value || '';
    renderChatThreadSidebar();
  });
}

function setupChatComposerListeners() {
  document.getElementById('chat-unload-model-btn')?.addEventListener('click', async () => {
    try {
      const needsRefresh = await unloadSummaryModelFromUi();
      if (needsRefresh) {
        renderChatModelPill();
        void refreshAiAddonSettings();
      }
    } catch (error) {
      showChatFailure(error, 'The model could not be unloaded. Try again, or restart AvaNevis.');
    }
  });

  document.getElementById('chat-open-ai-settings-btn')?.addEventListener('click', () => {
    openSettingsAtSummaryAddon();
  });

  document.getElementById('chat-search-history-btn')?.addEventListener('click', () => {
    activateTab('history');
    document.getElementById('meeting-search')?.focus();
  });

  document.getElementById('chat-onboarding-dismiss-btn')?.addEventListener('click', () => {
    dismissSummarySetupPrompts();
  });

  document.getElementById('ask-meeting-in-chat-btn')?.addEventListener('click', () => {
    if (currentMeetingId) {
      void openHistoryMeetingInChat(currentMeetingId);
    }
  });

  const chatInput = document.getElementById('chat-input');
  if (chatInput) {
    chatInput.maxLength = MAX_QUESTION_CHARS;
    chatInput.addEventListener('input', () => {
      autoResizeChatInput();
      renderChatOnboardingAndComposer();
    });
    chatInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229) {
        e.preventDefault();
        if (resolveChatSubmitAction({ trigger: 'enter', repeat: e.repeat, sending: chatState.sending }) === 'send') {
          void sendCurrentChatQuestion();
        }
      }
    });
  }

  const chatSendBtn = document.getElementById('chat-send-btn');
  chatSendBtn?.addEventListener('click', () => {
    const action = resolveChatSubmitAction({ trigger: 'button', sending: chatState.sending });
    void (action === 'stop' ? stopChatAnswer() : sendCurrentChatQuestion());
  });
  // A held Enter clicks a focused button again and again, so the key that sent would also stop.
  chatSendBtn?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && e.repeat) e.preventDefault();
  });
}

function setupChatScopeListeners() {
  document.getElementById('chat-scope-btn')?.addEventListener('click', () => {
    toggleChatScopePopover();
  });

  document.getElementById('chat-scope-all-btn')?.addEventListener('click', () => {
    if (!chatState.scopeDraft) return;
    chatState.scopeDraft.type = 'all';
    chatState.scopeDraft.meetingIds = [];
    renderScopePopover();
  });

  document.getElementById('chat-scope-selected-btn')?.addEventListener('click', () => {
    if (!chatState.scopeDraft) return;
    chatState.scopeDraft.type = 'selected_meetings';
    renderScopePopover();
  });

  document.getElementById('chat-scope-none-btn')?.addEventListener('click', () => {
    if (!chatState.scopeDraft) return;
    chatState.scopeDraft = { type: 'none', meetingIds: [], dateFrom: null, dateTo: null, tags: [] };
    renderScopePopover();
  });

  document.getElementById('chat-scope-meeting-filter')?.addEventListener('input', (e) => {
    chatState.scopeFilter = e.target.value || '';
    renderScopePopover();
  });

  for (const [id, field] of [['chat-scope-date-from', 'dateFrom'], ['chat-scope-date-to', 'dateTo']]) {
    const input = document.getElementById(id);
    const syncDraft = () => { if (chatState.scopeDraft) chatState.scopeDraft[field] = input.value || null; };
    input?.addEventListener('input', syncDraft);
    input?.addEventListener('change', syncDraft);
  }

  document.getElementById('chat-scope-tags-toggle-btn')?.addEventListener('click', () => {
    chatState.showAllScopeTags = !chatState.showAllScopeTags;
    renderScopePopover();
  });

  document.getElementById('chat-scope-clear-btn')?.addEventListener('click', () => {
    chatState.scopeDraft = resolveNoticeActionScope('reset_filters', chatState.scopeDraft);
    chatState.scopeFilter = '';
    chatState.showAllScopeTags = false;
    const filterEl = document.getElementById('chat-scope-meeting-filter');
    if (filterEl) filterEl.value = '';
    renderScopePopover();
  });

  // The window that closes had the focus.
  const focusScopeButton = () => { if (isChatKeyboardFree()) document.getElementById('chat-scope-btn')?.focus(); };
  document.getElementById('chat-scope-apply-btn')?.addEventListener('click', async () => {
    const draftType = chatState.scopeDraft?.type;
    if (draftType === 'none') {
      await applyChatScope({ type: 'none', meetingIds: [], dateFrom: null, dateTo: null, tags: [] });
      focusScopeButton();
      return;
    }
    const fromVal = document.getElementById('chat-scope-date-from')?.value || null;
    const toVal = document.getElementById('chat-scope-date-to')?.value || null;
    const nextScope = {
      type: draftType === 'selected_meetings' ? 'selected_meetings' : 'all',
      meetingIds: Array.isArray(chatState.scopeDraft?.meetingIds) ? [...chatState.scopeDraft.meetingIds] : [],
      dateFrom: fromVal || null,
      dateTo: toVal || null,
      tags: Array.isArray(chatState.scopeDraft?.tags) ? [...chatState.scopeDraft.tags] : [],
    };
    await applyChatScope(nextScope);
    focusScopeButton();
  });

  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape' || event.defaultPrevented || !chatState.popoverOpen) return;
    event.preventDefault();
    toggleChatScopePopover(false);
    document.getElementById('chat-scope-btn')?.focus();
  });

  document.addEventListener('pointerdown', (e) => {
    if (!chatState.popoverOpen) return;
    const popover = document.getElementById('chat-scope-popover');
    const btn = document.getElementById('chat-scope-btn');
    if (popover?.contains(e.target) || btn?.contains(e.target)) {
      return;
    }
    toggleChatScopePopover(false);
  });

  window.addEventListener('resize', placeChatScopePopover);
  window.addEventListener('scroll', (event) => {
    if (event.target.contains?.(document.getElementById('chat-composer-dock'))) placeChatScopePopover();
  }, true);
}
