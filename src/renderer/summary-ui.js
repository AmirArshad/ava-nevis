// Summaries of the open recording: generation, progress, errors and the language confirmation.

let summaryGenerationCancelling = false;

function showSummaryMessage(message, isError = false) {
  updateSummaryTagMismatchBanner(null);
  const summaryEl = document.getElementById('meeting-summary');
  if (!summaryEl) {
    return;
  }

  summaryEl.classList.add('is-empty');
  delete summaryEl.dataset.markdown;
  setPlaceholder(summaryEl, message, isError ? 'placeholder error' : 'placeholder');
  updateSummaryActionState();
}

async function restoreCurrentHistorySummary(meetingId, message, { isError = false, showTab = true } = {}) {
  if (!meetingId || !meetingIdsEqual(currentMeetingId, meetingId)) {
    return;
  }

  let fullMeeting;
  try {
    fullMeeting = await window.electronAPI.getMeeting(meetingId);
  } catch (error) {
    console.warn(`Could not restore saved summary: ${error.message}`);
  }

  if (!meetingIdsEqual(currentMeetingId, meetingId)) return;
  if (fullMeeting?.summary) {
    renderSummaryMarkdown(fullMeeting.summary, { stale: fullMeeting.summaryStale });
    // The saved summary stays on screen, so say why a new one was not made.
    if (isError) showAppToast(message, 'error', 8000);
  } else {
    showSummaryMessage(message, isError);
  }
  updateSummaryTagMismatchBanner(fullMeeting);
  if (showTab) activateHistoryDetailTab('summary');
}

// Generate summary never opens Settings by itself. When no model is ready it
// leaves the user on the recording with a button that does.
function offerSummarySetupInSettings(meetingId, message, { showButton = true, buttonLabel = 'Open AI Add-ons in Settings', detailsLine = '' } = {}) {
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
  if (detailsLine) {
    const details = document.createElement('p');
    details.className = 'summary-failure-details';
    details.textContent = `Details: ${detailsLine}`;
    notice.appendChild(details);
  }
  if (showButton) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'btn btn-small btn-secondary';
    button.textContent = buttonLabel;
    button.addEventListener('click', openSettingsAtAiAddons);
    notice.appendChild(button);
  }
  if (hasSavedSummary) summaryEl.prepend(notice);
  else summaryEl.appendChild(notice);
}

function renderSummaryMarkdown(markdown, options = {}) {
  const summaryEl = document.getElementById('meeting-summary');
  if (!summaryEl) {
    return;
  }

  summaryEl.classList.remove('is-empty');
  if (markdown && markdown.trim()) {
    summaryEl.dataset.markdown = markdown;
    renderMarkdownInto(summaryEl, markdown, { aiLinkPolicy: true });
    if (options.stale) {
      const warning = document.createElement('p');
      warning.className = 'summary-stale-warning';
      warning.textContent = 'This summary may be stale because the transcript changed after it was generated. Regenerate it for the latest transcript.';
      summaryEl.prepend(warning);
    }
    updateSummaryActionState();
    return;
  }

  delete summaryEl.dataset.markdown;
  showSummaryMessage('No summary generated yet');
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
}

