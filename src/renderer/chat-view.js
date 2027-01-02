// Chat state and how a conversation is drawn.

// ============================================================================
// Left-Rail Grounded Chat Workspace
// ============================================================================

const chatState = {
  listenersBound: false,
  threads: [],
  activeThread: null,
  pendingModelId: null,
  resettingRemovedModelThreadId: null,
  pendingScope: { type: 'all', meetingIds: [], dateFrom: null, dateTo: null, tags: [] },
  eligibility: null,
  modelState: { status: 'unloaded', modelId: null, modelName: null },
  sending: false,
  scopeUpdatePending: false,
  optimisticQuestion: null,
  streamingDraft: '',
  progress: null,
  editingThreadId: null,
  threadFilter: '',
  scopeFilter: '',
  scopeDraft: null,
  // The numbers of deleted recordings without a title. They stay while the scope window is open.
  scopeDeletedNumbers: new Map(),
  // Whether the last read of the list of recordings worked.
  recordingsRead: false,
  // Whether it is known what the list says. Before that nothing says that a recording is deleted.
  recordingsKnown: false,
  // Whether that list is known to be damaged. A recording that is not in it can then still be there.
  recordingsDamaged: false,
  recordingsKey: '',
  showAllScopeTags: false,
  popoverOpen: false,
  navigation: 0,
  listRequest: 0,
  draftKey: 'new:0',
  nextDraft: 0,
  newDraftKey: 'new:0',
  drafts: new Map(),
  sendingKey: null,
  // The list could not be read, so an empty one does not mean that there are no chats.
  listFailed: false,
  // The page follows new text while the person is at the end of the conversation.
  followsEnd: true,
};

const CHAT_END_MARGIN_PX = 40;
// Long enough for a screen reader to take the text, then it is not a second copy of the answer on the page.
const CHAT_ANNOUNCEMENT_MS = 5000;
let chatAnnouncementTimer = null;
let chatAnnouncer = null;

/** After a scroll. A hidden page has no height and says nothing about the person. */
function noteChatScrollPosition() {
  const scroll = document.getElementById('chat-stream-scroll');
  if (!scroll?.clientHeight) return;
  chatState.followsEnd = scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight <= CHAT_END_MARGIN_PX;
}

function saveChatDraft() {
  const input = document.getElementById('chat-input');
  if (input) chatState.drafts.set(chatState.draftKey, input.value);
}

function switchChatDraft(key) {
  sayInChat('');
  // The scope window holds a choice for the chat that is left.
  if (chatState.popoverOpen) toggleChatScopePopover(false);
  chatState.followsEnd = true;
  saveChatDraft();
  chatState.draftKey = key;
  const input = document.getElementById('chat-input');
  if (input) input.value = chatState.drafts.get(key) || '';
  autoResizeChatInput();
}

function chatThreadDetailPending() {
  return chatState.draftKey.startsWith('thread:')
    && chatState.draftKey !== `thread:${chatState.activeThread?.id}`;
}

function chatSendVisible() {
  return chatState.sending && chatState.sendingKey === chatState.draftKey;
}

function syncChatProgressBanner() {
  const progressBanner = document.getElementById('chat-progress-banner');
  const progressText = document.getElementById('chat-progress-text');
  if (!progressBanner || !progressText) return;
  const showBanner = shouldShowChatProgressBanner({
    sendVisible: chatSendVisible(),
    streamingDraft: chatState.streamingDraft,
    progress: chatState.progress,
  });
  progressBanner.hidden = !showBanner;
  if (showBanner) {
    progressText.textContent = (chatState.progress && chatState.progress.message)
      || 'Searching your transcripts…';
  }
}

function getCurrentChatScope() {
  return (chatState.activeThread && chatState.activeThread.scope)
    || chatState.pendingScope
    || { type: 'all', meetingIds: [], dateFrom: null, dateTo: null, tags: [] };
}

function getMeetingsMapById() {
  const map = new Map();
  for (const m of Array.isArray(meetings) ? meetings : []) {
    if (m && m.id != null) {
      map.set(String(m.id), m);
    }
  }
  return map;
}

function autoResizeChatInput() {
  const input = document.getElementById('chat-input');
  if (!input) return;
  input.style.height = 'auto';
  input.style.height = `${Math.min(160, Math.max(34, input.scrollHeight))}px`;
}

function renderChatModelPill() {
  if (typeof syncCudaMigrationActivity === 'function') {
    syncCudaMigrationActivity();
  }
  const pill = document.getElementById('chat-model-pill');
  const label = document.getElementById('chat-model-pill-label');
  const unloadBtn = document.getElementById('chat-unload-model-btn');
  if (!pill || !label || !unloadBtn) return;

  const view = buildModelMemoryPillView(chatState.modelState);
  pill.dataset.state = view.status;
  label.textContent = view.label;
  unloadBtn.hidden = !view.showUnload;
  unloadBtn.disabled = view.busy;
}

function isChatModelEligible(library = summaryLibrary()) {
  if (chatState.resettingRemovedModelThreadId && chatState.activeThread?.id === chatState.resettingRemovedModelThreadId) return false;
  if (!library) return chatState.eligibility?.eligible !== false;
  const selectedModelId = (chatState.activeThread ? chatState.activeThread.modelId : chatState.pendingModelId) || library.defaultModelId;
  return usableSummaryModels(library).some((model) => model.modelId === selectedModelId);
}

