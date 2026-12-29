// Interrupted recordings: the banner and the recovery dialog.

const recoveryBannerEl = document.getElementById('recording-recovery-banner');
const recoveryBannerText = document.getElementById('recording-recovery-banner-text');
const recoveryBannerSpinner = document.getElementById('recording-recovery-banner-spinner');
const recoveryBannerPrimary = document.getElementById('recording-recovery-banner-primary');
const recoveryBannerSecondary = document.getElementById('recording-recovery-banner-secondary');
const recoveryModalEl = document.getElementById('recording-recovery-modal');
const recoveryModalTitle = document.getElementById('recording-recovery-title');
const recoveryModalBody = document.getElementById('recording-recovery-body');
const recoveryModalDetail = document.getElementById('recording-recovery-detail');
const recoveryModalCandidateList = document.getElementById('recording-recovery-candidate-list');
const recoveryModalFooter = document.getElementById('recording-recovery-footer');
const recoveryModalNowBtn = document.getElementById('recording-recovery-now-btn');
const recoveryModalLaterBtn = document.getElementById('recording-recovery-later-btn');
let recoveryState = {
  status: 'idle',
  candidates: [],
  totals: { count: 0, approxBytes: 0 },
  activeCandidateIndex: null,
  failed: [],
  promptEligible: false,
};
let recoveryQueryPromise = null;
let recoveryQueryNeedsRefresh = false;
let recoveryPromptClaimHeld = false;
let recoveryFocusRestoreEl = null;
let recoveryActionBusy = false;
/** What the question on the screen offers to save without its end. The state can change behind it. */
let recoveryPromptOffer = null;
/** The same for the banner. */
let recoveryBannerOffer = null;
/** Another question was open when this one was due. */
let recoveryQuestionWaits = false;
/** The capture folders whose lost file this window asked about. The settings keep it for the next starts. */
const savedFileGoneAsked = new Set();
let savedFileGoneQuestionOpen = false;
/** How many names the settings keep. shortcut: older ones are asked about again, raise it when someone has more */
const SAVED_FILE_GONE_TOLD_LIMIT = 200;

function updateRecordingRecoveryBanner() {
  // Everything that changes the banner also changes the rows of the same recordings in History.
  renderHistoryAttention();
  if (!recoveryBannerEl) {
    return;
  }
  const view = getRecoveryBannerView(
    recoveryState, recordingState, formatBytes, window.attentionHelpers.describeRecoveryFailure,
  );
  recoveryBannerOffer = view.offer ?? null;
  recoveryBannerEl.hidden = !view.visible || doesHistoryAttentionShowRecovery();
  recoveryBannerEl.classList.remove('available', 'recovering', 'error');
  if (view.modifier) {
    recoveryBannerEl.classList.add(view.modifier);
  }
  if (recoveryBannerText) {
    recoveryBannerText.textContent = view.text || '';
  }
  if (recoveryBannerSpinner) {
    recoveryBannerSpinner.hidden = !view.showSpinner;
  }
  if (recoveryBannerPrimary) {
    if (view.primaryAction) {
      recoveryBannerPrimary.hidden = false;
      recoveryBannerPrimary.textContent = view.primaryAction;
      recoveryBannerPrimary.disabled = recoveryActionBusy || recordingState !== 'idle';
    } else {
      recoveryBannerPrimary.hidden = true;
    }
  }
  if (recoveryBannerSecondary) {
    if (view.secondaryAction) {
      recoveryBannerSecondary.hidden = false;
      recoveryBannerSecondary.textContent = view.secondaryAction;
      recoveryBannerSecondary.disabled = recoveryActionBusy;
    } else {
      recoveryBannerSecondary.hidden = true;
    }
  }
}

/** Whoever closes another question calls this. A start that its answer lets go on comes first. */
function askWaitingRecoveryQuestion() {
  if (recoveryQuestionWaits) setTimeout(applyRecoveryPromptView, 0);
}

