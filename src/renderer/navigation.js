// The tabs and the keyboard shortcuts.

function activateTab(targetTab) {
  noteReading();
  closeActiveTagPopover();
  if (typeof closeRecordingMenu === 'function') closeRecordingMenu();
  if (targetTab !== 'chat') {
    if (typeof closeChatMobileSidebar === 'function') {
      closeChatMobileSidebar({ restoreFocus: false, animate: false });
    }
    if (typeof toggleChatScopePopover === 'function') {
      toggleChatScopePopover(false);
    }
  }
  const setupSection = typeof document.querySelector === 'function'
    ? document.querySelector('.setup-section.compact')
    : null;
  if (setupSection) {
    setupSection.hidden = targetTab !== 'record';
  }
  if (targetTab !== 'record' && typeof stopMicPreflight === 'function') {
    void stopMicPreflight();
  }
  const tabButtons = document.querySelectorAll('.tab-btn');
  const railButtons = document.querySelectorAll('.rail-btn[data-tab]');
  const tabPanes = document.querySelectorAll('.tab-pane');
  const allNavButtons = [...tabButtons, ...railButtons];

  allNavButtons.forEach((btn) => {
    const isActive = btn.dataset.tab === targetTab;
    btn.classList.toggle('active', isActive);
    if (btn.matches('.rail-btn[data-tab]')) {
      if (isActive) {
        btn.setAttribute('aria-current', 'page');
      } else {
        btn.removeAttribute('aria-current');
      }
    } else {
      btn.setAttribute('aria-selected', isActive ? 'true' : 'false');
    }
  });
  tabPanes.forEach((pane) => {
    pane.classList.toggle('active', pane.id === `${targetTab}-tab`);
  });
  placeRecordingView(targetTab);
  // History shows interrupted recordings itself.
  if (typeof updateRecordingRecoveryBanner === 'function') updateRecordingRecoveryBanner();

  if (typeof audioVisualizer !== 'undefined' && audioVisualizer && typeof audioVisualizer.setTabVisible === 'function') {
    audioVisualizer.setTabVisible(targetTab === 'record');
  }

  if (targetTab === 'settings') {
    initSettingsTab().catch((error) => console.error('Failed to initialize settings tab:', error));
    if (typeof syncRecordingAndExportSettingsControls === 'function') {
      syncRecordingAndExportSettingsControls();
    }
    if (typeof refreshStorageUsage === 'function') {
      void refreshStorageUsage();
    }
  }
  if (targetTab === 'chat' && typeof initChatTab === 'function') {
    initChatTab().catch((error) => console.error('Failed to initialize chat tab:', error));
  }
}

function openSettingsAtAiAddons() {
  activateTab('settings');
  const section = document.getElementById('ai-addons-settings');
  if (section) {
    section.scrollIntoView({ block: 'start', behavior: getPreferredScrollBehavior() });
  }
}

function openSettingsAtDiarizationAddon() {
  openSettingsAtAiAddons();
  const card = document.getElementById('diarization-addon-card');
  if (!card) {
    return;
  }
  if (typeof card.scrollIntoView === 'function') {
    card.scrollIntoView({ block: 'nearest', behavior: getPreferredScrollBehavior() });
  }
  const setupBtn = document.getElementById('setup-diarization-btn');
  if (setupBtn && !setupBtn.disabled && typeof setupBtn.focus === 'function') {
    setupBtn.focus();
  } else if (typeof card.focus === 'function') {
    card.focus();
  }
}

// The one button that repairs the add-on, else the card. With several models to
// download there is no main button, so the user chooses from the card.
function getSummaryAddonFocusTarget(card) {
  const setupBtn = document.getElementById('setup-summary-btn');
  if (setupBtn && !setupBtn.hidden && !setupBtn.disabled) {
    return setupBtn;
  }
  if (usableSummaryModels().length > 0) {
    return card;
  }
  const repairButtons = card.querySelectorAll('[data-library-section="installed"] .btn-primary, [data-library-section="needs-attention"] .btn-primary');
  return [...repairButtons].find((button) => !button.disabled) || card;
}

