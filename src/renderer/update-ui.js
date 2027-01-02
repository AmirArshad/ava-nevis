// App updates: the indicator, the popover and the Settings card.

// ============================================================================
// Phase 3: Non-Intrusive In-App Auto-Updater UX
// ============================================================================

let updateUiState = null;
let updateStateSeq = -1;
let updatePopoverOpen = false;
let dismissedUpdateVersion = null;
let updateAiConfirmPending = false;
/** Why the last button did nothing, until the next one or a new status. */
let updateActionProblem = null;
let lastRenderedReleaseNotesKey = null;
const UPDATE_SYSTEM_NAMES = { win32: 'Windows', darwin: 'macOS', linux: 'Linux' };
let lastAnnouncedUpdateStatus = null;
let updateManualCopyTimer = null;
let updateUiWired = false;

function isRecordingActiveForUpdate() {
  return recordingState !== 'idle' && recordingState !== 'transcribing';
}

function initUpdateUi() {
  if (!updateUiWired) {
    updateUiWired = true;

    const railBtn = document.getElementById('rail-update-btn');
    const popoverCloseBtn = document.getElementById('update-popover-close');
    const popoverPrimaryBtn = document.getElementById('update-popover-primary-btn');
    const popoverSecondaryBtn = document.getElementById('update-popover-secondary-btn');
    const popoverTertiaryBtn = document.getElementById('update-popover-tertiary-btn');
    const aiConfirmRestartBtn = document.getElementById('update-ai-confirm-restart');
    const aiConfirmWaitBtn = document.getElementById('update-ai-confirm-wait');
    const manualCopyBtn = document.getElementById('update-popover-manual-copy');
    const settingsPrimaryBtn = document.getElementById('update-settings-primary-btn');
    const settingsGithubBtn = document.getElementById('update-settings-github-btn');
    const autoDownloadToggle = document.getElementById('auto-download-updates-toggle');

    if (railBtn) {
      railBtn.addEventListener('click', () => {
        if (updatePopoverOpen) {
          closeUpdatePopover({ returnFocus: false });
        } else {
          openUpdatePopover({ focus: true });
        }
      });
    }

    if (popoverCloseBtn) {
      popoverCloseBtn.addEventListener('click', () => {
        closeUpdatePopover({ returnFocus: true });
      });
    }

    if (popoverPrimaryBtn) {
      popoverPrimaryBtn.addEventListener('click', () => {
        void handleUpdateAction(popoverPrimaryBtn.dataset.action || '');
      });
    }

    if (popoverSecondaryBtn) {
      popoverSecondaryBtn.addEventListener('click', () => {
        void handleUpdateAction(popoverSecondaryBtn.dataset.action || '');
      });
    }

    if (popoverTertiaryBtn) {
      popoverTertiaryBtn.addEventListener('click', () => {
        void handleUpdateAction(popoverTertiaryBtn.dataset.action || '');
      });
    }

    if (aiConfirmRestartBtn) {
      aiConfirmRestartBtn.addEventListener('click', () => {
        void handleInstallUpdateNow({ confirmAiInterrupt: true });
      });
    }

    if (aiConfirmWaitBtn) {
      aiConfirmWaitBtn.addEventListener('click', () => {
        closeUpdateAiQuestion();
      });
    }

    if (manualCopyBtn) {
      manualCopyBtn.addEventListener('click', () => {
        void handleCopyManualInstallCommand();
      });
    }

    if (settingsPrimaryBtn) {
      settingsPrimaryBtn.addEventListener('click', () => {
        void handleUpdateAction(settingsPrimaryBtn.dataset.action || '');
      });
    }

    if (settingsGithubBtn) {
      settingsGithubBtn.addEventListener('click', () => {
        void handleUpdateAction('github');
      });
    }

    if (autoDownloadToggle) {
      autoDownloadToggle.addEventListener('change', (event) => {
        void saveUpdateSwitch(event, 'setAutoDownloadUpdates');
      });
    }
    setupUpdateCheckSwitch();

    const changes = document.getElementById('update-popover-changes');
    changes?.addEventListener('toggle', () => {
      const toggle = document.getElementById('update-popover-changes-toggle');
      if (toggle) toggle.textContent = changes.open ? 'Hide all changes' : 'Show all changes';
    });

    const closeOnEscape = (event) => {
      if (event.key !== 'Escape' || !updatePopoverOpen || event.defaultPrevented) return;
      event.preventDefault();
      // The next Escape closes the recording on Home; this one is the panel's.
      event.stopPropagation();
      closeUpdatePopover({ returnFocus: true });
    };
    document.getElementById('update-popover')?.addEventListener('keydown', closeOnEscape);
    railBtn?.addEventListener('keydown', closeOnEscape);
    // The panel also opens by itself, with the focus elsewhere.
    document.addEventListener('keydown', closeOnEscape);
    registerCleanup(() => document.removeEventListener('keydown', closeOnEscape));

    const closeOutside = (event) => {
      if (!updatePopoverOpen) {
        return;
      }
      const popover = document.getElementById('update-popover');
      const railButton = document.getElementById('rail-update-btn');
      if (popover && popover.contains(event.target)) {
        return;
      }
      if (railButton && railButton.contains(event.target)) {
        return;
      }
      closeUpdatePopover({ returnFocus: false });
    };
    for (const type of ['pointerdown', 'focusin']) {
      document.addEventListener(type, closeOutside);
      registerCleanup(() => document.removeEventListener(type, closeOutside));
    }
    registerCleanup(() => {
      if (updateManualCopyTimer) {
        clearTimeout(updateManualCopyTimer);
        updateManualCopyTimer = null;
      }
    });
  }

  if (typeof window.electronAPI?.onUpdateStateChanged === 'function') {
    registerCleanup(window.electronAPI.onUpdateStateChanged((nextState) => {
      applyIncomingUpdateState(nextState, { isHydration: false });
    }));
  }

  if (typeof window.electronAPI?.getUpdateState === 'function') {
    window.electronAPI.getUpdateState()
      .then((initialState) => {
        applyIncomingUpdateState(initialState, { isHydration: true });
      })
      .catch((error) => {
        console.warn('Could not hydrate update state:', error);
      });
  }

  renderUpdateUi();
}

