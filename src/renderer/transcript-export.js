// The dialog that exports a transcript.

let activeTranscriptExportContext = null;
let transcriptExportTriggerElement = null;
/** Recordings that are transcribed again for their subtitle timings, also after the window closed. */
const captionRetranscriptionIds = new Set();

function updateTranscriptExportSubtitleControls() {
  const form = document.getElementById('transcript-export-form');
  const prefsEl = document.getElementById('transcript-export-subtitle-prefs');
  const timestampsRow = document.getElementById('transcript-export-include-timestamps-row');
  const timestampsInput = document.getElementById('transcript-export-include-timestamps');
  const speakersRow = document.getElementById('transcript-export-include-speakers-row');
  const vttVoiceRow = document.getElementById('transcript-export-vtt-voice-row');
  if (!form || !prefsEl) return;
  const selected = form.querySelector('input[name="transcript-export-format"]:checked');
  const format = selected ? selected.value : 'md';
  const showTimestampToggle = format === 'md' || format === 'txt';
  const showSpeakerToggle = format === 'srt' || format === 'vtt' || format === 'json';
  prefsEl.hidden = !showTimestampToggle && !showSpeakerToggle;
  if (timestampsRow) {
    timestampsRow.hidden = !showTimestampToggle;
  }
  if (timestampsInput) {
    timestampsInput.disabled = !showTimestampToggle;
  }
  if (speakersRow) {
    speakersRow.hidden = !showSpeakerToggle;
  }
  if (vttVoiceRow) {
    vttVoiceRow.hidden = format !== 'vtt';
  }
}

function renderTranscriptExportFormatOptions(config, selectedFormat = 'md') {
  const optionsContainer = document.getElementById('transcript-export-options');
  const noticeEl = document.getElementById('transcript-export-notice');
  const noticeTextEl = document.getElementById('transcript-export-notice-text');
  const retranscribeBtn = document.getElementById('transcript-export-retranscribe-btn');
  if (!optionsContainer) return;

  clearElement(optionsContainer);
  const availableFormats = new Set(
    config.options.filter((opt) => opt.available).map((opt) => opt.format),
  );
  const chosenFormat = availableFormats.has(selectedFormat) ? selectedFormat : config.defaultFormat;

  for (const option of config.options) {
    const label = document.createElement('label');
    label.className = 'transcript-export-option';
    if (!option.available) label.classList.add('is-disabled');
    if (option.format === chosenFormat) label.classList.add('is-selected');

    const input = document.createElement('input');
    input.type = 'radio';
    input.name = 'transcript-export-format';
    input.value = option.format;
    input.disabled = !option.available;
    input.checked = option.format === chosenFormat;
    if (!option.available && option.disabledReason) {
      input.title = option.disabledReason;
    }

    const body = document.createElement('span');
    body.className = 'transcript-export-option-body';

    const header = document.createElement('span');
    header.className = 'transcript-export-option-header';

    const nameEl = document.createElement('span');
    nameEl.className = 'transcript-export-option-label';
    nameEl.textContent = option.label;
    header.appendChild(nameEl);

    const extEl = document.createElement('span');
    extEl.className = 'transcript-export-option-ext';
    extEl.textContent = option.extLabel;
    header.appendChild(extEl);

    if (!option.available) {
      const badgeEl = document.createElement('span');
      badgeEl.className = 'transcript-export-option-badge';
      badgeEl.textContent = 'Unavailable';
      header.appendChild(badgeEl);
    }

    const descEl = document.createElement('span');
    descEl.className = 'transcript-export-option-desc';
    descEl.textContent = option.description;

    body.appendChild(header);
    body.appendChild(descEl);
    label.appendChild(input);
    label.appendChild(body);
    optionsContainer.appendChild(label);
  }

  if (noticeEl && noticeTextEl) {
    const noticeText = config.captionsUnavailableNotice || '';
    noticeTextEl.textContent = noticeText;
    noticeEl.hidden = !noticeText;
  }
  if (retranscribeBtn) {
    retranscribeBtn.hidden = !config.canRetranscribe;
  }
  renderTranscriptExportRetranscribeState();
  updateTranscriptExportSubtitleControls();
}

