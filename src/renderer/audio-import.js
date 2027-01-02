// The dialog that imports an audio or video file.

// Import runs in main; the renderer only keeps the display name and per-file draft.
let triggerAudioImportFromUi = null;
let refreshAudioImportDialogIfOpen = null;

const CHECKING_SETUP = 'Checking transcription setup…';
const IMPORT_SETUP_GUIDANCE = Object.freeze({
  downloading: ({ languageLabel }) => `${languageLabel || 'Transcription'} is being set up. You can import once it has finished.`,
  removing: ({ languageLabel }) => `${languageLabel || 'Transcription'} is being removed.`,
  'repair-required': () => 'Transcription needs repair. Close this window, repair it in Settings > Transcription, then import again.',
  'device-unavailable': () => 'The device chosen for transcription isn’t available. Close this window, check Settings > Transcription, then import again.',
  unsupported: () => 'Transcription isn’t available on this computer.',
  unknown: () => 'Couldn’t check transcription. Close this window, check Settings > Transcription, then import again.',
});

/**
 * Why an import has to wait for the engine chosen in Settings. Only a model that nobody set up has no name. `isOffered`
 * says that the button for it stands below.
 */
function getImportSetupGuidance(engineStatus, isOffered) {
  const status = engineStatus.status === 'corrupt' ? 'repair-required' : engineStatus.status;
  const { languageLabel } = engineStatus;
  if (isOffered && status === 'repair-required') {
    return `Transcription files${languageLabel ? ` for ${languageLabel}` : ''} need repair before you can transcribe this file.`;
  }
  if (Object.prototype.hasOwnProperty.call(IMPORT_SETUP_GUIDANCE, status)) return IMPORT_SETUP_GUIDANCE[status](engineStatus);
  const { getChosenNvidiaVersion, NVIDIA_NOT_READY_MESSAGE } = window.transcriptionEngineHelpers;
  if (engineStatus.engine === ENGINE_PARAKEET && getChosenNvidiaVersion(transcriptionEnginePreferences)) return NVIDIA_NOT_READY_MESSAGE;
  if (isOffered) return `${languageLabel || 'Transcription'} isn’t set up yet. Set it up below to transcribe this file.`;
  if (!engineStatus.readyEngineLabel && engineStatus.languageLabel) {
    return `${engineStatus.languageLabel} isn’t set up. Close this window, set it up in Settings > Transcription, then import again.`;
  }
  return engineStatus.readyEngineLabel
    ? `${engineStatus.languageLabel || 'Transcription'} isn’t set up. Close this window to set it up or choose another option in Settings > Transcription, then import again.`
    : 'Set up transcription in Settings > Transcription first. Close this window to set it up, then import again.';
}

/**
 * What the dialog says about the model of the chosen language, and whether an import has to wait. `download` is the
 * button for a model that is missing or needs a repair. One that cannot be set up here leads to Settings.
 */
function getImportGuidance(languageValue) {
  const { engine } = getTranscriptionModel(languageValue);
  const status = { [ENGINE_QWEN3_ASR]: qwenEngineStatus, [ENGINE_TINYASR]: tinyAsrEngineStatus }[engine];
  if ((engine === ENGINE_PARAKEET ? parakeetEngineStatus : status) == null) {
    return { text: CHECKING_SETUP, blocked: true };
  }
  const engineStatus = getParakeetRecordStatus(languageValue);
  const { modelId } = engineStatus;
  const rowState = modelId ? getModelRow(modelId).state : null;
  if (rowState === 'removing') {
    return { text: getImportSetupGuidance({ ...engineStatus, status: 'removing' }, false), blocked: true };
  }
  if (engineStatus.status !== 'ready') {
    const guidanceStatus = rowState === 'waiting' || rowState === 'downloading'
      ? { ...engineStatus, status: 'downloading' }
      : engineStatus;
    const canOffer = modelId && !['unavailable', 'unknown', 'downloading', 'waiting', 'removing'].includes(rowState);
    const action = canOffer && { 'not-installed': 'Set up', notConfigured: 'Set up', 'repair-required': 'Repair', corrupt: 'Repair' }[engineStatus.status];
    return {
      text: getImportSetupGuidance(guidanceStatus, Boolean(action)),
      blocked: true,
      ...(action ? { download: { label: `${action} ${engineStatus.languageLabel || 'transcription'}`, modelId: engineStatus.modelId, language: engineStatus.languageLabel } } : {}),
    };
  }
  return { text: window.recordBannerHelpers.describeProcessorStandIn(engineStatus, transcriptionEnginePreferences), blocked: false };
}

function createImportTagOptions() {
  const noneOption = document.createElement('option');
  noneOption.value = '';
  noneOption.textContent = 'None';
  const tagOptions = RECORDING_TAGS.map((entry) => {
    const opt = document.createElement('option');
    opt.value = entry.slug;
    opt.textContent = entry.label;
    return opt;
  });
  return [noneOption, ...tagOptions];
}