function openSettingsAtSummaryAddon() {
  const firstOpening = !initSettingsTab.promise;
  activateTab('settings');
  const card = document.getElementById('summary-addon-card');
  const cardShown = Boolean(card && !card.hidden);
  const place = cardShown ? card : document.getElementById('ai-addons-settings');
  if (!place) {
    return;
  }
  // The first opening jumps: a smooth scroll stops short when the cards above are drawn meanwhile,
  // while the browser keeps a place it has reached.
  place.scrollIntoView({ block: 'start', behavior: firstOpening ? 'auto' : getPreferredScrollBehavior() });
  const focusTarget = () => {
    const target = cardShown ? getSummaryAddonFocusTarget(card) : place;
    if (target === place && !place.hasAttribute('tabindex')) {
      place.setAttribute('tabindex', '-1');
    }
    target.focus({ preventScroll: true });
    return target;
  };
  const firstTarget = focusTarget();
  if (!initSettingsTab.promise) {
    return;
  }
  // The first opening draws the models late, which can also remove the button that has the focus.
  initSettingsTab.promise.then(() => {
    const active = document.activeElement;
    const focusIsFree = !active || active === document.body || active === firstTarget;
    if (focusIsFree && document.getElementById('settings-tab').classList.contains('active')) {
      focusTarget();
    }
  }, () => {});
}

/** The button that repairs the engine, when it can be used. */
function getTranscriptionRepairButton(engine) {
  const buttons = engine === ENGINE_QWEN3_ASR
    ? [...(document.getElementById('qwen-model-list')?.querySelectorAll('button') || [])].filter((button) => (
      button.dataset.qwenAction === 'repair'
      && button.dataset.modelId === normalizeQwenModelId(transcriptionEnginePreferences.qwen3Asr?.modelId)
    ))
    : [document.getElementById('parakeet-repair-btn')];
  return buttons.find((button) => button && !button.hidden && !button.disabled) || null;
}

/**
 * Settings > Transcription. `engine` shows the tab of an engine that a message named; without it the user
 * chooses, so neither a tab nor a button of one engine is picked.
 */
function openSettingsAtTranscription({ focusRepair = false, engine = '' } = {}) {
  const firstOpening = !initSettingsTab.promise;
  activateTab('settings');
  const section = document.getElementById('transcription-settings');
  if (!section) {
    return;
  }
  // The first opening jumps, as in openSettingsAtSummaryAddon.
  section.scrollIntoView({ block: 'start', behavior: firstOpening ? 'auto' : getPreferredScrollBehavior() });
  const focusTarget = () => {
    if (engine) setSettingsTranscriptionTab(engine);
    const target = (focusRepair && getTranscriptionRepairButton(engine)) || section;
    target.focus({ preventScroll: true });
    return target;
  };
  const firstTarget = focusTarget();
  if (!initSettingsTab.promise) {
    return;
  }
  // The first opening reads the engine status late, and only then draws the Repair button.
  initSettingsTab.promise.then(() => {
    const active = document.activeElement;
    const focusIsFree = !active || active === document.body || active === firstTarget;
    if (focusIsFree && document.getElementById('settings-tab').classList.contains('active')) {
      focusTarget();
    }
  }, () => {});
}

function focusTabHeading(targetTab) {
  const pane = document.getElementById(`${targetTab}-tab`);
  if (!pane) {
    return;
  }
  const heading = pane.querySelector('h2, h3');
  if (!heading) {
    return;
  }
  if (!heading.hasAttribute('tabindex')) {
    heading.setAttribute('tabindex', '-1');
  }
  heading.focus({ preventScroll: true });
}

function activateTabAndFocusHeading(targetTab) {
  activateTab(targetTab);
  focusTabHeading(targetTab);
}

function canRunKeyboardRecordingCommand(action) {
  if (action === 'start-recording') {
    return isRecordingCommandAdmitted('start');
  }
  if (action === 'stop-recording') {
    return isRecordingCommandAdmitted('stop');
  }
  return false;
}