function getSummaryButtonMeetingId(button) {
  if (!button) {
    return null;
  }
  if (button.id === 'generate-current-summary-btn') {
    return currentRecordingMeeting && currentRecordingMeeting.id ? String(currentRecordingMeeting.id) : null;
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
  delete button.dataset.hoverLabel;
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
  const transcriptGate = typeof currentMeetingTranscriptGate !== 'undefined' ? currentMeetingTranscriptGate : { available: true };
  if (control.enabled && !transcriptGate.available) { control.enabled = false; control.title = transcriptGate.reason; }
  const mismatchButton = document.getElementById('summary-tag-mismatch-regenerate');
  if (mismatchButton) mismatchButton.disabled = !control.enabled || Boolean(summaryGenerationMeetingId);
  for (const button of getSummaryGenerationButtons()) {
    button.disabled = !control.enabled;
    button.classList?.toggle('btn-primary', transcriptGate.available);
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
    return;
  }

  for (const button of getSummaryGenerationButtons()) {
    if (!button.dataset.originalLabel) {
      button.dataset.originalLabel = button.textContent;
    }
    button.textContent = view.label;
    button.dataset.hoverLabel = view.hoverLabel || view.label;
    button.title = view.title || '';
    button.disabled = getSummaryButtonMeetingId(button) !== summaryGenerationMeetingId || summaryGenerationCancelling;
    button.setAttribute('aria-busy', view.ariaBusy ? 'true' : 'false');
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
  addLog('Cancelling summary generation…');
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

function updateSummaryLanguageCaptions(meeting) {
  // A summary fetch can resolve after another meeting is selected. Reject that
  // result before it rewrites the visible captions or the refresh cache.
  if (currentMeetingId != null && currentMeetingId !== ''
      && !meetingIdsEqual(meeting && meeting.id, currentMeetingId)) {
    return;
  }
  historyLanguageCaptionMeeting = meeting || null;
  const helpers = window.summaryLanguageHelpers;
  if (!helpers) return;
  const captions = [
    ['transcript-summary-language-caption', helpers.formatTranscriptLanguageCaption(meeting && meeting.language)],
    ['summary-language-caption', (() => {
      const caption = helpers.formatSummaryLanguageCaption(meeting);
      const { modelId, template } = meeting?.ai?.summary || {};
      if (caption.visible && modelId && typeof summaryModelName === 'function') caption.value += ` · ${summaryModelName(modelId)}`;
      const format = getTagMeta(template);
      if (caption.visible && format) caption.value += ` · ${format.slug === 'other' ? 'General (Other)' : format.label} format`;
      return caption;
    })()],
  ];
  for (const [id, caption] of captions) {
    const element = document.getElementById(id);
    if (!element) continue;
    const label = element.querySelector('.history-language-label');
    const value = element.querySelector('.history-language-value');
    if (!caption || !caption.visible) {
      element.hidden = true;
      if (label) label.textContent = '';
      if (value) value.textContent = '';
      continue;
    }
    element.hidden = false;
    if (label) label.textContent = `${caption.label}:`;
    if (value) value.textContent = caption.value;
  }
}

function confirmSummaryTranscriptLanguage(meeting, policy, preferredLanguage, sourceTranscriptHash, library = null) {
  const modelSelect = document.getElementById('summary-model-select');
  const modelField = document.getElementById('summary-model-field');
  const manageModels = document.getElementById('summary-manage-models');
  const staticModelLabel = document.getElementById('summary-model-static-label');
  const usableModels = library ? usableSummaryModels(library) : [];
  const defaultLanguage = preferredLanguage || meeting.language;
  const modelLanguages = (item) => item?.qualifiedLanguages || item?.languagePolicy?.languages || [];
  let chatOnlyDefaultName = null;
  let autoSelectedModelId = null;
  if (modelField) modelField.hidden = !library;
  if (!library && staticModelLabel) staticModelLabel.hidden = true;
  if (library && modelSelect) {
    modelSelect.replaceChildren();
    const defaultUsable = usableModels.some((model) => model.modelId === library.defaultModelId);
    if (!defaultUsable && usableModels.length !== 1) modelSelect.add(new Option('Choose an available model', ''));
    for (const model of usableModels) modelSelect.add(new Option(`${model.modelName}${model.modelId === library.defaultModelId ? ' · Default' : ''}`, model.modelId));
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
        staticModelLabel.textContent = `${usableModels[0].modelName}${usableModels[0].modelId === library.defaultModelId ? ' · Default' : ''}`;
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
  select.replaceChildren();
  const placeholder = document.createElement('option');
  placeholder.value = '';
  placeholder.textContent = 'Choose transcript language…';
  select.appendChild(placeholder);
  for (const [id, name] of Object.entries(policy.names || {})) {
    const option = document.createElement('option');
    option.value = id;
    option.textContent = `${name}${policy.languages.includes(id) ? '' : ' — summaries unavailable'}`;
    select.appendChild(option);
  }
  select.value = Object.hasOwn(policy.names || {}, defaultLanguage) ? defaultLanguage : '';
  let saving = false;
  const selectedModel = () => usableModels.find((item) => item.modelId === modelSelect?.value);
  const selectedLanguages = (model) => model?.qualifiedLanguages || model?.languagePolicy?.languages || (model && model.modelId !== library?.defaultModelId ? [] : policy.languages);
  const update = () => {
    const model = selectedModel();
    const languages = selectedLanguages(model);
    for (const option of (select.options || [])) {
      if (option.value && policy.names?.[option.value]) option.textContent = `${policy.names[option.value]}${languages.includes(option.value) ? '' : ' — summaries unavailable'}`;
    }
    const name = policy.names?.[select.value];
    const available = languages.includes(select.value) && (!library || Boolean(model));
    submit.disabled = saving || !available;
    const summaryHelpers = typeof window !== 'undefined' ? window.summaryLanguageHelpers : null;
    const handoff = !name
      ? summaryHelpers?.resolveSummaryLanguageHandoff?.(meeting?.detectedLanguage || meeting?.language, { ...policy, languages })
      : null;
    message.textContent = library && !model ? 'The default model is unavailable. Choose an installed model.'
      : !languages.length ? 'This model is Chat-only on this device. Choose another model for summaries.'
      : !name ? (handoff?.message || 'Choose the main language spoken in this recording.')
      : available
        ? (chatOnlyDefaultName && model?.modelId === autoSelectedModelId
          ? `Summary will use ${name}. (${chatOnlyDefaultName} is Chat-only on this device.)`
          : `Summary will use ${name}.`)
        : `Summaries are not available for ${name} with this model.`;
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
      controller.abort();
      if (dedicatedPlayer) {
        dedicatedPlayer.removeAttribute('src');
        dedicatedPlayer.load();
      }
      modal.classList.add('hidden');
      form.removeEventListener('submit', onSubmit);
      select.removeEventListener('change', update);
      cancel.removeEventListener('click', onCancel);
      modal.removeEventListener('keydown', onKey);
      closeSummaryLanguageConfirmation = null;
      if (previousFocus?.isConnected) previousFocus.focus();
      resolve(language);
    };
    const onSubmit = async (event) => {
      event.preventDefault();
      if (saving || submit.disabled) return;
      const transcriptLanguage = select.value;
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
        message.textContent = 'Saving recording details…';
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
              field.value = historySpeakers.names[speaker] || '';
              historySpeakers.requestedNames.set(speaker, field.value);
            }
            updateHistorySpeakerLabels(historySpeakers, updated);
            if (!hasUnnamedSpeakers(updated, historySpeakers.samples)) setHistorySpeakersExpanded(false);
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
          message.textContent = 'Could not save recording details. Try again, or reopen Prepare summary if the transcript changed.';
          console.warn('Summary preparation update failed:', error.message);
          return;
        }
      }
      close({ transcriptLanguage, modelId: selectedModelId, template });
    };
    const onCancel = () => close(null);
    const onKey = (event) => {
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close(null); }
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
      if (!selectedLanguages(selectedModel()).includes(select.value)) select.value = '';
      update();
    }, { signal: controller.signal });
    manageModels?.addEventListener('click', () => {
      close(null);
      openSettingsAtAiAddons();
    }, { signal: controller.signal });
    cancel.addEventListener('click', onCancel);
    modal.addEventListener('keydown', onKey);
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
  lastSummaryErrorEvent = null;
  updateSummaryGenerationButtons();

  addLog('Checking summary availability…');
  let aiStatus;
  try {
    await historySpeakers?.flushPendingSaves();
    aiStatus = await window.electronAPI.getAiAddonStatus();
  } catch (error) {
    addLog(`Summaries & Chat setup status unavailable: ${error.message}`, 'error');
    summaryGenerationMeetingId = null;
    summaryGenerationCancelling = false;
    updateSummaryGenerationButtons();
    return;
  }

  if (shouldAbortSummaryGenerationAfterPreflight({
    requestedMeetingId: normalizedMeetingId,
    activeMeetingId: summaryGenerationMeetingId,
    cancelling: summaryGenerationCancelling,
  })) {
    addLog('Summary generation cancelled. Transcript is unchanged.', 'warning');
    await restoreCurrentHistorySummary(normalizedMeetingId, 'Summary generation cancelled. Transcript is unchanged.');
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
      ? 'This model needs Repair before it can run.'
      : getSummarySetupMessage(summaryStatus);
    addLog(message, summaryStatus && summaryStatus.status === 'unsupported' ? 'error' : 'warning');
    await restoreCurrentHistorySummary(normalizedMeetingId, message, { isError: hasOutdatedRuntime || summaryStatus?.status === 'error' });
    offerSummarySetupInSettings(normalizedMeetingId, message, {
      buttonLabel: hasOutdatedRuntime ? 'Open Repair in Settings' : 'Open AI Add-ons in Settings',
    });
    summaryGenerationMeetingId = null;
    summaryGenerationCancelling = false;
    updateSummaryGenerationButtons();
    return;
  }

  try {
    const policy = summaryStatus?.languagePolicy || usableSummaryModels(library)[0]?.languagePolicy;
    if (!policy || (!library && !policy.languages?.length)) throw new Error('No transcript languages have been checked for the installed model.');
    await historySpeakers?.flushPendingSaves();
    const meeting = await window.electronAPI.getMeeting(normalizedMeetingId);
    const sourceTranscriptHash = await hashSummaryTranscript(meeting?.transcript);
    if (summaryGenerationCancelling || summaryGenerationMeetingId !== normalizedMeetingId || rendererQuitCommitted) throw new Error('Summary generation cancelled.');
    const preferredLanguage = window.summaryLanguageHelpers.reusableSummaryLanguage(meeting, sourceTranscriptHash, policy);
    const selection = await confirmSummaryTranscriptLanguage(meeting, policy, preferredLanguage, sourceTranscriptHash, library);
    const transcriptLanguage = selection?.transcriptLanguage;
    if (!transcriptLanguage || summaryGenerationCancelling || summaryGenerationMeetingId !== normalizedMeetingId || rendererQuitCommitted) {
      await restoreCurrentHistorySummary(normalizedMeetingId, 'Summary generation cancelled. Transcript is unchanged.', { showTab: false });
      return;
    }
    if (meetingIdsEqual(currentMeetingId, normalizedMeetingId)) showSummaryMessage(`Generating local summary in ${policy.names[transcriptLanguage]}…`);
    addLog(`Generating local summary in ${policy.names[transcriptLanguage]}...`);
    lastSummaryErrorEvent = null;
    const summaryProfileSelect = document.getElementById('summary-profile-select');
    const result = await window.electronAPI.generateSummary({
      meetingId: normalizedMeetingId,
      transcriptLanguage,
      sourceTranscriptHash,
      modelId: selection.modelId || undefined,
      template: selection.template,
      profile: (summaryProfileSelect && summaryProfileSelect.value) || summaryStatus.profile || DEFAULT_SUMMARY_PROFILE,
    });

    if (meetingIdsEqual(currentMeetingId, normalizedMeetingId)) {
      const fullMeeting = await window.electronAPI.getMeeting(normalizedMeetingId);
      syncMeetingInList((result && result.meeting) || fullMeeting);
      if (meetingIdsEqual(currentMeetingId, normalizedMeetingId)) {
        updateSummaryLanguageCaptions(fullMeeting);
        renderSummaryMarkdown((fullMeeting && fullMeeting.summary) || '', { stale: fullMeeting && fullMeeting.summaryStale });
        updateSummaryTagMismatchBanner(fullMeeting);
        activateHistoryDetailTab('summary');
      }
    } else if (currentRecordingMeeting && meetingIdsEqual(currentRecordingMeeting.id, normalizedMeetingId)) {
      syncMeetingInList(result && result.meeting);
      activateTab('history');
      await selectMeeting(normalizedMeetingId);
      if (meetingIdsEqual(currentMeetingId, normalizedMeetingId)) activateHistoryDetailTab('summary');
    } else {
      syncMeetingInList(result && result.meeting);
    }

    addLog('Summary generated!');
  } catch (error) {
    console.error('Failed to generate summary:', error);
    const wasCancelled = error && (error.code === 'AI_ADDON_SETUP_CANCELLED' || error.name === 'AbortError' || /cancell?ed/i.test(error.message || ''));
    if (wasCancelled) {
      addLog('Summary generation cancelled. Transcript is unchanged.', 'warning');
      await restoreCurrentHistorySummary(normalizedMeetingId, 'Summary generation cancelled. Transcript is unchanged.');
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
      await restoreCurrentHistorySummary(normalizedMeetingId, failureView.message, { isError: true });
      offerSummarySetupInSettings(normalizedMeetingId, failureView.message, {
        showButton: failureView.showRepairButton,
        buttonLabel: 'Open Repair in Settings',
        detailsLine: failureView.detailsLine,
      });
      return;
    }

    const message = `Summary generation failed. Transcript is unchanged. ${stripIpcErrorPrefix(error.message)}`;
    addLog(message, 'error');
    await restoreCurrentHistorySummary(normalizedMeetingId, message, { isError: true });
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

function copyMeetingSummary() {
  const text = getCurrentSummaryMarkdown();
  if (!text.trim()) {
    addLog('No summary available to copy.', 'warning');
    return;
  }

  navigator.clipboard.writeText(text).then(() => {
    const btn = document.getElementById('copy-summary-btn');
    setCopyButtonState(btn, 'Copied!', true);

    setTimeout(() => {
      setCopyButtonState(btn, 'Copy', false);
      updateSummaryActionState();
    }, COPY_SUCCESS_TIMEOUT_MS);
  }).catch(err => {
    console.error('Failed to copy summary:', err);
    addLog(`Failed to copy summary: ${err.message}`, 'error');
    alert('Failed to copy summary to clipboard');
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
    addLog(`Failed to load summary: ${err.message}`, 'error');
    return;
  }

  const content = meeting?.summary || '';
  if (!content.trim()) {
    addLog('No summary available to save.', 'warning');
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
    addLog(`Failed to save summary: ${err.message}`, 'error');
    alert(`Failed to save summary: ${err.message}`);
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