function renderChatOnboardingAndComposer() {
  if (typeof syncCudaMigrationActivity === 'function') {
    syncCudaMigrationActivity();
  }
  const onboarding = document.getElementById('chat-onboarding-card');
  const onboardingTitle = document.getElementById('chat-onboarding-title');
  const reasonEl = document.getElementById('chat-onboarding-reason');
  const onboardingActions = document.getElementById('chat-onboarding-actions');
  const openSettingsBtn = document.getElementById('chat-open-ai-settings-btn');
  const dismissBtn = document.getElementById('chat-onboarding-dismiss-btn');
  const composerDock = document.getElementById('chat-composer-dock')
    || (typeof document.querySelector === 'function' ? document.querySelector('.chat-composer-dock') : null);
  const sendBtn = document.getElementById('chat-send-btn');
  const input = document.getElementById('chat-input');
  const headerTitle = document.getElementById('chat-thread-title');
  const headerScope = document.getElementById('chat-header-scope');
  const scopeBtn = document.getElementById('chat-scope-btn');
  const scopeLabel = document.getElementById('chat-scope-btn-label');
  const emptyKicker = document.getElementById('chat-empty-kicker');
  const emptyHeading = document.getElementById('chat-empty-heading');
  const emptySubtitle = document.getElementById('chat-empty-subtitle');

  renderChatModelChoice();
  const library = summaryLibrary();
  const selectedModelId = (chatState.activeThread ? chatState.activeThread.modelId : chatState.pendingModelId) || library?.defaultModelId;
  const resettingRemovedOverride = Boolean(
    library
    && chatState.resettingRemovedModelThreadId
    && chatState.activeThread?.id === chatState.resettingRemovedModelThreadId
    && usableSummaryModels(library).some((model) => model.modelId === library.defaultModelId),
  );
  const eligible = isChatModelEligible(library);
  const currentScope = getCurrentChatScope();
  const isGeneralMode = currentScope.type === 'none';

  const hardwareContext = typeof getSummaryHardwareContext === 'function'
    ? getSummaryHardwareContext(typeof aiAddonStatusSnapshot !== 'undefined' ? aiAddonStatusSnapshot : null)
    : { summary: null, summaryLibrary: library };
  const dismissed = typeof isSummarySetupPromptsDismissed === 'function' && isSummarySetupPromptsDismissed();
  const emptyStateView = typeof buildChatEmptyStateView === 'function'
    ? buildChatEmptyStateView({
      eligible,
      resettingRemovedOverride,
      ...hardwareContext,
      summaryLibrary: library || hardwareContext.summaryLibrary,
      selectedModelId,
      eligibilityReason: chatState.eligibility?.reason || '',
      dismissed,
    })
    : {
      showCard: typeof shouldShowChatOnboardingPrompt === 'function'
        ? shouldShowChatOnboardingPrompt({
          eligible,
          resettingRemovedOverride,
          ...hardwareContext,
          summaryLibrary: library || hardwareContext.summaryLibrary,
          dismissed,
        })
        : (!eligible && !resettingRemovedOverride),
      composerDisabled: !eligible || resettingRemovedOverride,
      hardwareSupported: true,
      isUnsupportedHardware: false,
      isBrokenInstall: false,
      showSetupButton: !eligible && !resettingRemovedOverride,
      showSearchButton: false,
      title: 'Set up Summaries & Chat',
      reason: 'Set up Summaries & Chat to ask questions about your recordings. You can still search transcripts in Library.',
      buttonLabel: 'Set up Summaries & Chat',
      inputPlaceholder: 'Set up Summaries & Chat first',
    };

  if (onboarding) {
    onboarding.hidden = !emptyStateView.showCard;
    onboarding.classList?.toggle('is-unsupported', Boolean(emptyStateView.showCard && emptyStateView.isUnsupportedHardware));
    onboarding.classList?.toggle('is-error', Boolean(emptyStateView.showCard && emptyStateView.isBrokenInstall));
  }
  if (onboardingTitle && emptyStateView.title) {
    onboardingTitle.textContent = emptyStateView.title;
  }
  if (reasonEl && emptyStateView.reason) {
    reasonEl.textContent = emptyStateView.reason;
    setErrorDetailsAfter(reasonEl, emptyStateView.errorDetails);
  }
  if (openSettingsBtn) {
    openSettingsBtn.hidden = !emptyStateView.showSetupButton;
    if (emptyStateView.buttonLabel) {
      openSettingsBtn.textContent = emptyStateView.buttonLabel;
    }
  }
  const searchHistoryBtn = document.getElementById('chat-search-history-btn');
  if (searchHistoryBtn) {
    searchHistoryBtn.hidden = !emptyStateView.showSearchButton;
  }
  const newChatBtn = document.getElementById('chat-new-thread-btn');
  if (newChatBtn) {
    const unsupported = Boolean(emptyStateView.isUnsupportedHardware);
    newChatBtn.disabled = unsupported;
    newChatBtn.title = unsupported ? emptyStateView.title : '';
    newChatBtn.classList.toggle('btn-primary', !unsupported);
    newChatBtn.classList.toggle('btn-secondary', unsupported);
  }
  if (dismissBtn) {
    dismissBtn.hidden = true;
  }
  if (onboardingActions) {
    onboardingActions.hidden = !emptyStateView.showSetupButton && !emptyStateView.showSearchButton;
  }

  const composerDisabled = Boolean(!chatState.sending && emptyStateView.composerDisabled);
  if (composerDock) {
    composerDock.classList?.toggle('is-disabled', composerDisabled);
    if (typeof composerDock.setAttribute === 'function') {
      composerDock.setAttribute('aria-disabled', composerDisabled ? 'true' : 'false');
    }
  }
  if (composerDisabled && chatState.popoverOpen && typeof toggleChatScopePopover === 'function') {
    toggleChatScopePopover(false);
  }

  const hasRecordings = typeof meetings !== 'undefined' && Array.isArray(meetings) && meetings.length > 0;
  for (const starter of document.getElementById('chat-starter-prompts')?.children || []) {
    const emptyAction = starter.dataset?.emptyAction;
    if (emptyAction === 'import' || emptyAction === 'record') {
      starter.disabled = false;
    } else if (emptyAction === 'general') {
      starter.disabled = !eligible || chatState.scopeUpdatePending || chatThreadDetailPending();
    } else {
      starter.disabled = !eligible || (!isGeneralMode && !hasRecordings)
        || chatState.scopeUpdatePending || chatThreadDetailPending();
    }
  }

  const scopeText = formatChatScopeLabel(
    currentScope,
    getMeetingsMapById(),
    (slug) => getTagMeta(slug)?.label || slug,
    { isListKnown: chatState.recordingsKnown, isListDamaged: chatState.recordingsDamaged },
  );
  if (headerTitle) {
    headerTitle.setAttribute('dir', 'auto');
    headerTitle.textContent = chatState.activeThread
      ? chatState.activeThread.title
      : (isGeneralMode ? 'New chat' : 'Ask your recordings');
    // A chat's own title is content; with no chat open the line is the name of the page.
    headerTitle.classList.toggle('is-thread', Boolean(chatState.activeThread));
  }
  if (headerScope) {
    headerScope.hidden = !isGeneralMode;
    headerScope.textContent = isGeneralMode ? 'General chat' : scopeText;
    headerScope.classList.toggle('is-general-mode', isGeneralMode);
  }
  if (scopeBtn) {
    scopeBtn.classList.toggle('is-general-mode', isGeneralMode);
    scopeBtn.disabled = composerDisabled || chatState.sending || chatState.scopeUpdatePending || chatThreadDetailPending();
  }
  if (scopeLabel) {
    scopeLabel.textContent = scopeText;
  }
  if (emptyKicker) {
    emptyKicker.textContent = isGeneralMode
      ? 'On this computer · No recordings attached'
      : 'On this computer · Linked to timestamps';
  }
  if (emptyHeading) {
    emptyHeading.textContent = isGeneralMode
      ? 'General chat'
      : (hasRecordings ? 'Ask about your recordings' : 'No recordings yet');
  }
  if (emptySubtitle) {
    emptySubtitle.textContent = isGeneralMode
      ? 'General chat doesn’t search your recordings or include links. Change the scope to search your transcripts.'
      : (hasRecordings
        ? 'Chat answers in the language you write in, from your saved transcripts.'
        : 'Record or import audio to ask questions about it.');
  }

  if (sendBtn) {
    if (chatState.sending) {
      sendBtn.textContent = 'Stop';
      sendBtn.classList.remove('btn-primary');
      sendBtn.classList.add('btn-danger');
      sendBtn.disabled = false;
    } else {
      const hasInput = !input || (typeof canSendChatInput === 'function'
        ? canSendChatInput(input.value)
        : String(input.value || '').trim().length > 0);
      sendBtn.textContent = 'Send';
      sendBtn.classList.remove('btn-danger');
      sendBtn.classList.add('btn-primary');
      sendBtn.disabled = composerDisabled || !eligible || !hasInput || chatState.scopeUpdatePending || chatThreadDetailPending();
    }
  }
  if (input) {
    input.setAttribute('dir', 'auto');
    input.disabled = composerDisabled;
    input.placeholder = composerDisabled
      ? (emptyStateView.inputPlaceholder || 'Set up Summaries & Chat first')
      : (isGeneralMode ? 'Ask anything (no recordings)…' : 'Ask a question…');
    input.setAttribute(
      'aria-label',
      composerDisabled
        ? (emptyStateView.inputPlaceholder || 'Set up Summaries & Chat first')
        : (isGeneralMode ? 'Ask a general question without recordings' : 'Ask a question about your recordings'),
    );
  }
}