/** The button shows the work on the recording in the window, not on another one. */
function renderTranscriptExportRetranscribeState() {
  const button = document.getElementById('transcript-export-retranscribe-btn');
  if (!button) return;
  const busy = captionRetranscriptionIds.has(activeTranscriptExportContext?.meetingId);
  button.disabled = busy;
  button.textContent = busy ? 'Transcribing…' : 'Retranscribe';
}

/** The Details view under the error of the window, or null. */
let transcriptExportErrorDetails = null;

function showTranscriptExportError(message, details = '') {
  const errorEl = document.getElementById('transcript-export-error');
  if (!errorEl) return;
  transcriptExportErrorDetails?.remove();
  transcriptExportErrorDetails = message ? createErrorDetails(details) : null;
  // Shown before it gets its text, because a screen reader reads out what changes in a visible alert.
  errorEl.hidden = !message;
  errorEl.textContent = message;
  if (transcriptExportErrorDetails) errorEl.parentElement?.append(transcriptExportErrorDetails);
  // The window scrolls under its buttons, and the error is its last line.
  if (message) (transcriptExportErrorDetails || errorEl).scrollIntoView?.({ block: 'nearest' });
}

/** Refusals of main that name the next step. Everything else gets the sentence of the place that saves. */
const SAVE_REFUSALS = [
  [/^The file could not be saved there(?: \([A-Z0-9_]+\))?\. Choose another folder or name\.$/],
  [/^AvaNevis keeps its own data in that folder\. Choose another folder\.$/],
  [/^The selected file is a link or not a regular file\. Choose another name or folder\.$/],
];

function describeSaveFailure(error, fallback = 'The transcript could not be saved. Try again, or choose another format.') {
  return window.errorMessageHelpers.describeError(error, { texts: SAVE_REFUSALS, fallback });
}

function closeTranscriptExportDialog({ restoreFocus = true } = {}) {
  const modal = document.getElementById('transcript-export-modal');
  if (!modal) return;
  modal.classList.add('hidden');
  activeTranscriptExportContext = null;
  const trigger = transcriptExportTriggerElement;
  transcriptExportTriggerElement = null;
  if (restoreFocus && trigger && typeof trigger.focus === 'function' && !trigger.disabled) {
    trigger.focus();
  }
}

function getTranscriptExportConfig(meeting) {
  const config = buildExportFormatOptions({
    captionsAvailable: Boolean(meeting && meeting.captionsAvailable),
    captionsStatus: (meeting && meeting.captionsStatus) || 'missing',
    hasAudio: Boolean(meeting && meeting.id && meeting.audioPath),
  });
  const retry = meeting ? getMeetingRetry(meeting) : { available: true };
  if (config.canRetranscribe && !retry.available) {
    config.canRetranscribe = false;
    config.captionsUnavailableNotice = `Couldn’t rebuild subtitle timings from audio. ${retry.reason}`;
  } else if (config.canRetranscribe && describeRetryUse(retry)) {
    config.captionsUnavailableNotice += ` Retranscribe: ${describeRetryUse(retry)}`;
  }
  return config;
}

/** Names the engine that a re-transcription uses, once its status is known. The chosen format stays. */
function refreshTranscriptExportNotice() {
  const context = activeTranscriptExportContext;
  const selected = document.querySelector('input[name="transcript-export-format"]:checked');
  context.config = getTranscriptExportConfig(context.meeting);
  renderTranscriptExportFormatOptions(context.config, selected ? selected.value : undefined);
}

/** Gives the open window the recording as it is after a re-transcription. The text from before is never kept. */
function refreshTranscriptExportContext(refreshed) {
  const context = activeTranscriptExportContext;
  if (!refreshed) {
    context.content = '';
    context.emptyReason = 'Could not load the new transcript. Close this window, then export again.';
    return;
  }
  context.meeting = refreshed;
  context.content = hasMeetingTranscript(refreshed) ? refreshed.transcript : '';
  context.emptyReason = 'The new transcript is empty, so there is nothing to export.';
  context.suggestedName = refreshed.title || context.suggestedName;
  context.config = getTranscriptExportConfig(refreshed);
  renderTranscriptExportFormatOptions(context.config, refreshed.captionsAvailable ? 'srt' : 'md');
}