function createImportPart(tag, className, attributes = {}, text = '') {
  const element = document.createElement(tag);
  element.className = className;
  Object.entries(attributes).forEach(([name, value]) => element.setAttribute(name, value));
  element.textContent = text;
  return element;
}

/** The whole name for the title and a screen reader, and a long one in two parts so that its end stays in sight. */
function showImportFileName(element, name) {
  const { head, tail } = window.audioImportHelpers.splitImportFileName(name);
  element.title = name;
  element.classList.toggle('is-split', Boolean(tail));
  if (!tail) {
    element.textContent = name;
    return;
  }
  element.replaceChildren(
    createImportPart('span', 'import-audio-name-head', { 'aria-hidden': 'true', dir: 'auto' }, head),
    createImportPart('span', 'import-audio-name-tail', { 'aria-hidden': 'true' }, tail),
    createImportPart('span', 'sr-only', {}, name),
  );
}

/** The percentage and the bar that take the spinner's place while the audio is prepared, and what is read out. */
function createImportAmountView(spinner, row, modal) {
  const { getImportAnnouncement, getImportPercent } = window.audioImportHelpers;
  const number = createImportPart('span', 'import-audio-percent', { 'aria-hidden': 'true' });
  const bar = createImportPart('div', 'import-audio-bar', {
    role: 'progressbar', 'aria-label': 'Preparing audio', 'aria-valuemin': '0', 'aria-valuemax': '100',
  });
  const fill = createImportPart('div', 'import-audio-bar-fill');
  // Not in the status row, which is not drawn while it has no sentence.
  const announcer = createImportPart('div', 'sr-only', { 'aria-live': 'polite' });
  let shown = null;
  bar.append(fill);
  row.append(number, bar);
  modal.append(announcer);
  const clear = () => {
    shown = null;
    number.hidden = true;
    bar.hidden = true;
    announcer.textContent = '';
  };
  clear();
  return {
    clear,
    announce(text) { announcer.textContent = text; },
    show(progress) {
      const percent = getImportPercent(progress, shown);
      if (percent === null) return;
      const phrase = getImportAnnouncement(shown, percent);
      shown = percent;
      spinner.hidden = true;
      number.hidden = false;
      bar.hidden = false;
      number.textContent = `${percent}%`;
      fill.style.width = `${percent}%`;
      bar.setAttribute('aria-valuenow', String(percent));
      if (phrase) announcer.textContent = phrase;
    },
  };
}

/** What changes in the window with the kind of file and with what main sends. */
function createImportView(byId) {
  const { describeImportFailure, getImportDescription, getImportKind, getImportTracksNotice } = window.audioImportHelpers;
  const description = byId('description');
  const row = byId('status-row');
  const status = byId('status');
  const amount = createImportAmountView(byId('spinner'), row, byId('modal'));
  let kind = 'audio';

  function showDetails(details) {
    row.querySelector('.error-details')?.remove();
    const view = createErrorDetails(details);
    if (view) row.append(view);
  }
  /** For a new file and for each try: no amount, no Details and the usual line under the name. */
  function reset() {
    amount.clear();
    showDetails('');
    description.classList.remove('import-audio-tracks');
    description.hidden = false;
    description.textContent = getImportDescription(kind);
  }
  return {
    reset,
    clearAmount: amount.clear,
    describeFailure: (failure, options) => describeImportFailure(failure, kind, options),
    showFile(selected) {
      kind = getImportKind(selected.kind);
      showImportFileName(byId('name'), selected.name);
      byId('title').textContent = 'Import audio or video';
      byId('modal').setAttribute('aria-describedby', 'import-audio-name import-audio-description');
      reset();
    },
    showProgress(progress) {
      description.textContent = getImportDescription(kind, progress.audioTracks);
      amount.show(progress);
    },
    showResult(audioTracks) {
      amount.clear();
      const notice = getImportTracksNotice(kind, audioTracks);
      description.hidden = !notice;
      if (!notice) return;
      description.classList.add('import-audio-tracks');
      description.replaceChildren(`${notice[0]} `, createImportPart('span', 'import-audio-tracks-first', {}, notice[1]));
      amount.announce(notice.join(' '));
    },
    /** Says what failed in the status line, and returns the button that can help. */
    showFailure(failure, options) {
      const { sentence, button, details } = describeImportFailure(failure, kind, options);
      status.classList.add('is-error');
      status.textContent = sentence;
      showDetails(details);
      return button;
    },
  };
}