function createChatSvgIcon(kind, size = 14) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('viewBox', kind === 'chevron-right' ? '0 0 16 16' : '0 0 24 24');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.75');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  const add = (tag, attrs) => {
    const el = document.createElementNS(ns, tag);
    for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
    svg.appendChild(el);
  };
  if (kind === 'pencil') {
    add('path', { d: 'M12 20h9' });
    add('path', { d: 'M16.5 3.5a2.12 2.12 0 1 1 3 3L7 19l-4 1 1-4Z' });
  } else if (kind === 'trash') {
    add('polyline', { points: '3 6 5 6 21 6' });
    add('path', { d: 'M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6' });
    add('path', { d: 'M10 11v6' });
    add('path', { d: 'M14 11v6' });
    add('path', { d: 'M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2' });
  } else if (kind === 'copy') {
    add('rect', { x: '9', y: '9', width: '13', height: '13', rx: '2', ry: '2' });
    add('path', { d: 'M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1' });
  } else if (kind === 'check') {
    add('polyline', { points: '20 6 9 17 4 12' });
  } else if (kind === 'chevron-right') {
    svg.setAttribute('class', 'chat-sources-chevron');
    add('path', { d: 'M6 4l4 4-4 4' });
  }
  return svg;
}

/** What the copy button copies: the answer, and below it that something was left out. */
function buildChatCopyText(proseEl, msg) {
  return [extractChatAnswerCopyText(proseEl, msg), window.chatHelpers.describeLeftOutLines(msg)].filter(Boolean).join('\n\n');
}