function openTranscriptExportDialog({ suggestedName, content, meeting = null, triggerElement = null }) {
  const modal = document.getElementById('transcript-export-modal');
  const form = document.getElementById('transcript-export-form');
  const nameEl = document.getElementById('transcript-export-meeting-name');
  const includeTimestampsEl = document.getElementById('transcript-export-include-timestamps');
  const includeSpeakersEl = document.getElementById('transcript-export-include-speakers');
  const useVoiceTagsEl = document.getElementById('transcript-export-use-voice-tags');
  const confirmBtn = document.getElementById('transcript-export-confirm');
  if (!modal || !form) return false;

  const meetingId = meeting && meeting.id ? String(meeting.id).trim() : '';
  const config = getTranscriptExportConfig(meeting);

  activeTranscriptExportContext = {
    suggestedName,
    content,
    meetingId,
    meeting,
    config,
    saving: false,
  };
  transcriptExportTriggerElement = triggerElement || document.activeElement;

  const savedPrefs = typeof normalizeSettingsPreferences === 'function' && typeof loadSettings === 'function'
    ? normalizeSettingsPreferences(loadSettings())
    : { defaultExportFormat: config.defaultFormat, exportIncludeTimestamps: true, exportIncludeSpeakers: true };
  const preferredFormatOption = Array.isArray(config.options)
    ? config.options.find((opt) => opt.format === savedPrefs.defaultExportFormat && opt.available)
    : null;
  const initialFormat = preferredFormatOption ? preferredFormatOption.format : config.defaultFormat;

  if (nameEl) nameEl.textContent = suggestedName || 'Transcript';
  if (includeTimestampsEl) includeTimestampsEl.checked = savedPrefs.exportIncludeTimestamps !== false;
  if (includeSpeakersEl) includeSpeakersEl.checked = savedPrefs.exportIncludeSpeakers !== false;
  if (useVoiceTagsEl) useVoiceTagsEl.checked = false;
  showTranscriptExportError('');
  if (confirmBtn) {
    confirmBtn.disabled = false;
    confirmBtn.textContent = 'Save as…';
  }

  renderTranscriptExportFormatOptions(config, initialFormat);
  modal.classList.remove('hidden');

  const checkedRadio = form.querySelector('input[name="transcript-export-format"]:checked');
  if (checkedRadio) {
    checkedRadio.focus();
  }
  return true;
}

/**
 * Only the text of an error passes from main to the page, but the recording keeps its code. Returns the error with the
 * code of the attempt that just failed. When main refused before it saved that attempt, the recording still has the
 * reason of an earlier one, and the error stays as it is. `before` is the recording as it was before the Retry.
 */
async function withStoredFailureCode(error, before) {
  if (!before || window.transcriptionErrorHelpers.describeTranscriptionError(error).endedByPerson) return error;
  const stored = await window.electronAPI.getMeeting(String(before.id)).catch(() => null);
  const attemptId = stored?.transcriptionRequest?.attemptId;
  if (stored?.transcriptionStatus !== 'failed' || !attemptId || attemptId === before.transcriptionRequest?.attemptId) return error;
  syncMeetingInList(stored);
  const { errorCodeOf, rawErrorText } = window.errorMessageHelpers;
  const code = errorCodeOf(stored.transcriptionError);
  return code ? Object.assign(new Error(rawErrorText(error)), { code }) : error;
}

/** Recordings with a Retry of this window that has not answered. Its caller says how it failed. */
const retriesAwaitingAnswer = new Set();

/**
 * Every Retry of the page. When main answers that speaker names or edited text would be lost, the user is asked, and
 * the answer counts only for what main described. Returns null when nothing was started. `shownAttemptId` is read before
 * a press waits for anything: main starts nothing for a recording that got another transcript since.
 */