function isRecordingCommandAdmitted(action) {
  if (!recordingHydrated || rendererQuitCommitted || isInitializing) {
    return false;
  }
  if (recoveryPromptOpen) {
    return false;
  }
  if (!recordBtn || recordBtn.disabled) {
    return false;
  }
  if (action === 'start') {
    return getRecordButtonAction(recordingState) === 'start';
  }
  if (action === 'stop') {
    return getRecordButtonAction(recordingState) === 'stop';
  }
  return false;
}

function isKeyboardShortcutDialogOpen() {
  if (recoveryPromptOpen || isHistoryTitleEditorOpen()) {
    return true;
  }
  if (recordModeMenu && !recordModeMenu.hidden) {
    return true;
  }
  if (typeof document === 'undefined' || !document.querySelectorAll) {
    return false;
  }
  const openModal = Array.from(document.querySelectorAll('.modal-overlay')).some(
    (modal) => !modal.classList.contains('hidden'),
  );
  return openModal;
}

function handleKeyboardShortcut(event) {
  const action = resolveKeyboardShortcutAction(event, { platform: getRendererPlatform() });
  if (!action) {
    return;
  }
  if (shouldSuppressKeyboardShortcut(event, {
    isMenuOpen: Boolean(recordModeMenu && !recordModeMenu.hidden),
    isDialogOpen: isKeyboardShortcutDialogOpen(),
  })) {
    return;
  }
  if (action === 'goto-record' || action === 'goto-history' || action === 'goto-chat' || action === 'goto-settings') {
    event.preventDefault();
    const targetTab = action === 'goto-record'
      ? 'record'
      : action === 'goto-history'
        ? 'history'
        : action === 'goto-chat'
          ? 'chat'
          : 'settings';
    activateTabAndFocusHeading(targetTab);
    return;
  }
  if (action === 'focus-history-search') {
    event.preventDefault();
    if (typeof activateTab === 'function') {
      activateTab('history');
    }
    const searchInput = typeof document !== 'undefined' && typeof document.getElementById === 'function'
      ? document.getElementById('meeting-search')
      : null;
    if (searchInput) {
      if (typeof searchInput.focus === 'function') searchInput.focus();
      if (typeof searchInput.select === 'function') searchInput.select();
    }
    return;
  }
  if (action === 'start-recording' || action === 'stop-recording') {
    if (!canRunKeyboardRecordingCommand(action)) {
      return;
    }
    event.preventDefault();
    if (action === 'start-recording') {
      const mode = typeof getDefaultCaptureMode === 'function' ? getDefaultCaptureMode() : 'mic-and-desktop';
      void startRecording(mode);
    } else {
      void stopRecording();
    }
  }
}