function extractChatAnswerCopyText(proseEl, msg) {
  const formatted = typeof formatAssistantAnswerCopyText === 'function'
    ? formatAssistantAnswerCopyText(msg?.content || '', msg?.citations || [])
    : String(msg?.content || '').trim();
  if (formatted) return formatted;
  if (proseEl && typeof proseEl.cloneNode === 'function') {
    const clone = proseEl.cloneNode(true);
    for (const el of clone.querySelectorAll('.chat-code-header, .chat-code-copy-btn, .chat-citation-state')) {
      el.remove();
    }
    for (const pill of clone.querySelectorAll('.chat-citation-pill')) {
      const label = String(pill.textContent || '').trim();
      pill.replaceWith(document.createTextNode(label ? ` [${label}]` : ''));
    }
    const blockTags = new Set(['P', 'LI', 'PRE', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'BLOCKQUOTE', 'TR', 'DIV']);
    const parts = [];
    const walk = (node) => {
      if (!node) return;
      if (node.nodeType === 3) {
        parts.push(String(node.nodeValue || ''));
        return;
      }
      if (node.nodeType !== 1) return;
      const tag = String(node.tagName || '').toUpperCase();
      if (tag === 'BR') {
        parts.push('\n');
        return;
      }
      const isBlock = blockTags.has(tag);
      if (isBlock && parts.length > 0 && !parts[parts.length - 1].endsWith('\n')) {
        parts.push('\n');
      }
      for (const child of node.childNodes || []) {
        walk(child);
      }
      if (isBlock && parts.length > 0 && !parts[parts.length - 1].endsWith('\n')) {
        parts.push('\n');
      }
    };
    walk(clone);
    const text = parts.join('').replace(/\n{3,}/g, '\n\n').trim();
    if (text) return text;
  }
  return '';
}

function renderChatThreadSidebar() {
  const container = document.getElementById('chat-thread-list');
  if (!container) return;
  // Taking the field away would store a half typed name. The end of the rename draws the list.
  if (chatState.editingThreadId && container.querySelector('.chat-thread-rename-input')?.dataset.threadId === String(chatState.editingThreadId)) return;
  const hadFocusInsideList = Boolean(document.activeElement && container.contains(document.activeElement));
  const restoreDrawerFocusIfNeeded = () => {
    if (!hadFocusInsideList || chatState.editingThreadId) return;
    const sidebar = document.getElementById('chat-sidebar');
    if (!sidebar || sidebar.contains(document.activeElement)) return;
    const tab = document.getElementById('chat-tab');
    const drawerOpen = Boolean(tab && tab.classList.contains('is-sidebar-drawer-open'));
    if (!drawerOpen && document.activeElement && document.activeElement !== document.body) return;
    const target = container.querySelector('.chat-thread-item.is-active .chat-thread-select-btn')
      || container.querySelector('.chat-thread-select-btn')
      || document.querySelector('#chat-new-thread-btn:not(:disabled)')
      || document.getElementById('chat-thread-search');
    target?.focus();
  };
  clearElement(container);

  const filtered = filterChatThreads(chatState.threads, chatState.threadFilter);
  if (filtered.length === 0) {
    setPlaceholder(
      container,
      chatState.threads.length > 0 ? 'No matching chats'
        : (chatState.listFailed ? 'Couldn’t load your chats. Open Chat again to retry.' : 'No chats yet'),
    );
    restoreDrawerFocusIfNeeded();
    return;
  }

  const meetingsById = getMeetingsMapById();
  const groups = groupThreadsByRecency(filtered);
  for (const group of groups) {
    const groupEl = document.createElement('div');
    groupEl.className = 'chat-thread-group';

    const labelEl = document.createElement('div');
    labelEl.className = 'chat-thread-group-label';
    labelEl.textContent = group.label;
    groupEl.appendChild(labelEl);

    const itemsWrap = document.createElement('div');
    itemsWrap.className = 'chat-thread-group-items';

    for (const thread of group.threads) {
      const row = document.createElement('div');
      row.className = 'chat-thread-item';
      row.setAttribute('role', 'listitem');
      if (chatState.activeThread && chatState.activeThread.id === thread.id) {
        row.classList.add('is-active');
      }

      if (chatState.editingThreadId === thread.id) {
        const form = document.createElement('form');
        form.className = 'chat-thread-rename-form';
        const input = document.createElement('input');
        input.type = 'text';
        input.className = 'chat-thread-rename-input';
        input.dataset.threadId = String(thread.id);
        input.maxLength = 120;
        input.setAttribute('dir', 'auto');
        input.value = thread.title || '';
        input.setAttribute('aria-label', 'Rename chat');

        let cancelled = false;
        let submitted = false;
        const commitRename = async () => {
          if (cancelled || submitted) return;
          const nextTitle = input.value.trim();
          chatState.editingThreadId = null;
          if (!nextTitle || nextTitle === thread.title) {
            renderChatThreadSidebar();
            return;
          }
          submitted = true;
          try {
            const navigation = chatState.navigation;
            await window.electronAPI.renameChatThread(thread.id, nextTitle);
            try {
              await refreshChatThreadList({ selectThreadId: navigation === chatState.navigation && chatState.activeThread?.id === thread.id ? thread.id : null });
            } catch (error) {
              showChatFailure(error, CHAT_LIST_NOT_REFRESHED);
              renderChatThreadSidebar();
            }
          } catch (error) {
            showChatFailure(error, 'This chat could not be renamed. Try again.');
            renderChatThreadSidebar();
          }
        };

        form.addEventListener('submit', (e) => {
          e.preventDefault();
          void commitRename();
        });
        input.addEventListener('keydown', (e) => {
          if (e.key === 'Escape') {
            e.preventDefault();
            e.stopPropagation();
            cancelled = true;
            chatState.editingThreadId = null;
            renderChatThreadSidebar();
          }
        });
        input.addEventListener('blur', () => {
          void commitRename();
        });

        form.appendChild(input);
        row.appendChild(form);
        itemsWrap.appendChild(row);
        requestAnimationFrame(() => {
          input.focus();
          input.select();
        });
        continue;
      }

      const selectBtn = document.createElement('button');
      selectBtn.type = 'button';
      selectBtn.className = 'chat-thread-select-btn';
      if (chatState.activeThread?.id === thread.id) selectBtn.setAttribute('aria-current', 'true');
      selectBtn.addEventListener('click', () => {
        void selectChatThread(thread.id);
      });

      const titleEl = document.createElement('span');
      titleEl.className = 'chat-thread-item-title';
      titleEl.setAttribute('dir', 'auto');
      titleEl.textContent = thread.title || 'New chat';

      const scopeEl = document.createElement('span');
      scopeEl.className = 'chat-thread-item-scope';
      scopeEl.textContent = formatChatScopeLabel(
        thread.scope,
        meetingsById,
        (slug) => getTagMeta(slug)?.label || slug,
        { isListKnown: chatState.recordingsKnown, isListDamaged: chatState.recordingsDamaged },
      );

      selectBtn.append(titleEl, scopeEl);

      const actions = document.createElement('div');
      actions.className = 'chat-thread-item-actions';

      const renameBtn = document.createElement('button');
      renameBtn.type = 'button';
      renameBtn.className = 'chat-thread-action-btn';
      renameBtn.title = 'Rename chat';
      renameBtn.setAttribute('aria-label', `Rename ${thread.title || 'chat'}`);
      renameBtn.appendChild(createChatSvgIcon('pencil', 14));
      renameBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        chatState.editingThreadId = thread.id;
        renderChatThreadSidebar();
      });

      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'chat-thread-action-btn is-danger';
      delBtn.title = 'Delete chat';
      delBtn.setAttribute('aria-label', `Delete ${thread.title || 'chat'}`);
      delBtn.appendChild(createChatSvgIcon('trash', 14));
      delBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        void deleteChatThreadWithConfirm(thread.id, thread.title);
      });

      actions.append(renameBtn, delBtn);
      row.append(selectBtn, actions);
      itemsWrap.appendChild(row);
    }

    groupEl.appendChild(itemsWrap);
    container.appendChild(groupEl);
  }
  restoreDrawerFocusIfNeeded();
}