/** True when `state` tells of a failure that `before` did not have. */
function hasNewUpdateError(before, state) {
  return state?.status === 'error' && (before?.status !== 'error' || before.error?.message !== state.error?.message);
}

function applyIncomingUpdateState(nextState, { isHydration = false } = {}) {
  if (!shouldAcceptUpdateState(updateStateSeq, nextState)) {
    return;
  }

  const prevState = updateUiState;
  updateStateSeq = Number(nextState.seq);
  updateUiState = nextState;

  // A sentence about a switch or a button belongs to the moment it failed in.
  if (prevState && (prevState.status !== nextState.status || hasNewUpdateError(prevState, nextState))) {
    clearUpdateSwitchProblem();
    updateActionProblem = null;
  }

  if (nextState.status !== 'ready-to-install') {
    updateAiConfirmPending = false;
  }

  if (!isHydration && nextState.status === 'ready-to-install') {
    dismissedUpdateVersion = null;
  }

  if (
    !isHydration
    && shouldAutoSurfaceUpdatePopover(prevState, nextState, {
      isRecordingActive: isRecordingActiveForUpdate(),
      dismissedVersion: dismissedUpdateVersion,
    })
  ) {
    openUpdatePopover({ focus: false });
  }

  renderUpdateUi();
}

function openUpdatePopover({ focus = true } = {}) {
  const popover = document.getElementById('update-popover');
  const railBtn = document.getElementById('rail-update-btn');
  if (!popover) {
    return;
  }
  updatePopoverOpen = true;
  popover.hidden = false;
  if (railBtn) {
    railBtn.setAttribute('aria-expanded', 'true');
  }
  renderUpdateUi();
  if (focus) {
    const titleEl = document.getElementById('update-popover-title');
    if (titleEl && typeof titleEl.focus === 'function') {
      titleEl.focus();
    }
  }
}

function focusFallbackAfterUpdateSurfaceClose() {
  const settingsTab = document.getElementById('settings-tab');
  const settingsPrimaryBtn = document.getElementById('update-settings-primary-btn');
  if (
    settingsTab
    && settingsTab.classList.contains('active')
    && settingsPrimaryBtn
    && !settingsPrimaryBtn.disabled
    && typeof settingsPrimaryBtn.focus === 'function'
  ) {
    settingsPrimaryBtn.focus();
    return;
  }
  const settingsRailBtn = document.querySelector('.rail-btn[data-tab="settings"]');
  if (settingsRailBtn && typeof settingsRailBtn.focus === 'function') {
    settingsRailBtn.focus();
  }
}

