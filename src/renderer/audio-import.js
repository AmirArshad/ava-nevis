// The dialog that imports an audio file.

// Import runs in main; the renderer only keeps the display name and per-file draft.
let triggerAudioImportFromUi = null;

const IMPORT_SETUP_GUIDANCE = Object.freeze({
  downloading: ({ engineLabel }) => `${engineLabel} is still setting up. Close this window and import again once setup finishes.`,
  'repair-required': ({ engineLabel }) => `${engineLabel} needs repair. Close this window, repair it in Settings > Transcription, then import again.`,
  'device-unavailable': ({ engineLabel }) => `The device for ${engineLabel} isn’t available. Close this window, check Settings > Transcription, then import again.`,
  unsupported: () => 'Transcription isn’t available on this device.',
  unknown: ({ engineLabel }) => `Couldn’t check ${engineLabel}. Close this window, check Settings > Transcription, then import again.`,
});

/** Why an import has to wait for the engine chosen in Settings. Only a model that nobody set up has no name. */
function getImportSetupGuidance(engineStatus) {
  const status = engineStatus.status === 'corrupt' ? 'repair-required' : engineStatus.status;
  if (Object.prototype.hasOwnProperty.call(IMPORT_SETUP_GUIDANCE, status)) return IMPORT_SETUP_GUIDANCE[status](engineStatus);
  return engineStatus.readyEngineLabel
    ? `${engineStatus.engineLabel} isn’t set up. Close this window to set it up or switch to ${engineStatus.readyEngineLabel} in Settings > Transcription, then import again.`
    : 'Set up transcription in Settings > Transcription first. Close this window to set it up, then import again.';
}

/** What the dialog says about the chosen engine and language, and whether an import has to wait. */
function getImportGuidance(languageValue) {
  const activeEngine = normalizeActiveEngine(transcriptionEnginePreferences?.activeEngine);
  const isQwen = activeEngine === ENGINE_QWEN3_ASR;
  if ((isQwen ? qwenEngineStatus : parakeetEngineStatus) == null) {
    return { text: 'Checking transcription setup…', blocked: true };
  }
  const engineStatus = getParakeetRecordStatus();
  if (engineStatus.status !== 'ready') return { text: getImportSetupGuidance(engineStatus), blocked: true };
  if (isSupportedTranscriptionLanguage(languageValue, activeEngine)) return { text: '', blocked: false };
  return {
    text: getLanguageSelectionHint(activeEngine),
    blocked: true,
  };
}

function createImportTagOptions() {
  const noneOption = document.createElement('option');
  noneOption.value = '';
  noneOption.textContent = 'None (untagged)';
  const tagOptions = RECORDING_TAGS.map((entry) => {
    const opt = document.createElement('option');
    opt.value = entry.slug;
    opt.textContent = entry.label;
    return opt;
  });
  return [noneOption, ...tagOptions];
}

// The same file will not get through these a second time.
const IMPORT_FILE_LIMIT_CODES = Object.freeze(['IMPORT_SAMPLE_RATE', 'IMPORT_TOO_LONG', 'IMPORT_TOO_LARGE']);

function getImportFailureText(result, { invalidAudio, setupRequired }) {
  return result?.code === 'ENOSPC' ? 'Not enough free disk space to save this recording. Free up space, then try again.'
    : invalidAudio ? 'AvaNevis couldn’t read audio from this file. Choose another MP3, WAV or Opus file.'
      : setupRequired ? (result.error || 'Check transcription setup in Settings > Transcription, then import again.')
        : result?.code === 'IMPORT_DECODER_UNAVAILABLE' ? 'The audio reader couldn’t start. Reinstall AvaNevis or check your installation, then try again.'
          : (result?.error || 'Couldn’t import this audio. Try again.');
}

async function openImportedMeeting(id) {
  id = String(id);
  const meeting = meetings.find((item) => String(item.id) === id);
  if (meeting && meetingSearchQueryNormalized) {
    const search = document.getElementById('meeting-search'); search.value = '';
    clearTimeout(meetingSearchDebounceTimer); meetingSearchDebounceTimer = null;
    meetingSearchEpoch += 1; meetingSearchQuery = ''; meetingSearchQueryNormalized = ''; meetingSearchResults = null; renderMeetingList();
  }
  activateHistoryDetailTab('transcript'); await selectMeeting(id);
  meetingList.querySelector(`.meeting-item[data-id="${CSS.escape(id)}"]`)?.scrollIntoView({ block: 'nearest' });
  document.getElementById('cap-play-btn').focus();
}