function handleChatCitationClick(citation) {
  if (!citation || !citation.meetingId) {
    return;
  }
  if (isUntimedSummaryCitation(citation)) {
    void openMeetingAtTimestamp(citation.meetingId, null, 'summary');
  } else {
    void openMeetingAtTimestamp(citation.meetingId, citation.startSec, 'transcript', { endSec: citation.endSec });
  }
}

/** The buttons of an empty chat: import and record, or questions to start with. */
function renderChatStarterGrid(starterGrid) {
  clearElement(starterGrid);
  const eligible = isChatModelEligible();
  const currentScope = getCurrentChatScope();
  const isGeneralMode = currentScope.type === 'none';
  if (!isGeneralMode && meetings.length === 0) {
    starterGrid.classList.add('chat-empty-actions');
    const importBtn = document.createElement('button');
    importBtn.type = 'button';
    importBtn.className = 'btn btn-primary btn-small';
    importBtn.dataset.emptyAction = 'import';
    importBtn.textContent = 'Import audio or video';
    importBtn.addEventListener('click', () => {
      if (typeof triggerAudioImportFromUi === 'function') {
        triggerAudioImportFromUi(importBtn, { openHistory: true });
      } else {
        activateTab('history');
        document.getElementById('import-audio-button')?.click();
      }
    });

    const recordBtnEl = document.createElement('button');
    recordBtnEl.type = 'button';
    recordBtnEl.className = 'btn btn-secondary btn-small';
    recordBtnEl.dataset.emptyAction = 'record';
    recordBtnEl.textContent = 'Record audio';
    recordBtnEl.addEventListener('click', () => {
      activateTab('record');
      document.getElementById('record-btn')?.focus();
    });

    const generalBtn = document.createElement('button');
    generalBtn.type = 'button';
    generalBtn.className = 'btn btn-small btn-link-subtle';
    generalBtn.dataset.emptyAction = 'general';
    generalBtn.textContent = 'Use General chat';
    generalBtn.disabled = !eligible || chatState.scopeUpdatePending || chatThreadDetailPending();
    generalBtn.addEventListener('click', () => {
      void applyChatScope({ type: 'none', meetingIds: [], dateFrom: null, dateTo: null, tags: [] });
    });

    starterGrid.append(importBtn, recordBtnEl, generalBtn);
  } else {
    starterGrid.classList.remove('chat-empty-actions');
    const prompts = buildStarterPrompts(meetings, currentScope);
    for (const promptText of prompts) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'chat-starter-btn';
      btn.textContent = promptText;
      btn.disabled = !eligible || (!isGeneralMode && meetings.length === 0) || chatState.sending || chatThreadDetailPending();
      btn.addEventListener('click', () => {
        if (!isChatModelEligible() || chatState.sending) return;
        // The signs that keep a title in its own direction are for the button only.
        void sendChatQuestionText(promptText.replace(/[\u2068\u2069]/g, ''));
      });
      starterGrid.appendChild(btn);
    }
  }
}