function applyRecoveryPromptView() {
  if (!recoveryModalEl) {
    return;
  }
  recoveryQuestionWaits = false;
  const view = getRecoveryPromptView(recoveryState, formatBytes);
  if (!view.visible) {
    if (recoveryPromptOpen) {
      closeRecoveryPrompt();
    }
    void askAboutSavedFileGone();
    return;
  }
  // Queue behind live capture — do not burn/show a blocking modal mid-recording.
  if (recordingState !== 'idle') {
    if (recoveryPromptOpen) {
      closeRecoveryPrompt();
    }
    return;
  }
  // Behind another question it could not be answered, and it would refuse the start that is being asked about.
  if (isQuestionDialogOpen() || startQuestionsOpen) {
    recoveryQuestionWaits = true;
    return;
  }
  if (typeof standsInForRecoveryQuestion === 'function' && standsInForRecoveryQuestion()) return;
  openRecoveryPrompt(view);
}

/**
 * Says once that the files of saved recordings are gone, and offers to save them again. After any answer only
 * "Needs attention" offers it. A question that the page itself closed was not answered, and comes again.
 */
async function askAboutSavedFileGone() {
  const stored = loadSettings()?.savedFileGoneTold;
  const told = Array.isArray(stored) ? stored : [];
  const lost = (recoveryState.savedFileGone || [])
    .filter(({ captureName }) => !told.includes(captureName) && !savedFileGoneAsked.has(captureName));
  if (lost.length === 0 || savedFileGoneQuestionOpen || recordingState !== 'idle' || recoveryActionBusy) return;
  if (isQuestionDialogOpen() || startQuestionsOpen) {
    recoveryQuestionWaits = true;
    return;
  }
  const { title, message, saveLabel } = window.attentionHelpers.describeSavedFileGone(lost);
  savedFileGoneQuestionOpen = true;
  const answer = await showQuestionDialog({
    title,
    message,
    actions: [
      { id: 'later', label: 'Later', kind: 'secondary' },
      { id: 'save', label: saveLabel, kind: 'primary' },
    ],
    cancelId: 'later',
    closedId: 'closed',
  });
  savedFileGoneQuestionOpen = false;
  if (answer === 'closed') return;
  const names = lost.map(({ captureName }) => captureName);
  names.forEach((name) => savedFileGoneAsked.add(name));
  saveSettings({ savedFileGoneTold: [...told, ...names].slice(-SAVED_FILE_GONE_TOLD_LIMIT) });
  if (answer !== 'save') return;
  for (const name of names) {
    // eslint-disable-next-line no-await-in-loop
    await recoverFromAttention(name, null, true);
  }
}

function openRecoveryPrompt(view) {
  if (!recoveryModalEl || recoveryPromptOpen) {
    return;
  }
  recoveryPromptOpen = true;
  recoveryPromptOffer = view.offer;
  recoveryFocusRestoreEl = document.activeElement;
  if (recoveryModalTitle) recoveryModalTitle.textContent = view.title || '';
  if (recoveryModalBody) recoveryModalBody.textContent = view.body || '';
  if (recoveryModalDetail) {
    recoveryModalDetail.textContent = view.detail || '';
    recoveryModalDetail.hidden = !view.detail;
  }
  if (recoveryModalFooter) recoveryModalFooter.textContent = view.footer || '';
  if (recoveryModalCandidateList) {
    recoveryModalCandidateList.replaceChildren();
    (view.candidateLines || []).forEach((line) => {
      const item = document.createElement('li');
      item.textContent = line;
      recoveryModalCandidateList.appendChild(item);
    });
  }
  if (recoveryModalNowBtn) {
    recoveryModalNowBtn.textContent = view.primaryLabel || 'Recover now';
    recoveryModalNowBtn.disabled = recoveryActionBusy || recordingState !== 'idle';
  }
  if (recoveryModalLaterBtn) {
    recoveryModalLaterBtn.textContent = view.secondaryLabel || 'Later';
    recoveryModalLaterBtn.disabled = recoveryActionBusy;
  }
  recoveryModalEl.classList.remove('hidden');
  const focusables = getRecoveryModalFocusables();
  (focusables[0] || recoveryModalLaterBtn || recoveryModalNowBtn)?.focus();
}