function closeUpdatePopover({ returnFocus = false, markDismissed = false } = {}) {
  const popover = document.getElementById('update-popover');
  const railBtn = document.getElementById('rail-update-btn');
  updatePopoverOpen = false;
  updateActionProblem = null;
  if (popover) {
    popover.hidden = true;
  }
  const changes = document.getElementById('update-popover-changes');
  if (changes) changes.open = false;
  if (railBtn) {
    railBtn.setAttribute('aria-expanded', 'false');
  }
  if (markDismissed && updateUiState && updateUiState.availableVersion) {
    dismissedUpdateVersion = String(updateUiState.availableVersion);
  }
  renderUpdateUi();
  if (returnFocus) {
    if (railBtn && !railBtn.hidden && typeof railBtn.focus === 'function') {
      railBtn.focus();
    } else {
      focusFallbackAfterUpdateSurfaceClose();
    }
  }
}

function applyUpdateButtonVariant(button, variant) {
  if (!button) {
    return;
  }
  button.classList.remove('btn-primary', 'btn-secondary', 'btn-update-ready');
  if (variant === 'ready') {
    button.classList.add('btn-update-ready');
  } else if (variant === 'secondary') {
    button.classList.add('btn-secondary');
  } else {
    button.classList.add('btn-primary');
  }
}

function renderUpdateRail(vm) {
  const railBtn = document.getElementById('rail-update-btn');
  if (railBtn) {
    const shouldShowRailBtn = Boolean(vm.rail.visible || updatePopoverOpen);
    if (
      !shouldShowRailBtn
      && !railBtn.hidden
      && (document.activeElement === railBtn || (typeof railBtn.contains === 'function' && railBtn.contains(document.activeElement)))
    ) {
      focusFallbackAfterUpdateSurfaceClose();
    }
    railBtn.hidden = !shouldShowRailBtn;
    railBtn.dataset.tone = vm.rail.tone;
    railBtn.setAttribute('aria-label', vm.rail.ariaLabel);
    railBtn.setAttribute('aria-expanded', updatePopoverOpen ? 'true' : 'false');

    const tooltip = document.getElementById('rail-update-tooltip');
    if (tooltip) {
      tooltip.textContent = vm.rail.tooltip;
    }

    const dot = document.getElementById('rail-update-dot');
    if (dot) {
      dot.hidden = !vm.rail.showDot;
    }

    const ring = document.getElementById('rail-update-ring');
    const ringFill = document.getElementById('rail-update-ring-fill');
    if (ring) {
      ring.toggleAttribute('hidden', !vm.rail.showRing);
    }
    if (ringFill) {
      ringFill.setAttribute('stroke-dasharray', String(vm.progress.ringDashArray));
      ringFill.setAttribute('stroke-dashoffset', String(vm.progress.ringDashOffset));
    }

    const iconArrow = document.getElementById('rail-update-icon-arrow');
    const iconReady = document.getElementById('rail-update-icon-ready');
    const iconSpinner = document.getElementById('rail-update-icon-spinner');
    const iconAlert = document.getElementById('rail-update-icon-alert');
    if (iconArrow) iconArrow.toggleAttribute('hidden', vm.rail.iconKind !== 'arrow-up');
    if (iconReady) iconReady.toggleAttribute('hidden', vm.rail.iconKind !== 'check-restart');
    if (iconSpinner) iconSpinner.toggleAttribute('hidden', vm.rail.iconKind !== 'spinner');
    if (iconAlert) iconAlert.toggleAttribute('hidden', vm.rail.iconKind !== 'alert');
  }
}

/** The notes are written only when they change, so that their place and what is opened stay. */
function renderUpdateNotes(vm) {
  const notesEl = document.getElementById('update-popover-notes');
  const summaryEl = document.getElementById('update-popover-notes-summary');
  const changesEl = document.getElementById('update-popover-changes');
  if (!notesEl) return;
  notesEl.hidden = !vm.popover.hasReleaseNotes;
  if (!vm.popover.hasReleaseNotes) return;
  const summary = String(updateUiState.releaseNotes);
  const changes = String(updateUiState.releaseChanges || '');
  const notesKey = JSON.stringify([vm.availableVersion, summary, changes]);
  if (notesKey === lastRenderedReleaseNotesKey) return;
  lastRenderedReleaseNotesKey = notesKey;
  const options = { markdownRenderHelpers: window.markdownRenderHelpers };
  renderSafeReleaseNotes(summaryEl, summary, options);
  renderSafeReleaseNotes(document.getElementById('update-popover-changes-text'), changes, options);
  if (changesEl) {
    changesEl.hidden = !changes;
    changesEl.open = false;
  }
}