async function retryTranscriptionAskingFirst(meetingId, retry, { title, saveCopy, shownAttemptId }) {
  const before = findMeetingById(meetingId);
  let replacementStamp = '';
  for (;;) {
    let result;
    retriesAwaitingAnswer.add(String(meetingId));
    try {
      result = await window.electronAPI.retryTranscription(buildOrdinaryRetryOptions(meetingId, retry, replacementStamp, shownAttemptId));
    } catch (error) {
      throw await withStoredFailureCode(error, before);
    } finally {
      retriesAwaitingAnswer.delete(String(meetingId));
    }
    if (result?.code === 'TRANSCRIPT_NOT_READABLE') {
      showAppToast(result.error, 'error');
      addLog(result.error, 'error');
      return null;
    }
    if (result?.code === 'TRANSCRIPT_IS_NEWER') {
      showAppToast(result.error, 'warning');
      addLog(result.error, 'warning');
      await loadMeetingHistory();
      await showFinishedTranscription(String(meetingId));
      return null;
    }
    if (result?.code !== 'REPLACEMENT_NOT_CONFIRMED') return result;
    // A question that is open already keeps its place; the user did not see this one.
    const answer = isQuestionDialogOpen() ? 'cancel'
      : await showQuestionDialog(window.transcriptionRetryHelpers.describeReplacementQuestion(result.replacement, title));
    if (answer !== 'replace') {
      addLog(`Not started. The transcript for ${title || 'the recording'} wasn’t changed.`);
      if (answer === 'save-copy') await saveCopy();
      return null;
    }
    replacementStamp = result.replacement.stamp;
  }
}

async function retranscribeMeetingForCaptions(meetingId) {
  const id = String(meetingId || '').trim();
  // The answer comes after a whole transcription. The window may show another recording by then.
  const isShown = () => activeTranscriptExportContext?.meetingId === id;
  if (!id || captionRetranscriptionIds.has(id) || (isShown() && activeTranscriptExportContext.saving)) return;
  const contextMeeting = isShown() ? activeTranscriptExportContext.meeting : null;
  const shownAttemptId = contextMeeting ? getShownAttemptId(contextMeeting) : null;
  captionRetranscriptionIds.add(id);
  renderTranscriptExportRetranscribeState();
  let retry = contextMeeting ? getMeetingRetry(contextMeeting) : null;
  if (retry?.needsCheck) {
    const shown = retry;
    await checkRetryEngines(retry.uncheckedEngines);
    retry = getMeetingRetry(contextMeeting);
    const waits = waitsForSecondPress(id, shown, retry, 'Retranscribe');
    if (isShown()) refreshTranscriptExportNotice();
    else if (waits) showAppToast(describeSecondPress(retry, 'Retranscribe'), 'warning');
    if (waits) {
      captionRetranscriptionIds.delete(id);
      renderTranscriptExportRetranscribeState();
      return;
    }
  }
  if (retry && !retry.available) {
    captionRetranscriptionIds.delete(id);
    renderTranscriptExportRetranscribeState();
    if (isShown()) showTranscriptExportError(retry.reason);
    else reportUnavailableTranscription(retry.reason, contextMeeting.title);
    return;
  }
  if (offersRetryModel(retry)) {
    captionRetranscriptionIds.delete(id);
    renderTranscriptExportRetranscribeState();
    return;
  }
  if (isShown()) showTranscriptExportError('');
  addLog(`Transcribing recording ${id} again to make subtitle timings${describeRetryRun(retry)}`);
  try {
    const result = await retryTranscriptionAskingFirst(id, retry, {
      shownAttemptId,
      title: (contextMeeting || findMeetingById(id))?.title,
      saveCopy: () => {
        if (isShown()) document.getElementById('transcript-export-confirm')?.focus();
        else return openTranscriptExportForMeeting(id);
      },
    });
    if (!result) return;
    if (typeof clearInFlightQueueHistoryRefresh === 'function') {
      clearInFlightQueueHistoryRefresh();
    }
    if (result && result.meeting) {
      syncMeetingInList(result.meeting);
    }
    await loadMeetingHistory();
    // An answer that was asked for before the re-transcription holds the old text.
    if (typeof invalidateMeetingDetailCache === 'function') invalidateMeetingDetailCache(id);
    const refreshed = String(currentMeetingId || '') === id
      ? await refreshMeetingDetails(id)
      : await fetchMeetingDetailsCoalesced(id).catch(() => null);
    if (isShown()) {
      refreshTranscriptExportContext(refreshed);
      if (!activeTranscriptExportContext.content) showTranscriptExportError(activeTranscriptExportContext.emptyReason);
    }
    addLog('Transcription completed.');
  } catch (error) {
    // The new transcript can be saved already, for example when a cancel came too late.
    if (typeof invalidateMeetingDetailCache === 'function') invalidateMeetingDetailCache(id);
    const refreshed = isShown() ? await fetchMeetingDetailsCoalesced(id).catch(() => null) : null;
    if (isShown()) refreshTranscriptExportContext(refreshed);
    if (isShown()) {
      const { message, details } = window.transcriptionErrorHelpers.describeTranscriptionError(error, { lead: 'Couldn’t transcribe this recording.', runLabel: retry?.runLabel });
      showTranscriptExportError(message, details);
      logFailedTranscription(error);
    } else {
      reportFailedTranscription(error, {
        meetingId: id, title: (contextMeeting || findMeetingById(id))?.title, runLabel: retry?.runLabel, named: true,
      });
    }
  } finally {
    captionRetranscriptionIds.delete(id);
    renderTranscriptExportRetranscribeState();
  }
}