async function openImportedMeeting(id) {
  id = String(id);
  const meeting = meetings.find((item) => String(item.id) === id);
  const hiddenByTag = Boolean(meeting && activeHistoryTagFilter && normalizeTag(meeting.tag) !== activeHistoryTagFilter);
  if (hiddenByTag) activeHistoryTagFilter = null;
  if (meeting && meetingSearchQueryNormalized) {
    const search = document.getElementById('meeting-search'); search.value = '';
    clearTimeout(meetingSearchDebounceTimer); meetingSearchDebounceTimer = null;
    void runHistorySearch('');
  } else if (hiddenByTag) {
    renderMeetingList();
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
  const view = createImportView(byId);
  let phase = 'closed';
  let resultId = null;
  let invoker = null;
  let unlockBackground = null;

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
      unlockBackground ||= lockBehindWindow(modal);
    } else {
      unlockBackground?.();
      unlockBackground = null;
    }
  }
  function close() {
    if (phase === 'saving' || phase === 'cancelling') return;
    if (phase === 'preparing') {
      phase = 'cancelling';
      view.clearAmount();
      setSpinnerVisible(true);
      setDismissDisabled(true);
      status.classList.remove('is-error');
      status.textContent = 'Canceling import…';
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
    const { text, blocked, download } = getImportGuidance(language.value);
    const button = byId('download');
    const hadFocus = document.activeElement === button;
    byId('language-shown').textContent = `Language: ${getTranscriptionLanguageLabel(language.value)}`;
    byId('guidance').textContent = text;
    submit.disabled = blocked;
    button.hidden = !download;
    if (download) button.textContent = download.label;
    else if (hadFocus) (blocked ? cancel : submit).focus();
  }
  /** Reads the status that the chosen language needs and nothing has asked for yet. */
  async function checkLanguageModel() {
    if (typeof window.electronAPI?.getTranscriptionEngineStatus !== 'function') return;
    const { engine } = getTranscriptionModel(language.value);
    if (engine === ENGINE_QWEN3_ASR) {
      // After a start, nothing has asked for the state of Qwen3-ASR yet, not even while a set-up runs.
      await refreshQwen3AsrEngineStatus({ includeStorage: false, allowWhileBusy: qwenEngineStatus === null });
    } else if (engine === ENGINE_TINYASR) {
      await refreshTinyAsrEngineStatus();
    } else {
      await refreshTranscriptionEngineStatus();
    }
    if (phase === 'confirm') updateFields();
  }
  async function downloadModel() {
    const { download } = getImportGuidance(language.value);
    if (!download) return;
    const run = offerSpeechSetup(download.modelId, {
      language: download.language, onStarted: () => { if (phase === 'confirm') updateFields(); },
    });
    updateFields();
    await run;
    if (phase === 'confirm') updateFields();
  }
  async function chooseFile() {
    const previousDraft = phase === 'error'
      ? { language: language.value, tag: tagSelect ? tagSelect.value : '' }
      : null;
    let selected;
    try {
      selected = await window.electronAPI.selectImportAudio();
    } catch (error) {
      selected = error;
    }
    if (!selected || selected.canceled) { if (phase === 'closed') invoker?.focus(); return; }
    if (!selected.success) {
      const pickerFallback = { fallback: 'Couldn’t choose a file. Try again.' };
      if (phase === 'closed') {
        const { sentence, details } = view.describeFailure(selected, pickerFallback);
        invoker?.focus();
        showAppToast(sentence, 'error', undefined, { details });
      } else {
        setSpinnerVisible(false);
        view.showFailure(selected, pickerFallback);
        const offered = [retry, another].find((button) => button && !button.hidden);
        (offered || cancel).focus();
      }
      return;
    }
    view.showFile(selected);
    setSuccessIconHidden(true);
    setSpinnerVisible(false);
    setDismissDisabled(false);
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
      await checkLanguageModel();
    }
  }
  async function start() {
    if (phase !== 'confirm' && phase !== 'error') return;
    if (submit.disabled) return;
    // The language chosen here applies to this import only; Settings keeps
    // the default.
    const selection = snapshotTranscriptionSelection(language.value);
    phase = 'preparing';
    view.reset();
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
    catch (error) { result = error; }
    if (result?.code === 'IMPORT_CANCELLED') { phase = 'confirm'; close(); return; }
    if (!result?.success && !result?.meeting && !result?.pendingMeeting) {
      phase = 'error';
      setSpinnerVisible(false);
      setSuccessIconHidden(true);
      setDismissDisabled(false);
      cancel.disabled = false; cancel.textContent = 'Cancel';
      view.reset();
      if (result?.code === 'IMPORT_INVALID_TAG') byId('fields').hidden = false;
      const button = view.showFailure(result);
      retry.textContent = button === 'choose' ? 'Choose another file' : 'Try again';
      retry.dataset.choose = String(button === 'choose'); retry.hidden = button === 'none';
      if (another) another.hidden = true;
      (retry.hidden ? cancel : retry).focus(); return;
    }
    const meeting = result.meeting || result.pendingMeeting;
    resultId = meeting?.id || result.meetingId;
    if (meeting && resultId && !meetings.some((item) => String(item.id) === String(resultId))) {
      meetings.unshift(meeting);
      renderMeetingList();
    }
    // Its first transcript opens on Home, as that of a new recording.
    if (result.success && resultId) recordingView.fresh.add(String(resultId));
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
    byId('title').textContent = 'Imported into Library';
    view.showResult(result.audioTracks);
    status.classList.remove('is-error');
    status.textContent = result.success ? 'Transcription queued. You can play the audio now.' : 'Transcription hasn’t started.';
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
  refreshAudioImportDialogIfOpen = () => {
    if (phase === 'confirm') updateFields();
  };
  const railButton = byId('rail-button');
  [byId('button'), railButton].forEach((button) => {
    button.addEventListener('click', () => {
      if (button === railButton) activateTab('history');
      invoker = button;
      void chooseFile();
    });
  });
  language.addEventListener('change', () => {
    updateFields();
    if (byId('guidance').textContent === CHECKING_SETUP) void checkLanguageModel();
  });
  byId('download').addEventListener('click', () => { void downloadModel(); });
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
  const handleImportKeydown = (event) => {
    if (event.defaultPrevented || phase === 'closed' || modal.inert) return;
    if (event.key === 'Escape') { event.preventDefault(); event.stopImmediatePropagation(); close(); }
  };
  document.addEventListener('keydown', handleImportKeydown);
  registerCleanup(() => document.removeEventListener('keydown', handleImportKeydown));
  let resultQueueSeq = 0;
  function updateResultStatus(queue = transcriptionQueueState) {
    // Why "Import another" could not take a file stays until another file is chosen.
    if (phase !== 'result' || !resultId || status.classList.contains('is-error')) return;
    const seq = Number(queue?.seq) || 0;
    if (seq && seq < resultQueueSeq) return;
    resultQueueSeq = Math.max(resultQueueSeq, seq);
    const job = (queue?.jobs || []).find((item) => String(item.meetingId) === String(resultId));
    if (!job) return;
    const label = getActivityChipLabel(job);
    if (label === getActivityChipLabel({ status: 'ready' })) status.textContent = 'Transcript ready. You can play the audio now.';
    else if (['failed', 'cancelled'].some((state) => label === getActivityChipLabel({ status: state }))) status.textContent = 'Saved in Library. Transcription didn’t finish.';
    else if (label === getActivityChipLabel({ status: 'queued' })) status.textContent = 'Waiting to transcribe. You can play the audio now.';
    else if (label && label !== 'Unknown') status.textContent = `${label}. You can play the audio now.`;
  }
  if (typeof window.electronAPI.onTranscriptionQueueState === 'function') {
    registerCleanup(window.electronAPI.onTranscriptionQueueState((payload) => updateResultStatus(payload)));
  }
  if (typeof window.electronAPI.onTranscriptionQueueProgress === 'function') {
    registerCleanup(window.electronAPI.onTranscriptionQueueProgress((tick) => {
      if (phase !== 'result' || !resultId || status.classList.contains('is-error')) return;
      if (!tick || String(tick.meetingId || '') !== String(resultId)) return;
      const seq = Number(tick.seq) || 0;
      if (seq > 0 && seq < resultQueueSeq) return;
      const jobs = Array.isArray(transcriptionQueueState?.jobs) ? transcriptionQueueState.jobs : [];
      const existing = jobs.find((item) => String(item.meetingId) === String(resultId));
      if (!existing || ['ready', 'done', 'failed', 'cancelled'].includes(String(existing.status || ''))) return;
      if (tick.attemptId && existing.attemptId && String(tick.attemptId) !== String(existing.attemptId)) return;
      if (seq > 0) resultQueueSeq = seq;
      const merged = {
        ...existing,
        phase: tick.phase || existing.phase,
        ...(Number.isFinite(tick.percent) ? { percent: Math.max(0, Math.min(100, Math.round(tick.percent))) } : {}),
      };
      updateResultStatus({ ...transcriptionQueueState, seq: resultQueueSeq, jobs: [merged] });
    }));
  }
  if (typeof window.electronAPI.onImportAudioProgress === 'function') {
    registerCleanup(window.electronAPI.onImportAudioProgress((progress) => {
      if (phase !== 'preparing' && phase !== 'saving' && phase !== 'cancelling') return;
      if (progress.phase === 'preparing' && phase === 'preparing') {
        view.showProgress(progress);
      } else if (progress.phase === 'saving') {
        phase = 'saving';
        view.clearAmount();
        setSpinnerVisible(true);
        setDismissDisabled(true);
        status.classList.remove('is-error');
        status.textContent = 'Saving to Library…';
        cancel.disabled = true;
        byId('title').focus();
      }
    }));
  }
}
