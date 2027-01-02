// Summaries of the open recording: generation, progress, errors and the summary language.

let summaryGenerationCancelling = false;
/** What the place of the summary says while this window writes one. */
let summaryRunningText = 'Making summary…';

const SUMMARY_FAILED = 'Couldn’t create the summary.';
const SUMMARY_UNCHANGED = `${SUMMARY_FAILED} Your transcript is unchanged.`;
/** Then "Your transcript is unchanged." would be untrue: there is none, or it changed. */
const NO_TRANSCRIPT_RE = /^Meeting transcript is not available/;
const TRANSCRIPT_CHANGED_RE = /^The transcript changed(?:\.|, or the summary didn[’']t match)/;
const SUMMARY_FILE_FAULTS = {
  full: 'The disk is full. Free some space, then try again.',
  denied: 'A file could not be opened. Close other programs that may use it, then try again.',
  missing: 'A required summary file wasn’t found. Repair this model in Settings > AI Add-ons, then try again.',
};
/** What main refuses in words for a person, which stay. */
const SUMMARY_REFUSALS = [
  [/^AvaNevis could not confirm that the previous local model released memory/],
  [/^Could not create a temporary folder for this summary/],
  [/^No speech was found in this recording/],
  [/^Summaries & Chat setup is not ready/],
  [/^Summary generation is already running/],
  [/^The recording’s language changed/],
  [/^The selected summary model is unavailable/],
  [TRANSCRIPT_CHANGED_RE],
  [/^The transcription of this recording has not finished/],
  [/^This model can’t write a summary in that language/],
  [/^Cannot generate a summary while the app is quitting/],
  [NO_TRANSCRIPT_RE, 'This recording has no transcript to summarize.'],
  [/^Summaries & Chat on Linux need an NVIDIA GPU/, 'Summaries & Chat need an NVIDIA card with driver 580.65.06 or newer (CUDA 13).'],
  [/^Choose an installed model/, 'Choose an installed model in Settings > AI Add-ons.'],
];

function describeSummaryFailure(error) {
  const { message, known, details } = window.errorMessageHelpers.describeError(error, {
    texts: [...window.errorMessageHelpers.fileFaultTexts(SUMMARY_FILE_FAULTS), ...SUMMARY_REFUSALS],
    fallback: 'Try again.',
  });
  // A refusal that stays in its own words is all there is to know.
  const raw = window.errorMessageHelpers.rawErrorText(error);
  const start = NO_TRANSCRIPT_RE.test(raw) || TRANSCRIPT_CHANGED_RE.test(raw) ? SUMMARY_FAILED : SUMMARY_UNCHANGED;
  return { message: `${start} ${message}`, details: known && message === details ? '' : details };
}

function showSummaryMessage(message, isError = false) {
  updateSummaryTagMismatchBanner(null);
  const summaryEl = document.getElementById('meeting-summary');
  if (!summaryEl) {
    return;
  }

  summaryEl.classList.add('is-empty');
  delete summaryEl.dataset.markdown;
  delete summaryEl.dataset.unreadable;
  setPlaceholder(summaryEl, message, isError ? 'placeholder error' : 'placeholder');
  updateSummaryActionState();
}

async function restoreCurrentHistorySummary(
  meetingId,
  message,
  { isError = false, showTab = true, details = '', showToast = true, startedInSight = false, title = '' } = {},
) {
  const formatAwayMessage = (knownTitle) => {
    const listed = typeof meetings !== 'undefined' && Array.isArray(meetings)
      ? meetings.find((item) => meetingIdsEqual(item?.id, meetingId))
      : null;
    const name = String(knownTitle || listed?.title || '').trim();
    if (!name) return message;
    const prefix = 'Couldn’t create the summary.';
    if (message.startsWith(prefix)) {
      return `Couldn’t create the summary for “${name}”.${message.slice(prefix.length)}`;
    }
    return `Couldn’t create the summary for “${name}”. ${message}`;
  };
  const isOnOtherView = () => {
    if (recordingView.place === 'history' && isBehindRecentlyDeleted()) return true;
    return startedInSight && !isRecordingViewShown();
  };

  if (!meetingId || !meetingIdsEqual(currentMeetingId, meetingId)) {
    if (isError && meetingId) showAppToast(formatAwayMessage(title), 'error', 8000, { details });
    return;
  }

  let fullMeeting;
  try {
    fullMeeting = await window.electronAPI.getMeeting(meetingId);
  } catch (error) {
    console.warn(`Could not restore saved summary: ${error.message}`);
  }

  if (!meetingIdsEqual(currentMeetingId, meetingId)) {
    if (isError) showAppToast(formatAwayMessage(fullMeeting?.title || title), 'error', 8000, { details });
    return;
  }

  const away = isOnOtherView();
  if (fullMeeting?.summary?.trim()) {
    renderSummaryMarkdown(fullMeeting.summary, { meeting: fullMeeting, stale: fullMeeting.summaryStale });
    if (isError && away) {
      showAppToast(formatAwayMessage(fullMeeting.title || title), 'error', 8000, { details });
    } else if (isError && showToast) {
      // The saved summary stays on screen, so say why a new one was not made.
      showAppToast(message, 'error', 8000, { details });
    }
  } else {
    showSummaryMessage(message, isError);
    if (showToast) {
      const disclosure = createErrorDetails(details);
      if (disclosure) document.getElementById('meeting-summary')?.appendChild(disclosure);
    }
    if (isError && away) {
      showAppToast(formatAwayMessage(fullMeeting?.title || title), 'error', 8000, { details });
    }
  }
  updateSummaryTagMismatchBanner(fullMeeting);
  if (showTab) activateHistoryDetailTab('summary');
}

// Generate summary never opens Settings by itself. When no model is ready it
// leaves the user on the recording with a button that does.
function offerSummarySetupInSettings(meetingId, message, { showButton = true, buttonLabel = 'Open AI Add-ons', detailsLine = '' } = {}) {
  const summaryEl = document.getElementById('meeting-summary');
  if (!summaryEl || !meetingIdsEqual(currentMeetingId, meetingId)) {
    return;
  }
  const hasSavedSummary = !summaryEl.classList.contains('is-empty');
  if (!hasSavedSummary && !showButton && !detailsLine) {
    return;
  }
  const notice = document.createElement('div');
  notice.className = 'summary-setup-notice';
  if (hasSavedSummary) {
    const text = document.createElement('p');
    text.textContent = message;
    notice.appendChild(text);
  }
  const details = createErrorDetails(detailsLine);
  if (details) notice.appendChild(details);
  if (showButton) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'btn btn-small btn-secondary';
    button.textContent = buttonLabel;
    button.addEventListener('click', openSettingsAtSummaryAddon);
    notice.appendChild(button);
  }
  if (hasSavedSummary) summaryEl.prepend(notice);
  else summaryEl.appendChild(notice);
}

/** Plays the recording from a time in its summary. The summary stays where it is, and the focus too. */
function playFromSummary(startSec) {
  seekMeetingAudio(startSec);
  // The button of the player also says why a file does not play.
  if (document.getElementById('audio-player').paused) document.getElementById('cap-play-btn').click();
}

/** Draws the text of a summary. A time that starts a line of the present transcript is a button, any other stays text. */
function createSummaryTextDrawer(meeting) {
  const starts = new Set(meeting?.audioPath
    ? parseTranscriptMarkdownSegments(meeting.transcript, {}, { withoutHeader: true }).map(({ start }) => parseTimestampStringToSeconds(start)) : []);
  starts.delete(null);
  return (value) => window.historySearchHelpers.splitAtLineTimes(value, starts).map(({ text, startSec }) => {
    if (startSec === undefined) return document.createTextNode(text);
    const time = document.createElement('button');
    time.type = 'button';
    time.className = 'summary-time';
    time.textContent = text;
    time.title = `Play from ${text}`;
    time.setAttribute('aria-label', time.title);
    time.addEventListener('click', () => playFromSummary(startSec));
    return time;
  });
}

/** Drawing a summary again must not lose the focus on a time in it. Without that time the tab gets it. */
function renderSummaryMarkdown(markdown, options = {}) {
  const findTimes = () => [...(document.getElementById('meeting-summary')?.querySelectorAll('.summary-time') || [])];
  const index = findTimes().indexOf(document.activeElement);
  const focused = document.activeElement;
  drawSummaryMarkdown(markdown, options);
  if (index === -1) return;
  const time = findTimes()[index];
  (time?.textContent === focused.textContent ? time : document.getElementById('history-summary-tab-btn')).focus({ preventScroll: true });
}

function drawSummaryMarkdown(markdown, options) {
  const summaryEl = document.getElementById('meeting-summary');
  if (!summaryEl) {
    return;
  }

  summaryEl.classList.remove('is-empty');
  delete summaryEl.dataset.unreadable;
  if (markdown && markdown.trim()) {
    summaryEl.dataset.markdown = markdown;
    // Only the drawn text leaves the head out. What is copied and saved is the whole text.
    renderMarkdownInto(summaryEl, window.summaryHeaderHelpers.stripSummaryHeader(markdown, options.meeting?.ai?.summary), {
      aiLinkPolicy: true, tables: true, drawText: createSummaryTextDrawer(options.meeting),
    });
    const note = window.summaryLanguageHelpers.getUnsureSummaryNote(options.meeting);
    if (note) {
      const status = document.createElement('p');
      status.className = 'language-advice setting-description';
      status.setAttribute('role', 'status');
      status.textContent = note.text;
      summaryEl.prepend(status);
    }
    if (options.stale) {
      const warning = document.createElement('p');
      warning.className = 'summary-stale-warning';
      warning.textContent = 'The transcript changed after this summary was made. Generate it again for the latest version.';
      summaryEl.prepend(warning);
    }
    const report = document.createElement('div');
    report.className = 'summary-report';
    const facts = options.meeting?.ai?.summary;
    report.append(createAiNote({ isAppointment: normalizeTag(facts?.template) === 'appointment' }), createReportLink(facts?.modelId));
    summaryEl.append(report);
    updateSummaryActionState();
    return;
  }

  delete summaryEl.dataset.markdown;
  showSummaryMessage('No summary yet');
}

function updateSummaryActionState() {
  const summaryEl = document.getElementById('meeting-summary');
  const hasSummary = Boolean(summaryEl && summaryEl.dataset.markdown && summaryEl.dataset.markdown.trim());

  ['copy-summary-btn', 'save-summary-btn'].forEach((id) => {
    const button = document.getElementById(id);
    if (button) {
      button.disabled = !hasSummary;
    }
  });

  updateSummaryButtonPlaces();
  const generateButton = document.getElementById('regenerate-summary-btn');
  if (!generateButton) return;
  const label = hasSummary ? 'Regenerate summary' : 'Generate summary';
  // While a summary is written the button says Cancel, and gets this label back afterwards.
  if (generateButton.dataset.originalLabel) generateButton.dataset.originalLabel = label;
  else generateButton.textContent = label;
}

/**
 * "Generate summary" stands where a missing summary will be, when there is a transcript to make it from. While this
 * recording gets one it is the Cancel there, under a sentence, also over an old summary. "Regenerate summary" is in the
 * menu, for a summary that is there.
 */
function updateSummaryButtonPlaces() {
  const summaryEl = document.getElementById('meeting-summary');
  const generate = document.getElementById('generate-summary-btn');
  const regenerate = document.getElementById('regenerate-summary-btn');
  if (!summaryEl || !generate || !regenerate) return;
  const hasSummary = Boolean(summaryEl.dataset?.markdown?.trim());
  const runningHere = Boolean(summaryGenerationMeetingId) && String(summaryGenerationMeetingId) === String(currentMeetingId);
  const transcript = typeof currentMeetingTranscriptGate === 'undefined' || currentMeetingTranscriptGate.summaryAvailable;
  const hidden = !runningHere && (hasSummary || !transcript || Boolean(summaryEl.dataset?.unreadable));
  showSummaryRunning(generate, runningHere);
  if (hidden && !generate.hidden && document.activeElement === generate) {
    document.getElementById('history-summary-tab-btn').focus({ preventScroll: true });
  }
  generate.hidden = hidden;
  regenerate.hidden = !hasSummary || Boolean(summaryGenerationMeetingId);
}

/** The sentence over the Cancel of a summary that is written for the open recording. */
function showSummaryRunning(button, running) {
  const place = button.parentElement;
  if (!place) return;
  let note = place.querySelector('.summary-running-note');
  if (!note) {
    if (!running) return;
    note = document.createElement('p');
    note.className = 'summary-running-note';
    note.setAttribute('role', 'status');
    place.insertBefore(note, button);
  }
  const text = running ? summaryRunningText : '';
  if (note.textContent !== text) note.textContent = text;
  note.hidden = !running;
  place.parentElement?.classList.toggle('is-summary-running', running);
}

function getSummaryButtonMeetingId(button) {
  if (!button) {
    return null;
  }
  return currentMeetingId ? String(currentMeetingId) : null;
}

function getSummaryGenerationButtons() {
  return [
    document.getElementById('generate-summary-btn'),
    document.getElementById('regenerate-summary-btn'),
  ].filter(Boolean);
}

function restoreSummaryGenerationButton(button) {
  if (!button) {
    return;
  }

  button.textContent = button.dataset.originalLabel || button.textContent || 'Generate summary';
  button.classList.remove('is-loading', 'summary-generation-active', 'is-cancelling');
  delete button.dataset.originalLabel;
  button.removeAttribute('aria-busy');
}

function applySummaryActionAvailability() {
  const summary = aiAddonStatusSnapshot && aiAddonStatusSnapshot.features
    ? aiAddonStatusSnapshot.features.summary
    : null;
  // homePromptContext.platform is the authoritative main-process platform.
  // Until it arrives, fall back to the renderer host family so a slow first
  // status fetch cannot leave Generate Summary dead on Windows/macOS.
  const platform = homePromptContext.platform || inferRendererHostFamily(navigator.platform);
  const control = getSummaryActionControlState(summary, {
    platformSupportsSummaries: platform === 'win32' || platform === 'darwin',
  });
  if (aiAddonStatusSnapshot?.summaryLibrary && usableSummaryModels().length) { control.enabled = true; control.title = ''; }
  const transcriptGate = typeof currentMeetingTranscriptGate !== 'undefined' ? currentMeetingTranscriptGate : { summaryAvailable: true };
  if (control.enabled && !transcriptGate.summaryAvailable) { control.enabled = false; control.title = transcriptGate.summaryReason; }
  const mismatchButton = document.getElementById('summary-tag-mismatch-regenerate');
  if (mismatchButton) mismatchButton.disabled = !control.enabled || Boolean(summaryGenerationMeetingId);
  for (const button of getSummaryGenerationButtons()) {
    button.disabled = !control.enabled;
    button.classList?.toggle('btn-primary', transcriptGate.summaryAvailable);
    if (control.title) {
      button.title = control.title;
    } else {
      button.removeAttribute('title');
    }
  }
}

function updateSummaryGenerationButtons() {
  if (typeof syncCudaMigrationActivity === 'function') {
    syncCudaMigrationActivity();
  }
  const mismatchButton = document.getElementById('summary-tag-mismatch-regenerate');
  if (mismatchButton) mismatchButton.disabled = Boolean(summaryGenerationMeetingId);
  const view = getSummaryGenerationButtonView({
    active: Boolean(summaryGenerationMeetingId),
    cancelling: summaryGenerationCancelling,
  });

  if (!view.active) {
    for (const button of getSummaryGenerationButtons()) {
      restoreSummaryGenerationButton(button);
    }
    applySummaryActionAvailability();
    updateSummaryButtonPlaces();
    return;
  }

  updateSummaryButtonPlaces();
  for (const button of getSummaryGenerationButtons()) {
    // The Cancel is the one of the recording it runs for. Another one only says why it cannot start now.
    if (getSummaryButtonMeetingId(button) !== summaryGenerationMeetingId) {
      restoreSummaryGenerationButton(button);
      button.disabled = true;
      button.title = 'Another summary is being written.';
      continue;
    }
    if (!button.dataset.originalLabel) {
      button.dataset.originalLabel = button.textContent;
    }
    button.textContent = view.label;
    button.title = view.title || '';
    button.disabled = summaryGenerationCancelling;
    button.setAttribute('aria-busy', view.ariaBusy ? 'true' : 'false');
    button.classList.remove('btn-primary');
    button.classList.add('is-loading', 'summary-generation-active');
    button.classList.toggle('is-cancelling', summaryGenerationCancelling);
  }
}

let closeSummaryLanguageConfirmation = null;

async function cancelSummaryGeneration(meetingId) {
  if (!summaryGenerationMeetingId || summaryGenerationCancelling) {
    return;
  }

  summaryGenerationCancelling = true;
  updateSummaryGenerationButtons();
  addLog('Canceling summary generation…');
  if (closeSummaryLanguageConfirmation) {
    closeSummaryLanguageConfirmation(null);
    return;
  }

  try {
    const result = await window.electronAPI.cancelSummaryGeneration({ meetingId: meetingId || summaryGenerationMeetingId });
    if (result && result.message && !result.canceled) {
      addLog(result.message, 'warning');
    }
  } catch (error) {
    summaryGenerationCancelling = false;
    updateSummaryGenerationButtons();
    addLog(`Failed to cancel summary generation: ${error.message}`, 'error');
  }
}

function handleSummaryGenerationButtonClick(meetingId, button) {
  if (summaryGenerationMeetingId && String(summaryGenerationMeetingId) === String(meetingId || '')) {
    cancelSummaryGeneration(meetingId);
    return;
  }

  generateSummaryForMeeting(meetingId);
}

async function hashSummaryTranscript(text) {
  const digest = await window.crypto.subtle.digest('SHA-256', new TextEncoder().encode((text || '').replace(/\r\n?/g, '\n')));
  return `sha256:${Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('')}`;
}

function prepareRecordingSummary(meeting, policy, sourceTranscriptHash, library = null) {
  const modelSelect = document.getElementById('summary-model-select');
  const modelField = document.getElementById('summary-model-field');
  const manageModels = document.getElementById('summary-manage-models');
  const staticModelLabel = document.getElementById('summary-model-static-label');
  const usableModels = library ? usableSummaryModels(library) : [];
  const helpers = window.summaryLanguageHelpers;
  const settings = loadSettings();
  const choice = helpers.getStartingSummaryChoice(meeting, { setting: settings.summaryLanguage, policy });
  const defaultLanguage = helpers.resolveSummaryChoice(meeting, choice, policy).language;
  const modelLanguages = (item) => item?.languagePolicy?.languages || [];
  let chatOnlyDefaultName = null;
  let autoSelectedModelId = null;
  if (modelField) modelField.hidden = !library;
  if (!library && staticModelLabel) staticModelLabel.hidden = true;
  if (library && modelSelect) {
    modelSelect.replaceChildren();
    const defaultUsable = usableModels.some((model) => model.modelId === library.defaultModelId);
    if (!defaultUsable && usableModels.length !== 1) modelSelect.add(new Option('Choose an installed model', ''));
    for (const model of usableModels) modelSelect.add(new Option(`${model.modelName}${model.modelId === library.defaultModelId ? ' · Main' : ''}`, model.modelId));
    let initialModelId = defaultUsable ? library.defaultModelId : '';
    const defaultModel = defaultUsable ? usableModels.find((item) => item.modelId === library.defaultModelId) : null;
    if (defaultModel && modelLanguages(defaultModel).length === 0) {
      const capable = usableModels.find((item) => modelLanguages(item).includes(defaultLanguage))
        || usableModels.find((item) => modelLanguages(item).length > 0);
      if (capable) {
        initialModelId = capable.modelId;
        autoSelectedModelId = capable.modelId;
        chatOnlyDefaultName = defaultModel.modelName;
      }
    }
    if (usableModels.length === 1) {
      modelSelect.value = usableModels[0].modelId;
      modelSelect.hidden = true;
      modelSelect.disabled = false;
      if (staticModelLabel) {
        staticModelLabel.hidden = false;
        staticModelLabel.textContent = `${usableModels[0].modelName}${usableModels[0].modelId === library.defaultModelId ? ' · Main' : ''}`;
      }
    } else if (usableModels.length === 0) {
      modelSelect.value = '';
      modelSelect.hidden = true;
      modelSelect.disabled = true;
      if (staticModelLabel) staticModelLabel.hidden = true;
    } else {
      modelSelect.value = initialModelId;
      modelSelect.hidden = false;
      modelSelect.disabled = false;
      if (staticModelLabel) staticModelLabel.hidden = true;
    }
  }
  if (manageModels && library) {
    manageModels.hidden = false;
    manageModels.textContent = usableModels.length
      ? 'Manage models'
      : (library.models?.some((m) => m.installed) ? 'Manage models' : 'Set up Summaries & Chat');
  }
  const modal = document.getElementById('summary-language-modal');
  const select = document.getElementById('summary-transcript-language');
  const form = document.getElementById('summary-language-form');
  const cancel = document.getElementById('summary-language-cancel');
  const submit = document.getElementById('summary-language-confirm');
  const message = document.getElementById('summary-language-message');
  const speakerFieldset = document.getElementById('summary-speaker-fieldset');
  const speakerRows = document.getElementById('summary-speaker-rows');
  const formatSelect = document.getElementById('summary-recording-tag');
  const formatPreview = document.getElementById('summary-format-preview');
  const fields = new Map();
  // The person may have opened another recording meanwhile, so the window names its own.
  document.getElementById('summary-language-recording').textContent = meeting.title || 'this recording';
  const names = meeting.ai?.diarization?.speakerNames || {};
  const samples = extractSpeakerSamples(parseTranscriptMarkdownSegments(meeting.transcript));
  const showSpeakers = shouldPromptSpeakerNamesBeforeSummary(meeting, samples);
  const controller = new AbortController();
  const historyPlayer = document.getElementById('audio-player');
  const useHistoryPlayer = meeting.id && meetingIdsEqual(meeting.id, currentMeetingId);
  const dedicatedPlayer = showSpeakers && !useHistoryPlayer && meeting.audioPath ? new Audio() : null;
  if (dedicatedPlayer) dedicatedPlayer.src = window.electronAPI.buildFileUrl(meeting.audioPath);
  speakerRows.replaceChildren();
  speakerFieldset.hidden = !showSpeakers;
  formatSelect.replaceChildren(...RECORDING_TAGS.map(({ label, slug }) =>
    new Option(slug === 'other' ? 'General (Other)' : label, slug)));
  const savedTemplate = !getSummaryTagMismatch(meeting) ? normalizeTag(meeting.ai?.summary?.template) : null;
  formatSelect.value = savedTemplate || normalizeTag(meeting.tag) || 'other';
  const updateFormat = () => {
    formatPreview.textContent = getTagMeta(formatSelect.value).formatPreview;
  };
  formatSelect.addEventListener('change', updateFormat, { signal: controller.signal });
  updateFormat();
  if (!speakerFieldset.hidden) {
    const player = useHistoryPlayer ? historyPlayer : dedicatedPlayer;
    for (const sample of samples) {
      const { row, field } = buildSpeakerRow('summary-speaker', sample, names, player, controller.signal);
      fields.set(sample.speaker, field);
      speakerRows.appendChild(row);
    }
  }
  const previousFocus = document.activeElement;
  const recordingLanguage = helpers.getUnofferedRecordingLanguage(meeting, policy.languages)
    ? null : helpers.resolveRecordingLanguage(meeting, policy.languages);
  fillSummaryLanguages(select, settings, policy, recordingLanguage, choice);
  let saving = false;
  let switched = '';
  const modelNote = document.getElementById('summary-model-note');
  const advice = document.getElementById('summary-language-advice');
  const action = document.getElementById('summary-model-advice-action');
  const update = () => {
    const model = usableModels.find(item => item.modelId === modelSelect?.value);
    const { language } = helpers.resolveSummaryChoice(meeting, select.value, policy);
    const available = library ? modelLanguages(model).includes(language) : policy.languages.includes(language);
    submit.disabled = saving || !available;
    const messages = helpers.getSummaryChoiceMessages(meeting, select.value, policy);
    const lines = messages.map(item => item.text);
    if (!messages.some(item => item.key.startsWith('differentLanguage'))) lines.unshift(`Written in ${policy.names?.[language] || helpers.resolveLanguageDisplayName(language)}.`);
    let modelText = '';
    if (switched) modelText = `Uses ${switched} for this summary only.`;
    else if (chatOnlyDefaultName && model?.modelId === autoSelectedModelId) {
      modelText = `Using ${model.modelName} for this summary. ${chatOnlyDefaultName} is for Chat only on this computer.`;
    }
    if (modelNote) {
      modelNote.textContent = modelText;
      modelNote.hidden = !modelText;
    }
    message.textContent = available ? lines.join(' ')
      : model ? `${model.modelName} is for Chat only on this computer. Choose another model for summaries.`
      : 'Your main model isn’t available. Pick another installed model.';
    const note = available ? helpers.getWeakLanguageNote({ model, language, usableModels, defaultModelId: library?.defaultModelId }) : null;
    if (advice) {
      advice.hidden = !note;
      document.getElementById('summary-model-advice-text').textContent = note?.text || '';
      action.disabled = saving;
      action.textContent = note?.action.text || '';
      action.onclick = note ? () => {
        if (!note.betterModelId) return manageModels.click();
        modelSelect.value = note.betterModelId;
        switched = note.values.betterModel;
        update();
        modelSelect.focus();
      } : null;
    }
  };
  update();
  modal.classList.remove('hidden');
  select.focus();
  return new Promise((resolve) => {
    let closed = false;
    const close = (language) => {
      if (closed) return;
      closed = true;
      stopSpeakerPreview?.();
      if (action) action.onclick = null;
      controller.abort();
      if (dedicatedPlayer) {
        dedicatedPlayer.removeAttribute('src');
        dedicatedPlayer.load();
      }
      modal.classList.add('hidden');
      form.removeEventListener('submit', onSubmit);
      select.removeEventListener('change', update);
      cancel.removeEventListener('click', onCancel);
      document.removeEventListener('keydown', onKey);
      closeSummaryLanguageConfirmation = null;
      if (previousFocus?.isConnected) previousFocus.focus();
      resolve(language);
    };
    const onSubmit = async (event) => {
      event.preventDefault();
      if (saving || submit.disabled) return;
      const request = helpers.buildSummaryLanguageRequest(meeting, select.value, policy);
      const selectedModelId = modelSelect?.value || null;
      const template = formatSelect.value;
      const editedNames = { ...names };
      for (const [speaker, field] of fields) editedNames[speaker] = field.value;
      const speakerNames = diffSpeakerNames(names, editedNames);
      const updates = {};
      if (Object.keys(speakerNames).length) {
        updates.speakerNames = speakerNames;
        updates.expectedSourceTranscriptHash = sourceTranscriptHash;
        updates.expectedTranscriptionAttemptId = meeting.transcriptionResult?.attemptId || '';
      }
      if (Object.keys(updates).length) {
        saving = true;
        submit.disabled = true;
        message.textContent = 'Saving speaker names…';
        try {
          const updated = await window.electronAPI.updateMeeting(meeting.id, updates);
          if (typeof clearInFlightQueueHistoryRefresh === 'function') {
            clearInFlightQueueHistoryRefresh();
          }
          if (closed) return;
          syncMeetingInList(updated);
          if (meetingIdsEqual(currentMeetingId, updated.id)) {
            applyTagPillView(document.getElementById('meeting-tag-btn'), document.getElementById('meeting-tag-btn-label'), updated.tag);
            if (!historySpeakers) updateSummaryTagMismatchBanner(updated);
          }
          if (historySpeakers && meetingIdsEqual(historySpeakers.meeting.id, updated.id)) {
            historySpeakers.names = updated.ai?.diarization?.speakerNames || {};
            for (const [speaker, field] of historySpeakers.fields) {
              // A name that History could not store stays in its field, unless it was just saved here.
              if (historySpeakers.failedSpeakers.has(speaker) && !(speaker in speakerNames)) continue;
              historySpeakers.failedSpeakers.delete(speaker);
              field.value = historySpeakers.names[speaker] || '';
              historySpeakers.requestedNames.set(speaker, field.value);
            }
            updateHistorySpeakerLabels(historySpeakers, updated);
            historySpeakers.showSaveState();
          }
          renderHistoryTagFilterBar();
          renderActivityList();
          if (chatState.popoverOpen) renderScopePopover();
          if (meetingSearchQueryNormalized || meetingSearchDebounceTimer) {
            clearTimeout(meetingSearchDebounceTimer);
            meetingSearchDebounceTimer = null;
            void runHistorySearch(meetingSearchQuery);
          }
        } catch (error) {
          if (closed) return;
          saving = false;
          update();
          message.textContent = 'Couldn’t save speaker names. Try again, or close and reopen Prepare summary.';
          console.warn('Summary preparation update failed:', error.message);
          return;
        }
      }
      close({ ...request, modelId: selectedModelId, template });
    };
    const onCancel = () => close(null);
    const onKey = (event) => {
      if (event.defaultPrevented) return;
      if (modal.classList.contains('hidden') || modal.inert || (typeof isPageLocked === 'function' && isPageLocked())) return;
      if (event.key === 'Escape') { event.preventDefault(); event.stopImmediatePropagation(); close(null); return; }
      if (event.key !== 'Tab') return;
      const elements = [...modal.querySelectorAll('button:not(:disabled), input:not(:disabled), select:not(:disabled)')]
        .filter((element) => !element.closest('[hidden]'));
      const index = elements.indexOf(document.activeElement);
      const next = event.shiftKey ? index - 1 : index + 1;
      if (elements.length && (index === -1 || next < 0 || next >= elements.length)) {
        event.preventDefault();
        elements[event.shiftKey ? elements.length - 1 : 0].focus();
      }
    };
    closeSummaryLanguageConfirmation = close;
    form.addEventListener('submit', onSubmit);
    select.addEventListener('change', update);
    modelSelect?.addEventListener('change', () => {
      switched = '';
      update();
    }, { signal: controller.signal });
    manageModels?.addEventListener('click', () => {
      close(null);
      openSettingsAtSummaryAddon();
    }, { signal: controller.signal });
    cancel.addEventListener('click', onCancel);
    document.addEventListener('keydown', onKey);
  });
}

let lastSummaryErrorEvent = null;
let lastHistoryQaErrorEvent = null;

async function generateSummaryForMeeting(meetingId) {
  if (!meetingId) {
    addLog('Save a transcript before generating a summary.', 'warning');
    return;
  }

  const normalizedMeetingId = String(meetingId);

  if (summaryGenerationMeetingId) {
    addLog('Summary generation is already running.', 'warning');
    return;
  }

  summaryGenerationMeetingId = normalizedMeetingId;
  summaryGenerationCancelling = false;
  summaryRunningText = 'Making summary…';
  lastSummaryErrorEvent = null;
  const startedInSight = isRecordingViewShown();
  let meetingTitle = '';
  updateSummaryGenerationButtons();

  addLog('Checking summary availability…');
  let aiStatus;
  try {
    await historySpeakers?.flushPendingSaves();
    aiStatus = await window.electronAPI.getAiAddonStatus();
  } catch (error) {
    showSummaryActionError(window.errorMessageHelpers.describeError(error, {
      texts: window.errorMessageHelpers.fileFaultTexts(SUMMARY_FILE_FAULTS), fallback: 'Couldn’t start the summary. Try again.',
    }));
    summaryGenerationMeetingId = null;
    summaryGenerationCancelling = false;
    updateSummaryGenerationButtons();
    return;
  }

  if (summaryGenerationCancelling) {
    addLog('Summary canceled. Your transcript is unchanged.', 'warning');
    await restoreCurrentHistorySummary(normalizedMeetingId, 'Summary canceled. Your transcript is unchanged.');
    summaryGenerationMeetingId = null;
    summaryGenerationCancelling = false;
    updateSummaryGenerationButtons();
    return;
  }

  const summaryStatus = aiStatus && aiStatus.features && aiStatus.features.summary;
  const library = aiStatus?.summaryLibrary;
  aiAddonStatusSnapshot = aiStatus;
  if (library ? !usableSummaryModels(library).length : (!summaryStatus || !summaryStatus.setupComplete || summaryStatus.status !== 'ready')) {
    const hasOutdatedRuntime = library
      ? library.models?.some((model) => model && model.installed && summaryModelNeedsRepair(model)) === true
      : summaryStatus?.runtimeOutdated === true;
    const message = hasOutdatedRuntime
      ? 'This model needs repair before it can run. Repair it in Settings > AI Add-ons.'
      : getSummarySetupMessage(summaryStatus);
    addLog(message, summaryStatus && summaryStatus.status === 'unsupported' ? 'error' : 'warning');
    await restoreCurrentHistorySummary(normalizedMeetingId, message, {
      isError: hasOutdatedRuntime || summaryStatus?.status === 'error',
      showToast: false,
      startedInSight,
    });
    offerSummarySetupInSettings(normalizedMeetingId, message, {
      buttonLabel: hasOutdatedRuntime ? 'Repair in Settings' : 'Open AI Add-ons',
    });
    summaryGenerationMeetingId = null;
    summaryGenerationCancelling = false;
    updateSummaryGenerationButtons();
    return;
  }

  try {
    const policy = (library && usableSummaryModels(library).find(item => item.languagePolicy?.languages?.length)?.languagePolicy) || summaryStatus?.languagePolicy;
    if (!policy || (!library && !policy.languages?.length)) throw new Error('Choose an installed model');
    await historySpeakers?.flushPendingSaves();
    const meeting = await window.electronAPI.getMeeting(normalizedMeetingId, {
      textLanguage: true,
      includeSummary: false,
      includeCaptions: false,
    });
    meetingTitle = meeting?.title || '';
    const sourceTranscriptHash = await hashSummaryTranscript(meeting?.transcript);
    if (summaryGenerationCancelling || summaryGenerationMeetingId !== normalizedMeetingId || rendererQuitCommitted) throw new Error('Summary generation canceled.');
    const selection = await prepareRecordingSummary(meeting, policy, sourceTranscriptHash, library);
    const summaryLanguage = selection?.summaryLanguage;
    if (!summaryLanguage || summaryGenerationCancelling || summaryGenerationMeetingId !== normalizedMeetingId || rendererQuitCommitted) {
      await restoreCurrentHistorySummary(normalizedMeetingId, 'Summary canceled. Your transcript is unchanged.', { showTab: false });
      return;
    }
    summaryRunningText = `Making summary in ${policy.names[summaryLanguage]}…`;
    updateSummaryGenerationButtons();
    addLog(`Writing summary in ${policy.names[summaryLanguage]}…`);
    lastSummaryErrorEvent = null;
    const summaryProfileSelect = document.getElementById('summary-profile-select');
    const result = await window.electronAPI.generateSummary({
      meetingId: normalizedMeetingId,
      summaryLanguage,
      summaryLanguageSource: selection.summaryLanguageSource,
      sourceTranscriptHash,
      modelId: selection.modelId || undefined,
      template: selection.template,
      profile: (summaryProfileSelect && summaryProfileSelect.value) || summaryStatus.profile || DEFAULT_SUMMARY_PROFILE,
    });

    if (meetingIdsEqual(currentMeetingId, normalizedMeetingId)) {
      let fullMeeting;
      try {
        fullMeeting = await window.electronAPI.getMeeting(normalizedMeetingId, { includeCaptions: false });
        // Main answers with an empty text when it cannot read the file.
        if (!fullMeeting?.summary?.trim()) throw new Error('The summary file could not be read.');
      } catch (error) {
        const failure = window.errorMessageHelpers.describeError(error, { fallback: 'The summary was created, but it could not be shown. Open the recording again.' });
        showSummaryActionError(failure);
        syncMeetingInList(result && result.meeting);
        await restoreCurrentHistorySummary(normalizedMeetingId, failure.message);
        return;
      }
      syncMeetingInList((result && result.meeting) || fullMeeting);
      if (meetingIdsEqual(currentMeetingId, normalizedMeetingId)) {
        updateSummaryFacts(fullMeeting);
        renderSummaryMarkdown(fullMeeting.summary, { meeting: fullMeeting, stale: fullMeeting.summaryStale });
        updateSummaryTagMismatchBanner(fullMeeting);
        activateHistoryDetailTab('summary');
      }
    } else {
      syncMeetingInList(result && result.meeting);
    }

    addLog('Summary ready.');
  } catch (error) {
    console.error('Failed to generate summary:', error);
    const wasCancelled = error && (error.code === 'AI_ADDON_SETUP_CANCELLED' || error.name === 'AbortError' || /cancell?ed/i.test(error.message || ''));
    if (wasCancelled) {
      addLog('Summary canceled. Your transcript is unchanged.', 'warning');
      await restoreCurrentHistorySummary(normalizedMeetingId, 'Summary canceled. Your transcript is unchanged.');
      return;
    }

    const matchingErrorEvent = lastSummaryErrorEvent
      && (!lastSummaryErrorEvent.meetingId || meetingIdsEqual(lastSummaryErrorEvent.meetingId, normalizedMeetingId))
      ? lastSummaryErrorEvent
      : null;
    lastSummaryErrorEvent = null;
    const failureView = formatSummaryFailureView({
      errorCode: matchingErrorEvent?.errorCode || error?.code,
      errorDetails: matchingErrorEvent?.errorDetails || error?.details,
      fallbackMessage: stripIpcErrorPrefix(error.message),
    });
    if (failureView.coded) {
      const logMessage = failureView.detailsLine
        ? `${failureView.message} (${failureView.detailsLine})`
        : failureView.message;
      addLog(logMessage, 'error');
      await restoreCurrentHistorySummary(normalizedMeetingId, failureView.message, {
        isError: true,
        details: failureView.detailsLine,
        showToast: false,
        startedInSight,
        title: meetingTitle,
      });
      offerSummarySetupInSettings(normalizedMeetingId, failureView.message, {
        showButton: failureView.showRepairButton,
        buttonLabel: 'Repair in Settings',
        detailsLine: failureView.detailsLine,
      });
      return;
    }

    const { message, details } = describeSummaryFailure(error);
    addLog(joinErrorDetails(message, details), 'error');
    await restoreCurrentHistorySummary(normalizedMeetingId, message, {
      isError: true,
      details,
      startedInSight,
      title: meetingTitle,
    });
  } finally {
    summaryGenerationMeetingId = null;
    summaryGenerationCancelling = false;
    lastSummaryErrorEvent = null;
    updateSummaryGenerationButtons();
  }
}

function getCurrentSummaryMarkdown() {
  const summaryEl = document.getElementById('meeting-summary');
  return (summaryEl && summaryEl.dataset.markdown) || '';
}

/** An error of Save or Copy: it stays, with the raw text behind Details. */
function showSummaryActionError({ message, details }) {
  addLog(joinErrorDetails(message, details), 'error');
  showAppToast(message, 'error', undefined, { details });
}

function copyMeetingSummary() {
  const text = getCurrentSummaryMarkdown();
  if (!text.trim()) {
    addLog('No summary available to copy.', 'warning');
    return;
  }

  navigator.clipboard.writeText(text).then(() => {
    const btn = document.getElementById('copy-summary-btn');
    setCopyButtonState(btn, 'Copied', true);

    setTimeout(() => {
      setCopyButtonState(btn, 'Copy', false);
      updateSummaryActionState();
    }, COPY_SUCCESS_TIMEOUT_MS);
  }).catch(err => {
    console.error('Failed to copy summary:', err);
    showSummaryActionError(window.errorMessageHelpers.describeError(err, {
      fallback: 'The summary could not be copied. Try again, or save it as a file.',
    }));
  });
}

async function saveMeetingSummaryToFile() {
  const meetingId = currentMeetingId;
  if (!meetingId) {
    addLog('Select a recording first.', 'warning');
    return;
  }

  let meeting;
  try {
    meeting = await window.electronAPI.getMeeting(meetingId);
  } catch (err) {
    console.error('Failed to load summary for save:', err);
    showSummaryActionError(describeSaveFailure(err, 'The summary could not be saved. Try again, or copy it instead.'));
    return;
  }

  const content = meeting?.summary || '';
  if (!content.trim()) {
    showSummaryActionError({ message: 'The saved summary could not be read. Copy it instead.', details: '' });
    return;
  }

  try {
    const result = await window.electronAPI.saveTranscriptAs({
      suggestedName: `${meeting.title || 'Summary'} Summary`,
      content,
      title: 'Save Summary',
    });
    if (result && !result.canceled && result.filePath) {
      addLog(`Summary saved to ${result.filePath}`);
    }
  } catch (err) {
    console.error('Summary save failed:', err);
    showSummaryActionError(describeSaveFailure(err, 'The summary could not be saved. Try again, or copy it instead.'));
  }
}

function setupSummaryActions() {
  const generateSummaryBtn = document.getElementById('generate-summary-btn');
  if (generateSummaryBtn) {
    generateSummaryBtn.addEventListener('click', () => handleSummaryGenerationButtonClick(currentMeetingId, generateSummaryBtn));
  }

  const regenerateSummaryBtn = document.getElementById('regenerate-summary-btn');
  if (regenerateSummaryBtn) {
    regenerateSummaryBtn.addEventListener('click', () => handleSummaryGenerationButtonClick(currentMeetingId, regenerateSummaryBtn));
  }

  const copySummaryBtn = document.getElementById('copy-summary-btn');
  if (copySummaryBtn) {
    copySummaryBtn.addEventListener('click', copyMeetingSummary);
  }

  const saveSummaryBtn = document.getElementById('save-summary-btn');
  if (saveSummaryBtn) {
    saveSummaryBtn.addEventListener('click', saveMeetingSummaryToFile);
  }
}

function setupSummaryEvents() {
  if (window.electronAPI.onSummaryProgress) {
    registerCleanup(window.electronAPI.onSummaryProgress((progress) => {
      if (progress && progress.phase === 'error' && progress.errorCode) {
        // Keep it only for the attempt that is running, so a late event cannot
        // describe a later attempt or another recording.
        if (summaryGenerationMeetingId
          && (!progress.meetingId || meetingIdsEqual(progress.meetingId, summaryGenerationMeetingId))) {
          lastSummaryErrorEvent = {
            meetingId: progress.meetingId || null,
            errorCode: progress.errorCode,
            errorDetails: progress.errorDetails || null,
          };
        }
        return;
      }
      if (progress && progress.message) {
        addLog(progress.message);
      }
    }));
  }
}