function renderUpdatePopover(vm) {
  const popover = document.getElementById('update-popover');
  const chip = document.getElementById('update-status-chip');
  const chipLabel = document.getElementById('update-status-chip-label');
  const titleDot = document.getElementById('update-popover-title-dot');
  const titleEl = document.getElementById('update-popover-title');
  const subtitleEl = document.getElementById('update-popover-subtitle');
  const versionBadge = document.getElementById('update-popover-version');
  const progressBlock = document.getElementById('update-popover-progress');
  const progressTrack = document.getElementById('update-popover-progress-track');
  const progressFill = document.getElementById('update-popover-progress-fill');
  const progressPercent = document.getElementById('update-popover-progress-percent');
  const progressBytes = document.getElementById('update-popover-progress-bytes');
  const progressSpeed = document.getElementById('update-popover-progress-speed');
  const busyNotice = document.getElementById('update-popover-busy-notice');
  const aiConfirm = document.getElementById('update-popover-ai-confirm');
  const manualBlock = document.getElementById('update-popover-manual');
  const manualGuidance = document.getElementById('update-popover-manual-guidance');
  const manualCmd = document.getElementById('update-popover-manual-cmd');
  const errorBlock = document.getElementById('update-popover-error');
  const errorText = document.getElementById('update-popover-error-text');
  const primaryBtn = document.getElementById('update-popover-primary-btn');
  const secondaryBtn = document.getElementById('update-popover-secondary-btn');
  const tertiaryBtn = document.getElementById('update-popover-tertiary-btn');
  const liveRegion = document.getElementById('update-popover-live');

  if (popover) {
    popover.dataset.compact = vm.popover.compact ? 'true' : 'false';
  }
  if (chip) {
    chip.dataset.tone = vm.popover.tone;
    chip.hidden = !vm.popover.chipLabel;
  }
  if (chipLabel) chipLabel.textContent = vm.popover.chipLabel;
  if (titleDot) {
    titleDot.dataset.tone = vm.popover.tone;
    titleDot.hidden = !vm.popover.showTitleDot;
  }
  if (titleEl) titleEl.textContent = vm.popover.title;
  if (subtitleEl) {
    subtitleEl.textContent = vm.popover.subtitle || '';
    subtitleEl.hidden = !vm.popover.subtitle;
  }
  if (versionBadge) {
    versionBadge.textContent = vm.popover.versionDelta;
    versionBadge.hidden = !vm.popover.versionDelta;
  }

  renderUpdateNotes(vm);

  if (progressBlock) {
    progressBlock.hidden = !vm.popover.showProgress;
  }
  if (progressTrack) {
    progressTrack.setAttribute('aria-valuenow', String(Math.round(vm.progress.percent)));
  }
  if (progressFill) {
    progressFill.style.width = `${vm.progress.percent}%`;
  }
  if (progressPercent) progressPercent.textContent = vm.progress.percentText;
  if (progressBytes) progressBytes.textContent = vm.progress.transferredText;
  if (progressSpeed) progressSpeed.textContent = vm.progress.speedText;

  if (busyNotice) {
    busyNotice.hidden = !vm.popover.showRecordingNotice;
  }
  if (aiConfirm) {
    aiConfirm.hidden = !vm.popover.showAiConfirm;
  }
  if (manualBlock) {
    manualBlock.hidden = !vm.popover.showManualPackage;
    if (manualGuidance) manualGuidance.textContent = vm.popover.manualGuidance;
    if (manualCmd) manualCmd.textContent = vm.popover.manualInstallCommand;
  }
  if (errorBlock) {
    errorBlock.hidden = !vm.popover.showError;
    // Written only when it changes, so that a render does not make it be read again.
    if (errorText && errorText.textContent !== vm.popover.errorMessage) errorText.textContent = vm.popover.errorMessage;
    setErrorDetailsAfter(errorBlock, vm.popover.errorDetails);
  }

  if (primaryBtn) {
    primaryBtn.hidden = !vm.popover.primaryAction.visible;
    primaryBtn.textContent = vm.popover.primaryAction.label;
    primaryBtn.disabled = Boolean(vm.popover.primaryAction.disabled);
    primaryBtn.dataset.action = vm.popover.primaryAction.action || '';
    applyUpdateButtonVariant(primaryBtn, vm.popover.primaryAction.variant);
  }
  if (secondaryBtn) {
    secondaryBtn.hidden = !vm.popover.secondaryAction.visible;
    secondaryBtn.textContent = vm.popover.secondaryAction.label;
    secondaryBtn.disabled = Boolean(vm.popover.secondaryAction.disabled);
    secondaryBtn.dataset.action = vm.popover.secondaryAction.action || '';
  }
  if (tertiaryBtn) {
    tertiaryBtn.hidden = !vm.popover.tertiaryAction.visible;
    tertiaryBtn.textContent = vm.popover.tertiaryAction.label;
    tertiaryBtn.dataset.action = vm.popover.tertiaryAction.action || '';
  }

  if (liveRegion && vm.status !== lastAnnouncedUpdateStatus) {
    lastAnnouncedUpdateStatus = vm.status;
    if (vm.status !== 'idle' && vm.status !== 'downloading') {
      liveRegion.textContent = vm.popover.announcement;
    }
  }
}