function getRecoveryModalFocusables() {
  if (!recoveryModalEl) {
    return [];
  }
  return [
    recoveryModalLaterBtn,
    recoveryModalNowBtn,
  ].filter((el) => el && !el.disabled && el.offsetParent !== null);
}

function trapRecoveryModalFocus(event) {
  if (!recoveryPromptOpen || event.key !== 'Tab') {
    return;
  }
  const focusables = getRecoveryModalFocusables();
  const activeIndex = focusables.indexOf(document.activeElement);
  const action = resolveRecoveryFocusTrapAction(focusables.length, activeIndex, event.shiftKey);
  if (!action.preventDefault) {
    return;
  }
  event.preventDefault();
  if (Number.isInteger(action.focusIndex) && focusables[action.focusIndex]) {
    focusables[action.focusIndex].focus();
  }
}

function closeRecoveryPrompt() {
  if (!recoveryModalEl) {
    return;
  }
  recoveryModalEl.classList.add('hidden');
  recoveryPromptOpen = false;
  const restore = recoveryFocusRestoreEl;
  recoveryFocusRestoreEl = null;
  if (restore && typeof restore.focus === 'function') {
    try {
      restore.focus();
    } catch (_) {
      // Element may be gone after navigation.
    }
  }
}

function applyRecoveryState(nextState) {
  recoveryState = nextState && typeof nextState === 'object'
    ? nextState
    : {
      status: 'idle',
      candidates: [],
      totals: { count: 0, approxBytes: 0 },
      activeCandidateIndex: null,
      failed: [],
      promptEligible: false,
    };
  updateRecordingRecoveryBanner();
  applyRecoveryPromptView();
}

async function queryRecordingRecoveryState() {
  if (!window.electronAPI?.getRecordingRecoveryState) {
    return recoveryState;
  }
  // Single-flight coalesce: concurrent callers share one in-flight query.
  // Only apply the final response, preserving a claimed prompt across refreshes
  // while status remains available.
  if (recoveryQueryPromise) {
    recoveryQueryNeedsRefresh = true;
    return recoveryQueryPromise;
  }

  recoveryQueryPromise = (async () => {
    try {
      let latest = null;
      do {
        recoveryQueryNeedsRefresh = false;
        // eslint-disable-next-line no-await-in-loop
        latest = await window.electronAPI.getRecordingRecoveryState();
        if (latest && latest.promptEligible) {
          recoveryPromptClaimHeld = true;
        }
      } while (recoveryQueryNeedsRefresh);

      applyRecoveryState(mergeClaimedPromptIntoState(latest, recoveryPromptClaimHeld));
      return recoveryState;
    } finally {
      recoveryQueryPromise = null;
    }
  })();
  return recoveryQueryPromise;
}

function invalidateRecordingRecoveryState() {
  // Push payloads are ignored; treat as invalidation only.
  void queryRecordingRecoveryState();
}

/** A refusal of all recordings has no row that could say it. A batch that ran says its failures in the banner. */
function tellRefusedRecovery(result) {
  const { message, details } = window.attentionHelpers.describeRecoveryFailure(result);
  showAppToast(message, 'error', undefined, { details });
}

/**
 * Recovers the recording of one capture folder, or without a name all of them. Returns what main says, or null.
 * `acceptMissingEnd` is the key of the missing end that the person was told and saves the recording without.
 * `saveAgain` is their yes to make the lost file of a saved recording anew.
 */