function applyKeyboardShortcutDiscovery() {
  const platform = getRendererPlatform();
  const displays = {
    'goto-record': getKeyboardShortcutDisplay('goto-record', { platform }),
    'goto-history': getKeyboardShortcutDisplay('goto-history', { platform }),
    'goto-chat': getKeyboardShortcutDisplay('goto-chat', { platform }),
    'goto-settings': getKeyboardShortcutDisplay('goto-settings', { platform }),
    'start-recording': getKeyboardShortcutDisplay('start-recording', { platform }),
    'stop-recording': getKeyboardShortcutDisplay('stop-recording', { platform }),
    'focus-history-search': getKeyboardShortcutDisplay('focus-history-search', { platform }),
  };
  const railRecord = document.querySelector('.rail-btn[data-tab="record"]');
  if (railRecord) {
    railRecord.setAttribute('aria-keyshortcuts', getKeyboardShortcutAria('goto-record', { platform }));
    railRecord.title = `Record page (${displays['goto-record']})`;
  }
  const railHistory = document.querySelector('.rail-btn[data-tab="history"]');
  if (railHistory) {
    railHistory.setAttribute('aria-keyshortcuts', getKeyboardShortcutAria('goto-history', { platform }));
    railHistory.title = `History (${displays['goto-history']})`;
  }
  const railChat = document.querySelector('.rail-btn[data-tab="chat"]');
  if (railChat) {
    railChat.setAttribute('aria-keyshortcuts', getKeyboardShortcutAria('goto-chat', { platform }));
    railChat.title = `Chat (${displays['goto-chat']})`;
  }
  const railSettings = document.querySelector('.rail-btn[data-tab="settings"]');
  if (railSettings) {
    railSettings.setAttribute('aria-keyshortcuts', getKeyboardShortcutAria('goto-settings', { platform }));
    railSettings.title = `Settings (${displays['goto-settings']})`;
  }
  if (recordBtn) {
    const startDisplay = displays['start-recording'];
    const stopDisplay = displays['stop-recording'];
    recordBtn.setAttribute('aria-keyshortcuts', `${getKeyboardShortcutAria('start-recording', { platform })} ${getKeyboardShortcutAria('stop-recording', { platform })}`);
    recordBtn.title = `Start Recording (${startDisplay}) / Stop (${stopDisplay})`;
  }
  const searchInput = document.getElementById('meeting-search');
  if (searchInput) {
    searchInput.setAttribute('aria-keyshortcuts', getKeyboardShortcutAria('focus-history-search', { platform }));
  }
  const searchShortcutHint = document.getElementById('meeting-search-shortcut-hint');
  if (searchShortcutHint) {
    searchShortcutHint.textContent = platform === 'darwin' ? '⌘F' : 'Ctrl+F';
  }
  const shortcutsTable = document.getElementById('keyboard-shortcuts-table');
  if (shortcutsTable && typeof getKeyboardShortcutBindings === 'function') {
    const bindings = getKeyboardShortcutBindings({ platform });
    if (Array.isArray(bindings) && bindings.length > 0) {
      shortcutsTable.replaceChildren();
      for (const binding of bindings) {
        const row = document.createElement('div');
        row.className = 'info-row';
        row.setAttribute('role', 'row');
        const label = document.createElement('span');
        label.className = 'info-label';
        label.setAttribute('role', 'cell');
        label.textContent = binding.label;
        const value = document.createElement('span');
        value.className = 'info-value';
        value.setAttribute('role', 'cell');
        value.setAttribute('data-shortcut-display', binding.action);
        value.textContent = binding.display;
        row.append(label, value);
        shortcutsTable.appendChild(row);
      }
    }
  }
  document.querySelectorAll('[data-shortcut-display]').forEach((el) => {
    const action = el.getAttribute('data-shortcut-display');
    if (action && displays[action]) {
      el.textContent = displays[action];
    }
  });
  const note = document.getElementById('keyboard-shortcuts-note');
  if (note) {
    note.textContent = 'Works while AvaNevis is focused. Start Recording captures mic and desktop audio; use its dropdown menu for single-source modes.';
  }
}

function setupKeyboardShortcuts() {
  if (setupKeyboardShortcuts._bound) {
    return;
  }
  setupKeyboardShortcuts._bound = true;
  document.addEventListener('keydown', handleKeyboardShortcut);
  applyKeyboardShortcutDiscovery();
  document.querySelectorAll('.settings-subnav a[href^="#"]').forEach((link) => {
    link.addEventListener('click', (event) => {
      const targetId = link.getAttribute('href').slice(1);
      const section = document.getElementById(targetId);
      if (!section) {
        return;
      }
      event.preventDefault();
      activateTab('settings');
      section.scrollIntoView({ block: 'start', behavior: getPreferredScrollBehavior() });
      const heading = section.querySelector('h3');
      if (heading) {
        if (!heading.hasAttribute('tabindex')) {
          heading.setAttribute('tabindex', '-1');
        }
        heading.focus({ preventScroll: true });
      }
    });
  });
}

// Tab switching
function setupTabs() {
  const tabButtons = document.querySelectorAll('.tab-btn');
  const railButtons = document.querySelectorAll('.rail-btn[data-tab]');
  const allNavButtons = [...tabButtons, ...railButtons];

  allNavButtons.forEach((button) => {
    button.addEventListener('click', () => {
      activateTab(button.dataset.tab);
    });
  });

  const activePane = document.querySelector('.tab-pane.active');
  const initialTab = activePane && typeof activePane.id === 'string' && activePane.id.endsWith('-tab')
    ? activePane.id.slice(0, -4)
    : 'record';
  const setupSection = document.querySelector('.setup-section.compact');
  if (setupSection) {
    setupSection.hidden = initialTab !== 'record';
  }
}