function setupTranscriptExportDialog() {
  const modal = document.getElementById('transcript-export-modal');
  const form = document.getElementById('transcript-export-form');
  const optionsEl = document.getElementById('transcript-export-options');
  const cancelBtn = document.getElementById('transcript-export-cancel');
  const retranscribeBtn = document.getElementById('transcript-export-retranscribe-btn');
  const confirmBtn = document.getElementById('transcript-export-confirm');
  if (!modal || !form || modal.dataset.bound === 'true') return;
  modal.dataset.bound = 'true';

  optionsEl?.addEventListener('change', () => {
    for (const label of optionsEl.querySelectorAll('.transcript-export-option')) {
      const radio = label.querySelector('input[type="radio"]');
      label.classList.toggle('is-selected', Boolean(radio && radio.checked));
    }
    showTranscriptExportError('');
    updateTranscriptExportSubtitleControls();
  });

  cancelBtn?.addEventListener('click', () => {
    closeTranscriptExportDialog();
  });

  retranscribeBtn?.addEventListener('click', () => {
    if (activeTranscriptExportContext && activeTranscriptExportContext.meetingId) {
      void retranscribeMeetingForCaptions(activeTranscriptExportContext.meetingId);
    }
  });

  modal.addEventListener('click', (event) => {
    if (event.target === modal) {
      closeTranscriptExportDialog({ restoreFocus: false });
    }
  });

  document.addEventListener('keydown', (event) => {
    if (event.defaultPrevented) return;
    if (modal.classList.contains('hidden') || modal.inert || (typeof isPageLocked === 'function' && isPageLocked())) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopImmediatePropagation();
      closeTranscriptExportDialog();
      return;
    }
    if (event.key !== 'Tab') return;
    const focusables = [...modal.querySelectorAll('input:not(:disabled), button:not(:disabled), [tabindex="0"]')]
      .filter((element) => !element.hidden && element.offsetParent !== null);
    if (focusables.length === 0) return;
    const activeIndex = focusables.indexOf(document.activeElement);
    if (event.shiftKey && activeIndex <= 0) {
      event.preventDefault();
      focusables[focusables.length - 1].focus();
    } else if (!event.shiftKey && (activeIndex === -1 || activeIndex === focusables.length - 1)) {
      event.preventDefault();
      focusables[0].focus();
    }
  });

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const context = activeTranscriptExportContext;
    if (!context || context.saving || captionRetranscriptionIds.has(context.meetingId)) return;
    // The window can be closed, and opened again, while the file is written.
    const isShown = () => activeTranscriptExportContext === context;
    const reportFailure = (message, details = '') => {
      if (isShown()) showTranscriptExportError(message, details);
      else showAppToast(message, 'error', undefined, { details });
    };
    const selectedRadio = form.querySelector('input[name="transcript-export-format"]:checked');
    const format = selectedRadio ? selectedRadio.value : 'md';
    const includeTimestamps = Boolean(document.getElementById('transcript-export-include-timestamps')?.checked ?? true);
    const includeSpeakers = Boolean(document.getElementById('transcript-export-include-speakers')?.checked ?? true);
    const useVoiceTags = Boolean(document.getElementById('transcript-export-use-voice-tags')?.checked);

    if (context.emptyReason && !context.content) {
      showTranscriptExportError(context.emptyReason);
      return;
    }

    context.saving = true;
    if (confirmBtn) {
      confirmBtn.disabled = true;
      confirmBtn.textContent = 'Saving…';
    }
    showTranscriptExportError('');

    try {
      const result = await window.electronAPI.saveTranscriptAs({
        suggestedName: context.suggestedName,
        content: context.content,
        format,
        meetingId: context.meetingId || undefined,
        includeTimestamps,
        includeSpeakers,
        useVoiceTags,
      });

      if (result && result.ok === false) {
        const message = result.error || 'Subtitle timing data is unavailable for this recording.';
        reportFailure(message);
        addLog(message, 'warning');
        if (isShown() && context.config) {
          renderTranscriptExportFormatOptions({
            ...context.config,
            captionsUnavailableNotice: message,
            canRetranscribe: Boolean(context.meetingId),
            options: context.config.options.map((opt) => (
              opt.format === 'srt' || opt.format === 'vtt'
                ? { ...opt, available: false, disabledReason: message }
                : opt
            )),
          }, 'md');
        }
        return;
      }

      if (result && !result.canceled && result.filePath) {
        addLog(`Transcript saved to ${result.filePath}`);
        if (isShown()) closeTranscriptExportDialog();
      }
    } catch (err) {
      console.error('Save failed:', err);
      const { message, details } = describeSaveFailure(err);
      reportFailure(message, details);
      addLog(joinErrorDetails(message, details), 'error');
    } finally {
      context.saving = false;
      if (confirmBtn && isShown()) {
        confirmBtn.disabled = false;
        confirmBtn.textContent = 'Save as…';
      }
    }
  });
}