async function handleRecoverRecordingAction(captureName = null, acceptMissingEnd = null, saveAgain = false) {
  if (recoveryActionBusy || recordingState !== 'idle') {
    return null;
  }
  let result = null;
  recoveryActionBusy = true;
  recoveryPromptClaimHeld = false;
  updateRecordingRecoveryBanner();
  if (recoveryModalNowBtn) recoveryModalNowBtn.disabled = true;
  if (recoveryPromptOpen) {
    closeRecoveryPrompt();
  }
  try {
    result = await window.electronAPI.recoverRecording(captureName === null ? undefined
      : { captureName, ...(acceptMissingEnd === null ? {} : { acceptMissingEnd }), ...(saveAgain ? { saveAgain } : {}) });
    if (result && result.success === false) {
      const message = result.message || result.code || 'Recovery could not start.';
      console.warn('Recover recording refused:', message);
      if (typeof addLog === 'function') {
        addLog(message, 'warning');
      }
    }
  } catch (error) {
    console.warn('Recover recording failed:', error);
    result = { success: false, message: error?.message || 'Recovery failed' };
    if (typeof addLog === 'function') {
      addLog(error?.message || 'Recovery failed', 'warning');
    }
  } finally {
    noteAttentionRecovery(captureName, result);
    if (captureName === null && result?.success === false && (result.code || result.message)) tellRefusedRecovery(result);
    recoveryActionBusy = false;
    await queryRecordingRecoveryState();
    if (result?.success === false && typeof addLog === 'function') {
      for (const failure of recoveryState.failed || []) addLog(`Recovery failed: ${failure.message}`, 'warning');
    }
    try {
      // A list that was asked for before the recovery does not have the recording.
      if (typeof clearInFlightQueueHistoryRefresh === 'function') clearInFlightQueueHistoryRefresh();
      await loadMeetingHistory();
    } catch (_) {
      // History refresh is best-effort after recovery.
    }
    await refreshHistoryAttention();
  }
  return result;
}

/** Recovers all, or saves the one recording that was offered without its end. */
function recoverAsOffered(offer) {
  return offer ? recoverFromAttention(offer.captureName, offer.acceptMissingEnd) : handleRecoverRecordingAction();
}

async function handleDeferRecordingRecoveryAction() {
  if (recoveryActionBusy) {
    return;
  }
  recoveryActionBusy = true;
  recoveryPromptClaimHeld = false;
  if (recoveryPromptOpen) {
    closeRecoveryPrompt();
  }
  try {
    const state = await window.electronAPI.deferRecordingRecovery();
    applyRecoveryState(state);
  } catch (error) {
    console.warn('Defer recording recovery failed:', error);
    await queryRecordingRecoveryState();
  } finally {
    recoveryActionBusy = false;
    updateRecordingRecoveryBanner();
    void askAboutSavedFileGone();
  }
}

function setupRecordingRecoveryUi() {
  if (setupRecordingRecoveryUi._bound) {
    return;
  }
  setupRecordingRecoveryUi._bound = true;

  // The question must not cover the Stop button of a recording that was found meanwhile.
  onRecordingStateChange((state) => {
    if (savedFileGoneQuestionOpen && state !== 'idle') closeQuestionDialog();
  });

  recoveryBannerPrimary?.addEventListener('click', () => {
    void recoverAsOffered(recoveryBannerOffer);
  });
  recoveryBannerSecondary?.addEventListener('click', () => {
    void handleDeferRecordingRecoveryAction();
  });
  recoveryModalNowBtn?.addEventListener('click', () => {
    void recoverAsOffered(recoveryPromptOffer);
  });
  recoveryModalLaterBtn?.addEventListener('click', () => {
    void handleDeferRecordingRecoveryAction();
  });
  // Backdrop clicks do not consume the once-per-launch prompt (require Later).
  recoveryModalEl?.addEventListener('click', (event) => {
    if (event.target === recoveryModalEl) {
      event.stopPropagation();
    }
  });
  document.addEventListener('keydown', (event) => {
    if (!recoveryPromptOpen) {
      return;
    }
    if (event.key === 'Escape') {
      event.preventDefault();
      void handleDeferRecordingRecoveryAction();
      return;
    }
    trapRecoveryModalFocus(event);
  });
  if (window.electronAPI?.onRecordingRecoveryStateChanged) {
    registerCleanup(window.electronAPI.onRecordingRecoveryStateChanged(() => {
      invalidateRecordingRecoveryState();
    }));
  }
}