function appendChatUserTurn(messagesEl, text) {
  const wrap = document.createElement('div');
  wrap.className = 'chat-turn-user';
  const bubble = document.createElement('div');
  bubble.className = 'chat-user-bubble';
  bubble.setAttribute('dir', 'auto');
  bubble.textContent = text;
  wrap.appendChild(bubble);
  messagesEl.appendChild(wrap);
}

function findPrecedingUserQuestion(threadMessages, idx) {
  for (let j = idx - 1; j >= 0; j -= 1) {
    if (threadMessages[j]?.role === 'user' && threadMessages[j]?.content) {
      return String(threadMessages[j].content);
    }
  }
  return '';
}

async function handleChatNoticeAction(actionId, precedingQuestion, { ignorePeriod = false } = {}) {
  if (!precedingQuestion || chatActionsBlocked()) {
    return;
  }
  const navigation = chatState.navigation;
  const nextScope = resolveNoticeActionScope(actionId, getCurrentChatScope());
  if (nextScope && !(await applyChatScope(nextScope))) return;
  if (navigation !== chatState.navigation) return;
  if (chatState.popoverOpen) toggleChatScopePopover(false);
  await sendChatQuestionText(precedingQuestion, { overrideScope: nextScope, ...(ignorePeriod ? { ignorePeriod } : {}) });
}

function chatActionsBlocked() {
  return !isChatModelEligible() || chatState.sending || chatState.scopeUpdatePending || chatThreadDetailPending();
}

/** The period an answer is limited to, with one button that asks the question again without it. */
function appendChatSearchedPeriod(wrap, { threadMessages, msgIdx }) {
  const view = window.chatHelpers.buildSearchedPeriodView(threadMessages[msgIdx], getCurrentChatScope());
  if (!view) return;
  const row = document.createElement('div');
  row.className = 'chat-period-row';
  const textEl = document.createElement('span');
  textEl.id = `chat-period-text-${msgIdx}`;
  textEl.textContent = view.text;
  row.appendChild(textEl);
  const precedingQuestion = findPrecedingUserQuestion(threadMessages, msgIdx);
  if (view.actionLabel && precedingQuestion) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'btn btn-small btn-secondary chat-period-btn';
    btn.textContent = view.actionLabel;
    btn.setAttribute('aria-describedby', textEl.id);
    btn.disabled = chatActionsBlocked();
    btn.addEventListener('click', () => {
      void handleChatNoticeAction('retry', precedingQuestion, { ignorePeriod: true });
    });
    row.appendChild(btn);
  }
  wrap.appendChild(row);
}

/** Why a question got no answer, with the actions that ask it again another way. */
function appendChatNotice(wrap, notice, { threadMessages, msgIdx }) {
  const callout = document.createElement('div');
  callout.className = `chat-status-callout is-${notice.variant}`;

  const titleEl = document.createElement('p');
  titleEl.className = 'chat-callout-title';
  titleEl.setAttribute('dir', 'auto');
  titleEl.textContent = notice.title;
  callout.appendChild(titleEl);

  if (notice.explanation) {
    const explanationEl = document.createElement('p');
    explanationEl.className = 'chat-callout-explanation';
    explanationEl.setAttribute('dir', 'auto');
    explanationEl.textContent = notice.explanation;
    callout.appendChild(explanationEl);
  }

  if (notice.detail) {
    const detailEl = document.createElement('p');
    detailEl.className = 'chat-callout-detail';
    detailEl.textContent = notice.detail;
    callout.appendChild(detailEl);
  }

  const precedingQuestion = findPrecedingUserQuestion(threadMessages, msgIdx);
  if (precedingQuestion && Array.isArray(notice.actions) && notice.actions.length > 0) {
    const actionsRow = document.createElement('div');
    actionsRow.className = 'chat-callout-actions';
    for (const action of notice.actions) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'btn btn-small btn-secondary chat-callout-action-btn';
      btn.textContent = action.label;
      btn.disabled = chatActionsBlocked();
      btn.addEventListener('click', () => {
        void handleChatNoticeAction(action.id, precedingQuestion, { ignorePeriod: threadMessages[msgIdx].ignorePeriod === true });
      });
      actionsRow.appendChild(btn);
    }
    callout.appendChild(actionsRow);
  }

  wrap.appendChild(callout);
}

/** Draws an answer or its live draft. */
function renderChatMarkdown(container, markdown, citations = []) {
  renderGroundedMarkdown(container, markdown, citations, {
    markedLib: window.marked,
    domPurifyLib: window.DOMPurify,
    documentObj: document,
    onCitationClick: handleChatCitationClick,
  });
}

/** A line of the app below an answer, which is no part of the answer. */
function appendChatRemark(wrap, text) {
  const remark = document.createElement('p');
  remark.className = 'language-advice setting-description';
  remark.textContent = text;
  wrap.appendChild(remark);
}

/** Returns the element that holds the answer, which the copy button reads. */
function appendChatAnswer(wrap, msg) {
  const prose = document.createElement('div');
  prose.className = 'chat-markdown';
  renderChatMarkdown(prose, msg.content || '', msg.citations || []);
  wrap.appendChild(prose);
  return prose;
}