// Save the currently selected history meeting's transcript via native dialog.
async function saveMeetingTranscriptToFile() {
  if (!currentMeetingId) {
    addLog('Select a recording first.', 'warning');
    return;
  }

  const meetingId = currentMeetingId;
  await openTranscriptExportForMeeting(meetingId, { isWanted: () => meetingIdsEqual(currentMeetingId, meetingId) });
}

// Defaults the filename to the meeting's display label so renamed meetings
// save with the user-friendly name they chose.
async function openTranscriptExportForMeeting(meetingId, { isWanted = () => true } = {}) {
  // Never the text on the screen: it can be older than the saved transcript.
  let loaded = null;
  try {
    loaded = await window.electronAPI.getMeeting(meetingId);
  } catch (err) {
    console.error('Failed to load transcript for save:', err);
  }

  if (!isWanted()) {
    return;
  }

  if (!loaded) {
    showAppToast('Could not load the transcript. Try again.', 'error');
    return;
  }
  if (!hasMeetingTranscript(loaded)) {
    showAppToast('This recording has no transcript to export.', 'warning');
    return;
  }

  openTranscriptExportDialog({
    suggestedName: loaded.title || findMeetingById(meetingId)?.title || 'Transcript',
    content: loaded.transcript,
    meeting: loaded,
    triggerElement: document.getElementById('recording-menu-btn'),
  });
}