function renderUpdateSettingsCard(vm) {
  const settingsBadge = document.getElementById('update-settings-badge');
  const settingsDescription = document.getElementById('update-settings-description');
  const settingsVersion = document.getElementById('update-settings-version');
  const settingsMode = document.getElementById('update-settings-mode');
  const settingsLastCheckedRow = document.getElementById('update-settings-last-checked-row');
  const settingsLastChecked = document.getElementById('update-settings-last-checked');
  const settingsProgress = document.getElementById('update-settings-progress');
  const settingsProgressTrack = document.getElementById('update-settings-progress-track');
  const settingsProgressFill = document.getElementById('update-settings-progress-fill');
  const settingsProgressPercent = document.getElementById('update-settings-progress-percent');
  const settingsProgressBytes = document.getElementById('update-settings-progress-bytes');
  const settingsProgressSpeed = document.getElementById('update-settings-progress-speed');
  const settingsBusyNotice = document.getElementById('update-settings-busy-notice');
  const settingsError = document.getElementById('update-settings-error');
  const settingsActions = document.getElementById('update-settings-actions');
  const settingsPrimaryBtn = document.getElementById('update-settings-primary-btn');
  const settingsGithubBtn = document.getElementById('update-settings-github-btn');
  const settingsAutoDownloadRow = document.getElementById('update-settings-auto-download-row');
  const autoDownloadToggle = document.getElementById('auto-download-updates-toggle');
  const autoDownloadHint = document.getElementById('auto-download-updates-hint');

  if (vm.settings.isStoreManaged && updatePopoverOpen) {
    closeUpdatePopover({ returnFocus: false });
  }
  if (settingsBadge) {
    settingsBadge.textContent = vm.settings.badgeText;
    settingsBadge.className = `setting-badge ${vm.settings.badgeTone}`;
  }
  if (settingsDescription && vm.settings.descriptionText) {
    settingsDescription.textContent = vm.settings.descriptionText;
  }
  if (settingsVersion) {
    settingsVersion.textContent = vm.settings.versionText;
  }
  if (settingsMode) {
    settingsMode.textContent = vm.settings.modeText;
  }
  if (settingsLastCheckedRow) {
    settingsLastCheckedRow.hidden = vm.settings.showLastChecked === false;
  }
  if (settingsLastChecked) {
    settingsLastChecked.textContent = vm.settings.lastCheckedText;
  }
  if (settingsProgress) {
    settingsProgress.hidden = !vm.settings.showProgress;
  }
  if (settingsProgressTrack) {
    settingsProgressTrack.setAttribute('aria-valuenow', String(Math.round(vm.progress.percent)));
  }
  if (settingsProgressFill) {
    settingsProgressFill.style.width = `${vm.progress.percent}%`;
  }
  if (settingsProgressPercent) settingsProgressPercent.textContent = vm.progress.percentText;
  if (settingsProgressBytes) settingsProgressBytes.textContent = vm.progress.transferredText;
  if (settingsProgressSpeed) settingsProgressSpeed.textContent = vm.progress.speedText;

  if (settingsBusyNotice) {
    settingsBusyNotice.hidden = !vm.settings.showRecordingNotice;
  }
  if (settingsError) {
    settingsError.hidden = !vm.settings.showError;
    // Written only when it changes: it is an alert, and each write can be read aloud again.
    if (settingsError.textContent !== vm.settings.errorMessage) {
      settingsError.textContent = vm.settings.errorMessage;
    }
    setErrorDetailsAfter(settingsError, vm.settings.errorDetails);
  }
  if (settingsActions) {
    settingsActions.hidden = vm.settings.showActions === false;
  }
  if (settingsPrimaryBtn) {
    settingsPrimaryBtn.hidden = vm.settings.primaryAction.visible === false;
    settingsPrimaryBtn.textContent = vm.settings.primaryAction.label;
    settingsPrimaryBtn.disabled = Boolean(vm.settings.primaryAction.disabled);
    settingsPrimaryBtn.dataset.action = vm.settings.primaryAction.action || '';
    applyUpdateButtonVariant(settingsPrimaryBtn, vm.settings.primaryAction.variant);
  }
  if (settingsGithubBtn) {
    settingsGithubBtn.hidden = vm.settings.showGithubLink === false;
    settingsGithubBtn.disabled = Boolean(vm.settings.isStoreManaged);
  }
  if (settingsAutoDownloadRow) {
    settingsAutoDownloadRow.hidden = vm.settings.showAutoDownloadRow === false;
  }
  if (autoDownloadToggle) {
    autoDownloadToggle.checked = vm.settings.autoDownload.checked;
    autoDownloadToggle.disabled = vm.settings.autoDownload.disabled;
  }
  if (autoDownloadHint) {
    autoDownloadHint.textContent = vm.settings.autoDownload.hint;
  }
  renderUpdateCheckSwitch(vm.settings.autoCheck);
}