function appendChatSources(wrap, msg, notice, openSources) {
  const citations = Array.isArray(msg.citations) ? msg.citations : [];
  const inspectedSources = citations.length === 0
    && notice?.showInspectedSources
    && Array.isArray(msg.inspectedSources)
    ? msg.inspectedSources
    : [];
  const drawerSources = citations.length > 0 ? citations : inspectedSources;
  if (drawerSources.length > 0) {
    const details = document.createElement('details');
    details.className = 'chat-sources-drawer';
    details.dataset.messageId = msg.id || '';
    details.open = Boolean(msg.id && openSources.has(msg.id));

    const summary = document.createElement('summary');
    summary.appendChild(createChatSvgIcon('chevron-right', 14));
    const summaryLabel = document.createElement('span');
    summaryLabel.textContent = citations.length > 0
      ? `Sources (${citations.length})`
      : `Sources checked (${inspectedSources.length})`;
    summary.appendChild(summaryLabel);
    details.appendChild(summary);

    const list = document.createElement('div');
    list.className = 'chat-sources-list';
    for (const citation of drawerSources) {
      const item = document.createElement('div');
      item.className = 'chat-source-item';

      const head = document.createElement('div');
      head.className = 'chat-source-item-head';

      const jumpPill = document.createElement('button');
      jumpPill.type = 'button';
      jumpPill.className = 'chat-citation-pill';
      jumpPill.dataset.meetingId = String(citation.meetingId);
      jumpPill.setAttribute('dir', 'auto');
      const tsLabel = formatCitationSeconds(citation.startSec);
      const isSummaryCitation = isUntimedSummaryCitation(citation);
      const jumpTitle = citation.meetingTitle || 'Recording';
      const jumpKind = tsLabel || (isSummaryCitation ? 'Summary' : '');
      setCitationPillText(jumpPill, jumpKind ? `${jumpTitle} · ${jumpKind}` : jumpTitle, tsLabel, document);
      jumpPill.addEventListener('click', () => handleChatCitationClick(citation));
      head.appendChild(jumpPill);

      const metaSpan = document.createElement('span');
      metaSpan.className = 'chat-turn-meta-row';
      if (citation.tag) {
        const tagMeta = getTagMeta(citation.tag);
        const tagChip = document.createElement('span');
        tagChip.className = 'chat-source-tag-chip';
        if (tagMeta) {
          tagChip.dataset.tag = tagMeta.slug;
        }
        tagChip.textContent = tagMeta ? tagMeta.label : citation.tag;
        metaSpan.appendChild(tagChip);
      }
      const origin = document.createElement('span');
      if (citation.speaker) {
        const speaker = document.createElement('bdi');
        speaker.className = 'chat-source-speaker';
        speaker.setAttribute('dir', 'auto');
        speaker.textContent = citation.speaker;
        origin.appendChild(speaker);
      }
      if (citation.meetingDate) {
        origin.appendChild(document.createTextNode(`${citation.speaker ? ' · ' : ''}${window.formatters.formatDayMonthYearAndTime(citation.meetingDate)}`));
      }
      if (origin.firstChild) metaSpan.appendChild(origin);
      head.appendChild(metaSpan);

      const excerpt = document.createElement('p');
      excerpt.className = 'chat-source-excerpt';
      excerpt.setAttribute('dir', 'auto');
      excerpt.textContent = citation.excerpt || '';

      item.append(head, excerpt);
      list.appendChild(item);
    }
    details.appendChild(list);
    wrap.appendChild(details);
  }
}

/** The line under a turn: model, scope, Report and the copy button. */
function appendChatTurnMeta(wrap, msg, { notice, answerProseEl }) {
  const metaText = formatAssistantTurnMeta(msg, summaryModelName);
  const showCopyBtn = Boolean(answerProseEl && !notice);
  if (metaText || showCopyBtn) {
    const meta = document.createElement('div');
    meta.className = 'chat-turn-meta-row';
    if (msg.chatMode === 'general') {
      meta.classList.add('is-general-mode');
    }
    if (metaText) {
      const metaSpan = document.createElement('span');
      metaSpan.className = 'chat-turn-meta-text';
      metaSpan.textContent = metaText;
      meta.appendChild(metaSpan);
    }
    if (showCopyBtn) {
      meta.appendChild(createReportLink(msg.modelId));
      const copyBtn = document.createElement('button');
      copyBtn.type = 'button';
      copyBtn.className = 'chat-copy-answer-btn';
      copyBtn.setAttribute('aria-label', 'Copy answer');
      const setCopyVisual = (copied) => {
        clearElement(copyBtn);
        copyBtn.appendChild(createChatSvgIcon(copied ? 'check' : 'copy', 14));
        const labelSpan = document.createElement('span');
        labelSpan.textContent = copied ? 'Copied' : 'Copy';
        copyBtn.appendChild(labelSpan);
        copyBtn.classList.toggle('is-copied', copied);
      };
      setCopyVisual(false);
      let resetTimer = null;
      copyBtn.addEventListener('click', async () => {
        const textToCopy = buildChatCopyText(answerProseEl, msg);
        try {
          if (!navigator.clipboard || typeof navigator.clipboard.writeText !== 'function') {
            throw new Error('Clipboard unavailable');
          }
          await navigator.clipboard.writeText(textToCopy);
          setCopyVisual(true);
          if (resetTimer) clearTimeout(resetTimer);
          resetTimer = setTimeout(() => {
            resetTimer = null;
            setCopyVisual(false);
          }, 1500);
        } catch (_err) {
          showAppToast('Couldn’t copy the answer.', 'error');
        }
      });
      meta.appendChild(copyBtn);
    }
    wrap.appendChild(meta);
  }
}