function setupAudioImport() {
  const byId = (id) => document.getElementById(`import-audio-${id}`);
  const modal = byId('modal');
  const form = byId('form');
  const language = byId('language');
  const languageDetails = byId('language-details');
  const tagSelect = byId('tag');
  const cancel = byId('cancel');
  const another = byId('another');
  const submit = byId('submit');
  const retry = byId('retry');
  const open = byId('open');
  const closeBtn = byId('close');
  const spinner = byId('spinner');
  const successIcon = byId('success-icon');
  const status = byId('status');
  const nameEl = byId('name');
  let phase = 'closed';
  let resultId = null;
  let invoker = null;
  let background = [];

  function setSuccessIconHidden(hidden) {
    if (!successIcon) return;
    if (typeof successIcon.toggleAttribute === 'function') {
      successIcon.toggleAttribute('hidden', Boolean(hidden));
    } else if (hidden) {
      successIcon.setAttribute('hidden', '');
    } else {
      successIcon.removeAttribute('hidden');
    }
  }
  function setSpinnerVisible(visible) {
    if (spinner) spinner.hidden = !visible;
  }
  function setDismissDisabled(disabled) {
    if (closeBtn) closeBtn.disabled = Boolean(disabled);
  }
  function setBackgroundInert(inert) {
    if (inert) {
      if (background.length) return;
      background = [...document.body.children].filter((element) => element !== modal && !element.inert);
      background.forEach((element) => { element.inert = true; });
    } else {
      background.forEach((element) => { element.inert = false; });
      background = [];
    }
  }
  function close() {
    if (phase === 'saving' || phase === 'cancelling') return;
    if (phase === 'preparing') {
      phase = 'cancelling';
      setSpinnerVisible(true);
      setDismissDisabled(true);
      status.classList.remove('is-error');
      status.textContent = 'Cancelling import…';
      cancel.disabled = true;
      void window.electronAPI.cancelImportAudio();
      return;
    }
    if (phase === 'confirm' || phase === 'error') void window.electronAPI.cancelImportAudio();
    phase = 'closed';
    setSpinnerVisible(false);
    setSuccessIconHidden(true);
    setDismissDisabled(false);
    modal.classList.add('hidden');
    setBackgroundInert(false);
    if (invoker?.isConnected) invoker.focus();
  }
  function updateFields() {
    const { text, blocked } = getImportGuidance(language.value);
    byId('guidance').textContent = text;
    submit.disabled = blocked;
  }
  async function chooseFile() {
    const previousDraft = phase === 'error'
      ? { language: language.value, tag: tagSelect ? tagSelect.value : '' }
      : null;
    let selected;
    try {
      selected = await window.electronAPI.selectImportAudio();
    } catch (error) {
      selected = { success: false };
    }
    if (!selected || selected.canceled) { if (phase === 'closed') invoker?.focus(); return; }
    if (!selected.success) {
      const errorMessage = selected.error || 'Couldn’t choose a file. Try again.';
      if (phase === 'closed') {
        invoker?.focus();
        showAppToast(errorMessage, 'error');
      } else {
        setSpinnerVisible(false);
        status.classList.add('is-error');
        status.textContent = errorMessage;
      }
      return;
    }
    if (nameEl) {
      nameEl.textContent = selected.name;
      nameEl.title = selected.name;
    }
    byId('title').textContent = 'Import audio';
    setSuccessIconHidden(true);
    setSpinnerVisible(false);
    setDismissDisabled(false);
    byId('description').hidden = false;
    byId('fields').hidden = false;
    const initialLanguage = previousDraft?.language ?? transcriptionEnginePreferences.transcriptionLanguage;
    populateTranscriptionLanguageSelect(language, initialLanguage);
    if (languageDetails) {
      languageDetails.open = Boolean(previousDraft && previousDraft.language && previousDraft.language !== 'auto');
    }
    if (tagSelect) {
      tagSelect.replaceChildren(...createImportTagOptions());
      tagSelect.value = previousDraft?.tag ?? '';
    }
    status.classList.remove('is-error');
    status.textContent = '';
    cancel.textContent = 'Cancel'; cancel.disabled = false;
    submit.hidden = false; retry.hidden = true; open.hidden = true;
    if (another) another.hidden = true;
    phase = 'confirm';
    if (typeof closeChatMobileSidebar === 'function') {
      closeChatMobileSidebar({ restoreFocus: false, animate: false });
    }
    modal.classList.remove('hidden'); setBackgroundInert(true);
    updateFields();
    (tagSelect || language).focus();
    if (typeof window.electronAPI.getTranscriptionEngineStatus === 'function') {
      // After a start, nothing has asked for the state of Qwen3-ASR yet, not even while a set-up runs.
      if (transcriptionEnginePreferences?.activeEngine === 'qwen3-asr') {
        await refreshQwen3AsrEngineStatus({ includeStorage: false, allowWhileBusy: qwenEngineStatus === null });
      } else {
        await refreshTranscriptionEngineStatus();
      }
      if (phase === 'confirm') updateFields();
    }
  }
  async function start() {
    if (phase !== 'confirm' && phase !== 'error') return;
    if (submit.disabled) return;
    // The language chosen here applies to this import only; Settings keeps
    // the default.
    const selection = snapshotEngineSelection({
      ...transcriptionEnginePreferences,
      transcriptionLanguage: language.value,
    });
    phase = 'preparing';
    byId('fields').hidden = true;
    submit.hidden = true;
    retry.hidden = true;
    if (another) another.hidden = true;
    setSuccessIconHidden(true);
    setSpinnerVisible(true);
    setDismissDisabled(false);
    status.classList.remove('is-error');
    cancel.textContent = 'Cancel'; cancel.disabled = false;
    status.textContent = 'Preparing audio…'; cancel.focus();
    const selectedImportTag = tagSelect && tagSelect.value ? normalizeTag(tagSelect.value) : null;
    let result;
    try {
      result = await window.electronAPI.startImportAudio({
        language: selection.language,
        ...(selectedImportTag ? { tag: selectedImportTag } : {}),
        transcriptionSelection: selection,
      });
    }
    catch (error) { result = { success: false, error: error.message }; }
    if (result?.code === 'IMPORT_CANCELLED') { phase = 'confirm'; close(); return; }
    if (!result?.success && !result?.meeting && !result?.pendingMeeting) {
      phase = 'error';
      setSpinnerVisible(false);
      setSuccessIconHidden(true);
      setDismissDisabled(false);
      cancel.disabled = false; cancel.textContent = 'Cancel';
      const invalidAudio = result?.code === 'IMPORT_INVALID_AUDIO';
      const setupRequired = result?.code === 'IMPORT_SETUP_REQUIRED';
      status.classList.add('is-error');
      status.textContent = getImportFailureText(result, { invalidAudio, setupRequired });
      const chooseAnother = invalidAudio || IMPORT_FILE_LIMIT_CODES.includes(result?.code);
      retry.textContent = chooseAnother ? 'Choose another file' : 'Try again';
      retry.dataset.choose = String(chooseAnother); retry.hidden = setupRequired;
      if (another) another.hidden = true;
      (retry.hidden ? cancel : retry).focus(); return;
    }
    const meeting = result.meeting || result.pendingMeeting;
    resultId = meeting?.id || result.meetingId;
    if (meeting && resultId && !meetings.some((item) => String(item.id) === String(resultId))) {
      meetings.unshift(meeting);
      renderMeetingList();
    }
    if (typeof invalidateMeetingDetailCache === 'function') {
      invalidateMeetingDetailCache(resultId);
    }
    if (typeof clearInFlightQueueHistoryRefresh === 'function') {
      clearInFlightQueueHistoryRefresh();
    }
    resultQueueSeq = 0;
    phase = 'result';
    setSpinnerVisible(false);
    setSuccessIconHidden(false);
    setDismissDisabled(false);
    byId('title').textContent = 'Imported into History';
    byId('description').hidden = true;
    status.classList.remove('is-error');
    status.textContent = result.success ? 'Transcription queued. You can play the audio now.' : 'Saved in History. Transcription hasn’t started.';
    cancel.textContent = 'Done'; cancel.disabled = false; open.hidden = !resultId;
    if (another) another.hidden = false;
    const savedResultId = resultId;
    await loadMeetingHistory();
    if (phase !== 'result' || resultId !== savedResultId) return;
    updateResultStatus();
    (open.hidden ? cancel : open).focus();
  }
  triggerAudioImportFromUi = (opener, { openHistory = false } = {}) => {
    if (openHistory) activateTab('history');
    invoker = opener || byId('button');
    void chooseFile();
  };
  const railButton = byId('rail-button');
  [byId('button'), railButton].forEach((button) => {
    button.addEventListener('click', () => {
      if (button === railButton) activateTab('history');
      invoker = button;
      void chooseFile();
    });
  });
  language.addEventListener('change', updateFields);
  form.addEventListener('submit', (event) => { event.preventDefault(); void start(); });
  cancel.addEventListener('click', close);
  if (closeBtn) closeBtn.addEventListener('click', close);
  if (another) another.addEventListener('click', () => { void chooseFile(); });
  retry.addEventListener('click', () => { if (retry.dataset.choose === 'true') void chooseFile(); else { phase = 'confirm'; void start(); } });
  open.addEventListener('click', () => {
    if (!resultId) return;
    const id = resultId;
    if (isHistoryTitleEditorOpen()) {
      const cancelDeferredOpen = () => {
        document.removeEventListener('history-title-edit-finished', finishDeferredOpen);
        document.removeEventListener('history-selection-changed', cancelDeferredOpen);
      };
      const finishDeferredOpen = () => {
        cancelDeferredOpen();
        void openImportedMeeting(id);
      };
      document.addEventListener('history-title-edit-finished', finishDeferredOpen, { once: true });
      document.addEventListener('history-selection-changed', cancelDeferredOpen, { once: true });
      close(); document.getElementById('meeting-title-input')?.focus(); return;
    }
    close(); void openImportedMeeting(id);
  });
  modal.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close(); return; }
    if (event.key !== 'Tab') return;
    const controls = [...modal.querySelectorAll('button, select, summary')].filter((el) => !el.disabled && !el.hidden && el.getClientRects().length);
    if (!controls.length) { event.preventDefault(); byId('title').focus(); return; }
    const index = controls.indexOf(document.activeElement);
    if (event.shiftKey && index <= 0) { event.preventDefault(); controls[controls.length - 1].focus(); }
    else if (!event.shiftKey && (index === controls.length - 1 || index < 0)) { event.preventDefault(); controls[0].focus(); }
  });
  let resultQueueSeq = 0;
  function updateResultStatus(queue = transcriptionQueueState) {
    if (phase !== 'result' || !resultId) return;
    const seq = Number(queue?.seq) || 0;
    if (seq && seq < resultQueueSeq) return;
    resultQueueSeq = Math.max(resultQueueSeq, seq);
    const job = (queue?.jobs || []).find((item) => String(item.meetingId) === String(resultId));
    if (!job) return;
    const label = getActivityChipLabel(job);
    if (label === 'Ready') status.textContent = 'Transcript ready. You can play the audio now.';
    else if (label === 'Failed' || label === 'Cancelled') status.textContent = 'Saved in History. Transcription didn’t finish.';
    else if (label === 'Queued') status.textContent = 'Transcription queued. You can play the audio now.';
    else if (label && label !== 'Unknown') status.textContent = `${label}. You can play the audio now.`;
  }
  if (typeof window.electronAPI.onTranscriptionQueueState === 'function') {
    registerCleanup(window.electronAPI.onTranscriptionQueueState((payload) => updateResultStatus(payload)));
  }
  if (typeof window.electronAPI.onImportAudioProgress === 'function') {
    registerCleanup(window.electronAPI.onImportAudioProgress((progress) => {
      if (phase !== 'preparing' && phase !== 'saving' && phase !== 'cancelling') return;
      if (progress.phase === 'saving') {
        phase = 'saving';
        setSpinnerVisible(true);
        setDismissDisabled(true);
        status.classList.remove('is-error');
        status.textContent = 'Saving to History…';
        cancel.disabled = true;
        byId('title').focus();
      }
    }));
  }
}