function renderUpdateUi() {
  const vm = buildUpdateViewModel(updateUiState || {}, {
    isRecordingActive: isRecordingActiveForUpdate(),
    dismissedVersion: dismissedUpdateVersion,
    aiConfirmPending: updateAiConfirmPending,
    settingsProblem: updateSwitchProblem,
    actionProblem: updateActionProblem,
    systemName: UPDATE_SYSTEM_NAMES[getRendererPlatform()],
  });

  // Surface 1: Left-rail indicator
  renderUpdateRail(vm);

  // Surface 2: Anchored popover
  renderUpdatePopover(vm);

  // Surface 3: Settings -> Updates card
  renderUpdateSettingsCard(vm);
  if (typeof renderSettingsLinkSigns === 'function') renderSettingsLinkSigns();
}

/** Takes the question about running work away and keeps the focus in the popover. */
function closeUpdateAiQuestion() {
  if (!updateAiConfirmPending) return;
  updateAiConfirmPending = false;
  renderUpdateUi();
  if (!updatePopoverOpen) return;
  const primaryBtn = document.getElementById('update-popover-primary-btn');
  if (primaryBtn && !primaryBtn.hidden && !primaryBtn.disabled) {
    primaryBtn.focus();
  } else {
    document.getElementById('update-popover-title')?.focus();
  }
}

/** Emptied before each try, so that the same sentence is read again if it fails again. An older failed switch goes too. */
function setUpdateActionProblem(problem) {
  clearUpdateSwitchProblem();
  updateActionProblem = problem;
  renderUpdateUi();
}

const UPDATE_ACTION_FAILURES = {
  check: 'The check for updates could not be started. Try again.',
  retry: 'The check for updates could not be started. Try again.',
  download: 'The update could not be downloaded. Try again.',
  cancel: 'The download could not be cancelled. Try again.',
  github: 'The page on GitHub could not be opened. Try again.',
};

/** The failure of a started download or install, which main also put into its state. A refusal is no such failure. */
function readFailedUpdateStep(result) {
  const error = result?.state?.error;
  if (!error || error.code !== result.code || error.message !== result.message) return null;
  const { errorMessage, errorDetails } = buildUpdateViewModel(result.state).settings;
  return { message: errorMessage, details: errorDetails };
}