function appendChatStreamingDraft(messagesEl) {
  const streamWrap = document.createElement('article');
  streamWrap.className = 'chat-turn-assistant is-streaming';
  const streamBody = document.createElement('div');
  streamBody.id = 'chat-streaming-draft-body';
  streamBody.className = 'chat-markdown';
  renderChatMarkdown(streamBody, chatState.streamingDraft);
  streamWrap.appendChild(streamBody);
  messagesEl.appendChild(streamWrap);
}

/** The region has to be there before its first text, because only a change in it is read out. */
function setupChatAnnouncer() {
  chatAnnouncer = document.createElement('p');
  chatAnnouncer.id = 'chat-answer-live';
  chatAnnouncer.className = 'sr-only';
  chatAnnouncer.setAttribute('role', 'status');
  chatAnnouncer.setAttribute('dir', 'auto');
  document.body.appendChild(chatAnnouncer);
}

/** Gives a screen reader a text to read out. The conversation itself is drawn again and again, so it is not live. */
function sayInChat(text) {
  if (!chatAnnouncer) return;
  clearTimeout(chatAnnouncementTimer);
  chatAnnouncer.textContent = text;
  if (text) chatAnnouncementTimer = setTimeout(() => { chatAnnouncer.textContent = ''; }, CHAT_ANNOUNCEMENT_MS);
}

/** Reads out the answer that just ended, or why there is none. A failure or a stop is said by its short message. */
function announceChatAnswer(msg) {
  // A hidden page has no height.
  if (msg?.role !== 'assistant' || !document.getElementById('chat-stream-scroll')?.clientHeight) return;
  const notice = buildAssistantNoticeView(msg, getCurrentChatScope());
  if (notice) {
    sayInChat([notice.title, notice.explanation, notice.detail].filter(Boolean).join('\n'));
    return;
  }
  const prose = document.createElement('div');
  renderChatMarkdown(prose, msg.content || '', msg.citations || []);
  // Without the message this gives the drawn text, so no Markdown signs are read out.
  sayInChat([
    extractChatAnswerCopyText(prose, null) || msg.content,
    window.chatHelpers.describeLeftOutLines(msg),
    window.chatHelpers.buildChatLanguageHintView(msg)?.text,
  ].filter(Boolean).join('\n'));
}

function renderChatStream() {
  const emptyState = document.getElementById('chat-empty-state');
  const starterGrid = document.getElementById('chat-starter-prompts');
  const messagesEl = document.getElementById('chat-messages');
  const scrollContainer = document.getElementById('chat-stream-scroll');
  if (!messagesEl) return;

  const readPosition = scrollContainer?.scrollTop || 0;
  const openSources = new Set([...messagesEl.querySelectorAll('.chat-sources-drawer')].filter((drawer) => drawer.open).map((drawer) => drawer.dataset.messageId));
  clearElement(messagesEl);

  const threadMessages = chatState.activeThread && Array.isArray(chatState.activeThread.messages)
    ? chatState.activeThread.messages
    : [];
  const hasMessages = threadMessages.length > 0 || Boolean(chatSendVisible() && chatState.optimisticQuestion);

  if (emptyState) {
    emptyState.hidden = hasMessages;
  }

  if (!hasMessages && starterGrid) {
    renderChatStarterGrid(starterGrid);
  }

  for (let msgIdx = 0; msgIdx < threadMessages.length; msgIdx += 1) {
    const msg = threadMessages[msgIdx];
    if (msg.role === 'user') {
      appendChatUserTurn(messagesEl, msg.content);
      continue;
    }

    const wrap = document.createElement('article');
    wrap.className = 'chat-turn-assistant';

    let answerProseEl = null;
    const notice = buildAssistantNoticeView(msg, getCurrentChatScope());
    if (notice) {
      appendChatNotice(wrap, notice, { threadMessages, msgIdx });
    } else {
      answerProseEl = appendChatAnswer(wrap, msg);
      const leftOut = window.chatHelpers.describeLeftOutLines(msg);
      if (leftOut) appendChatRemark(wrap, leftOut);
    }

    appendChatSearchedPeriod(wrap, { threadMessages, msgIdx });
    appendChatSources(wrap, msg, notice, openSources);
    const languageHint = window.chatHelpers.buildChatLanguageHintView(msg);
    if (languageHint) appendChatRemark(wrap, languageHint.text);
    if (window.chatHelpers.isWrittenByAi(msg)) wrap.appendChild(createAiNote());
    appendChatTurnMeta(wrap, msg, { notice, answerProseEl });

    messagesEl.appendChild(wrap);
  }

  if (chatSendVisible() && chatState.optimisticQuestion) {
    appendChatUserTurn(messagesEl, chatState.optimisticQuestion);
    if (chatState.streamingDraft) {
      appendChatStreamingDraft(messagesEl);
    }
  }
  if (typeof markCitationsInRecentlyDeleted === 'function') markCitationsInRecentlyDeleted();

  syncChatProgressBanner();

  if (!scrollContainer || !hasMessages) return;
  if (chatState.followsEnd) {
    requestAnimationFrame(() => {
      scrollContainer.scrollTop = scrollContainer.scrollHeight;
    });
  } else {
    scrollContainer.scrollTop = readPosition;
  }
}