async function handleUpdateAction(action) {
  setUpdateActionProblem(null);
  try {
    switch (action) {
      case 'check':
      case 'retry': {
        if (typeof window.electronAPI?.checkForUpdates === 'function') {
          const nextState = await window.electronAPI.checkForUpdates();
          applyIncomingUpdateState(nextState, { isHydration: false });
        }
        break;
      }
      case 'download': {
        if (typeof window.electronAPI?.downloadUpdate === 'function') {
          const before = updateUiState;
          const result = await window.electronAPI.downloadUpdate();
          if (result && result.state) {
            applyIncomingUpdateState(result.state, { isHydration: false });
          }
          // A download that began and failed has its reason in the new status.
          const hasReason = readFailedUpdateStep(result) || hasNewUpdateError(before, updateUiState);
          if (result?.ok === false && !hasReason) setUpdateActionProblem(result.message || UPDATE_ACTION_FAILURES.download);
        }
        break;
      }
      case 'cancel': {
        if (typeof window.electronAPI?.cancelUpdateDownload === 'function') {
          const result = await window.electronAPI.cancelUpdateDownload();
          if (result && result.state) {
            applyIncomingUpdateState(result.state, { isHydration: false });
          }
        }
        break;
      }
      case 'install': {
        await handleInstallUpdateNow({ confirmAiInterrupt: false });
        break;
      }
      case 'github': {
        if (typeof window.electronAPI?.openUpdateReleasePage === 'function') {
          await window.electronAPI.openUpdateReleasePage();
        }
        break;
      }
      case 'later': {
        closeUpdatePopover({ returnFocus: true, markDismissed: true });
        break;
      }
      default:
        break;
    }
  } catch (error) {
    console.error(`Update action "${action}" failed:`, error);
    addLog(`Update action failed: ${error.message || error}`, 'error');
    setUpdateActionProblem(UPDATE_ACTION_FAILURES[action] || window.errorMessageHelpers.GENERAL_ERROR_SENTENCE);
  }
}

const UPDATE_INSTALL_FAILURE = 'The update could not be installed. Try again.';

async function handleInstallUpdateNow({ confirmAiInterrupt = false } = {}) {
  if (isRecordingActiveForUpdate()) {
    renderUpdateUi();
    return;
  }
  if (typeof window.electronAPI?.installUpdateNow !== 'function') {
    return;
  }
  setUpdateActionProblem(null);
  try {
    const result = await window.electronAPI.installUpdateNow({ confirmAiInterrupt });
    if (result && result.state) {
      applyIncomingUpdateState(result.state, { isHydration: false });
    }
    if (result && !result.ok) {
      if (result.code === 'UPDATE_CONFIRM_AI_INTERRUPT') {
        updateAiConfirmPending = true;
        if (!updatePopoverOpen) {
          openUpdatePopover({ focus: false });
        } else {
          renderUpdateUi();
        }
        const aiConfirmWaitBtn = document.getElementById('update-ai-confirm-wait');
        if (aiConfirmWaitBtn && typeof aiConfirmWaitBtn.focus === 'function') {
          aiConfirmWaitBtn.focus();
        }
        return;
      }
      closeUpdateAiQuestion();
      const failure = readFailedUpdateStep(result);
      const problem = result.message || UPDATE_INSTALL_FAILURE;
      addLog(failure ? joinErrorDetails(failure.message, failure.details) : problem, 'warning');
      // The failure of the installer stands in the status, with its Details.
      if (!failure) setUpdateActionProblem(problem);
    }
  } catch (error) {
    console.error('Failed to install update:', error);
    addLog(`Failed to install update: ${error.message || error}`, 'error');
    closeUpdateAiQuestion();
    setUpdateActionProblem(UPDATE_INSTALL_FAILURE);
  }
}

async function handleCopyManualInstallCommand() {
  const copyBtn = document.getElementById('update-popover-manual-copy');
  const cmd = updateUiState && updateUiState.manualInstallCommand
    ? String(updateUiState.manualInstallCommand)
    : '';
  if (!cmd || !copyBtn) {
    return;
  }
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      await navigator.clipboard.writeText(cmd);
    }
    copyBtn.textContent = 'Copied';
    if (updateManualCopyTimer) {
      clearTimeout(updateManualCopyTimer);
    }
    updateManualCopyTimer = setTimeout(() => {
      copyBtn.textContent = 'Copy';
      updateManualCopyTimer = null;
    }, 2000);
  } catch (error) {
    console.warn('Could not copy manual install command:', error);
  }
}
