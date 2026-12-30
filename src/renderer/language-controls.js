// Shared native lists. Keep their options stable while a menu has keyboard focus.
function fillLanguageGroups(select, groups, value) {
  const key = JSON.stringify(groups);
  if (select.dataset.languageOptions === key) {
    select.value = value;
    return;
  }
  select.dataset.languageOptions = key;
  const children = [];
  for (const group of groups) {
    const parent = group.label ? document.createElement('optgroup') : null;
    if (parent) {
      parent.label = group.label;
      children.push(parent);
    }
    for (const entry of group.options) {
      const option = document.createElement('option');
      option.value = entry.value;
      option.textContent = entry.label;
      if (parent) parent.appendChild(option);
      else children.push(option);
    }
  }
  select.replaceChildren(...children);
  select.value = value;
}

function fillSummaryLanguages(select, settings, policy, recordingLanguage, value) {
  const { getTranscriptionLanguageLabel: label } = window.transcriptionEngineHelpers;
  const { SUMMARY_LANGUAGES } = window.summaryLanguageHelpers;
  const catalog = policy || {
    languages: SUMMARY_LANGUAGES,
    names: Object.fromEntries(SUMMARY_LANGUAGES.map(code => [code, label(code)])),
  };
  const groups = window.recordingLanguageHelpers.buildSummaryLanguageGroups(catalog, settings.recordingLanguages, recordingLanguage);
  fillLanguageGroups(select, groups, value || 'recording');
  if (!select.value) select.value = 'recording';
  if (!select.dataset.aliasSearch) {
    select.dataset.aliasSearch = 'true';
    let prefix = '';
    let lastKey = 0;
    select.addEventListener('keydown', event => {
      if (event.altKey || event.ctrlKey || event.metaKey || event.key.length !== 1) return;
      prefix = (event.timeStamp - lastKey < 1000 ? prefix : '') + event.key.toLowerCase();
      lastKey = event.timeStamp;
      if (prefix.length >= 2 && 'farsi'.startsWith(prefix) && select.querySelector('option[value="fa"]')) {
        event.preventDefault();
        if (select.value === 'fa') return;
        select.value = 'fa';
        select.dispatchEvent(new Event('change', { bubbles: true }));
      }
    });
  }
}

// ---- The language picked on Record ----

const RECORD_LANGUAGE_KEY = 'avanevis-record-language';

/**
 * What was picked on Record, for one recording: `{ language, isUsed, isPicked }`, or null. `isUsed` says that a start has
 * taken it. A start without a pick keeps the language it had (`isPicked: false`), because Settings can change the next
 * one meanwhile. It is kept over a reload of the window; the app starts without one.
 */
let recordLanguagePick = readRecordLanguagePick();

function readRecordLanguagePick() {
  try {
    const pick = JSON.parse(sessionStorage.getItem(RECORD_LANGUAGE_KEY));
    return typeof pick?.language === 'string' ? pick : null;
  } catch (_error) {
    return null;
  }
}

function setRecordLanguagePick(pick) {
  recordLanguagePick = pick;
  try {
    if (pick) sessionStorage.setItem(RECORD_LANGUAGE_KEY, JSON.stringify(pick));
    else sessionStorage.removeItem(RECORD_LANGUAGE_KEY);
  } catch (error) {
    console.warn('Could not keep the picked language for a reload:', error);
  }
}

/** What Record shows: the pick for the running or the next recording, else what recordings start with. */
function getRecordLanguage() {
  return recordLanguagePick?.language ?? transcriptionEnginePreferences.transcriptionLanguage;
}

/** The language of the running recording. A pick that no start has taken is for the next one. */
function getRunningRecordLanguage() {
  return recordLanguagePick?.isUsed ? recordLanguagePick.language : transcriptionEnginePreferences.transcriptionLanguage;
}

/** The pick that the next recording takes, or ''. */
function getNextRecordLanguage() {
  return recordLanguagePick && !recordLanguagePick.isUsed ? recordLanguagePick.language : '';
}

function showRecordLanguage() {
  syncTranscriptionLanguageControls();
  updateHomeAiAddonCTA(aiAddonStatusSnapshot);
}

function pickRecordLanguage(language) {
  setRecordLanguagePick({ language, isUsed: false, isPicked: true });
  showRecordLanguage();
}

function canChangeRunningLanguage() {
  return recordingState === 'recording' && activeRecordingSessionId != null;
}

let runningLanguageChanges = 0;

/** Another language for the recording that runs. It counts once main has it, and else the list goes back. */
async function changeRunningRecordLanguage(language) {
  const change = ++runningLanguageChanges;
  const sessionId = activeRecordingSessionId;
  const transcriptionSelection = snapshotTranscriptionSelection(language);
  let result;
  try {
    result = await window.electronAPI.setRecordingTranscriptionSelection({ sessionId, transcriptionSelection });
  } catch (error) {
    result = { success: false, message: error.message };
  }
  // After Stop the result of the recording says which language it has, and the list is for the next one.
  if (recordingState !== 'recording' || activeRecordingSessionId !== sessionId) return;
  if (result?.success) {
    activeRecordingTranscriptionSelection = result.transcriptionSelection;
    setRecordLanguagePick({ language, isUsed: true, isPicked: true });
  } else {
    addLog(`Could not change the language of the recording: ${result?.message || 'no answer'}`, 'warning');
  }
  // A newer change shows its own language when its answer comes.
  if (change !== runningLanguageChanges) return;
  showRecordLanguage();
  if (!result?.success) {
    showAppToast(`The language could not be changed. This recording is still in ${getTranscriptionLanguageLabel(getRecordLanguage())}.`, 'error');
  }
}

/** A new start choice counts at once, except for the recording that runs. */
function dropUnusedRecordLanguage() {
  if (recordLanguagePick && !recordLanguagePick.isUsed) setRecordLanguagePick(null);
}

/** Nothing was recorded, and nobody discarded it: the pick is still for the recording that comes next. */
function returnRecordLanguage() {
  if (recordLanguagePick?.isUsed) setRecordLanguagePick(recordLanguagePick.isPicked ? { ...recordLanguagePick, isUsed: false } : null);
}

/** The recording has its request or is gone. */
function endUsedRecordLanguage() {
  if (!recordLanguagePick?.isUsed) return;
  setRecordLanguagePick(null);
  showRecordLanguage();
}

onRecordingStateChange((state, previousState) => {
  if (state === 'starting') {
    setRecordLanguagePick({ language: getTranscriptionModel().language, isUsed: true, isPicked: Boolean(recordLanguagePick) });
  } else if (state === 'idle' && previousState !== 'initializing') {
    // After a reload the page is idle until main says whether a recording runs (ensureRecordingHydration).
    endUsedRecordLanguage();
  }
});

function saveRecordingLanguages(next) {
  saveLanguageChange(setChosenLanguages(getLanguagePreferences(), next, getLanguageContext()));
}

function syncLanguageSettings() {
  const settings = normalizeSettingsPreferences(loadSettings());
  // A card says more about a model that is good for one of your languages.
  if (typeof summaryLibrary === 'function' && summaryLibrary()) renderSummaryModelLibrary(summaryLibrary());
  const output = document.getElementById('settings-summary-language');
  if (output) fillSummaryLanguages(output, settings, null, null, settings.summaryLanguage);
  const summary = document.getElementById('settings-picked-languages');
  if (summary) {
    const { getTranscriptionLanguageLabel: label } = window.transcriptionEngineHelpers;
    summary.textContent = window.languageChoiceHelpers.getChosenLanguages(settings, getLanguageContext()).map(label).join(', ') || 'No languages picked.';
  }
}

function renderRecordingPicker(host, initial, onChange, wizard) {
  const { buildRecordingLanguageGroups } = window.recordingLanguageHelpers;
  const { getTranscriptionLanguageLabel: label } = window.transcriptionEngineHelpers;
  const { getLanguageSearchNames, sortLanguages } = window.languageModelHelpers;
  const selected = new Set(initial);
  const search = host.querySelector('input[type="search"]');
  const list = host.querySelector('.language-list');
  const clear = host.querySelector('.language-clear');
  const count = host.querySelector('.language-count');
  const chips = host.querySelector('.language-chips');
  const options = buildRecordingLanguageGroups(initial, getLanguageContext()).flatMap(group => group.options);
  const rows = options.map(({ value, label: name }) => {
    const row = document.createElement('label');
    const box = document.createElement('input');
    box.type = 'checkbox';
    box.value = value;
    box.checked = selected.has(value);
    box.addEventListener('change', () => {
      if (box.checked) selected.add(value);
      else selected.delete(value);
      refresh(true);
    });
    row.append(box, name);
    return row;
  });
  function refresh(changed) {
    const codes = sortLanguages([...selected]);
    count.textContent = !codes.length ? 'No languages picked yet.'
      : codes.length === 1 ? `1 language picked: ${label(codes[0])}` : `${codes.length} languages picked`;
    if (wizard) {
      // Without a pick Record keeps its language, which is not always Auto-detect when the set-up runs again.
      const change = setChosenLanguages(getLanguagePreferences(), codes, getLanguageContext());
      const start = change ? change.transcriptionLanguage : getTranscriptionModel(transcriptionEnginePreferences.transcriptionLanguage).language;
      host.querySelector('.language-start').textContent = codes.length ? `Record will start with ${label(start)}.` : '';
    }
    chips.replaceChildren(...codes.map(code => {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'btn btn-small btn-secondary';
      button.textContent = label(code) + ' ×';
      button.setAttribute('aria-label', 'Remove ' + label(code));
      button.onclick = () => {
        selected.delete(code);
        rows[options.findIndex(o => o.value === code)].firstChild.checked = false;
        refresh(true);
        search.focus();
      };
      return button;
    }));
    if (changed) onChange(codes);
  }
  function filter() {
    const query = search.value.trim().toLowerCase();
    const matches = rows.filter((_, i) => {
      const { value, label: name } = options[i];
      return [name, ...getLanguageSearchNames(value)].some(text => text.toLowerCase().includes(query));
    });
    clear.hidden = !search.value;
    list.replaceChildren(...matches);
    host.querySelector('.language-empty').textContent = matches.length ? '' : `No language matches “${search.value}”. Check the spelling or clear the search.`;
    list.hidden = !matches.length;
  }
  search.oninput = filter;
  clear.onclick = () => { search.value = ''; filter(); search.focus(); };
  search.value = '';
  filter();
  refresh(false);
}

function setupLanguageSettings() {
  const toggle = document.getElementById('settings-languages-toggle');
  const host = document.getElementById('settings-language-picker');
  if (!toggle || !host) return;
  const { PARAKEET_SUPPORTED_LANGUAGES, getTranscriptionLanguageLabel } = window.transcriptionEngineHelpers;
  const { sortLanguages } = window.languageModelHelpers;
  const names = sortLanguages(PARAKEET_SUPPORTED_LANGUAGES).map(getTranscriptionLanguageLabel);
  document.getElementById('parakeet-language-names').textContent = new Intl.ListFormat('en').format(names);
  syncLanguageSettings();
  const setOpen = open => {
    host.hidden = !open;
    document.getElementById('settings-languages-closed').hidden = open;
    toggle.setAttribute('aria-expanded', String(open));
    if (open) {
      renderRecordingPicker(host, window.languageChoiceHelpers.getChosenLanguages(loadSettings(), getLanguageContext()), saveRecordingLanguages, false);
      host.querySelector('input').focus();
    } else toggle.focus();
  };
  toggle.onclick = () => setOpen(true);
  document.getElementById('settings-languages-done').onclick = () => setOpen(false);
  host.addEventListener('keydown', event => {
    if (event.key === 'Escape') { event.stopPropagation(); setOpen(false); }
  });
  const summaryLanguage = document.getElementById('settings-summary-language');
  if (summaryLanguage) summaryLanguage.onchange = event => saveSettings({ summaryLanguage: event.target.value });
}

let setupLanguageDraft = null;

function beginSetupLanguages() {
  const host = document.getElementById('onboarding-language-picker');
  if (!host) return;
  const settings = normalizeSettingsPreferences(loadSettings());
  const draft = { codes: window.languageChoiceHelpers.getChosenLanguages(settings, getLanguageContext()), edited: false };
  setupLanguageDraft = draft;
  const draw = () => renderRecordingPicker(host, draft.codes, codes => {
    draft.codes = codes;
    draft.edited = true;
  }, true);
  draw();
  if (settings.recordingLanguages) return;
  window.electronAPI.getSystemInfo().catch(() => null).then(info => {
    if (draft !== setupLanguageDraft || draft.edited || !onboardingWizardOpen
      || onboardingWizardStepIndex !== 0 || host.querySelector('input').value || host.querySelector('.language-list').contains(document.activeElement)) return;
    const code = window.recordingLanguageHelpers.getComputerRecordingLanguage({
      systemLanguages: info?.systemLanguages, pageLocale: navigator.language,
    });
    if (!code) return;
    draft.codes = [code];
    onboardingWizardSteps[0].description = `Pick every language you expect to record. We started with ${getTranscriptionLanguageLabel(code)} from your computer.`;
    draw();
    renderOnboardingWizard();
  });
}

function renderSetupCoverage(ctx, parakeetView, qwenView) {
  const { recordingLanguages } = normalizeSettingsPreferences(loadSettings());
  const view = window.recordingLanguageHelpers.suggestTranscriptionEngine({ ...ctx, recordingLanguages });
  const description = document.getElementById('onboarding-wizard-step-desc');
  if (view.messages.length) description.textContent = view.messages.map(item => item.text).join(' ');
  else if (view.engines.every(item => item.availability.startsWith('not-'))) {
    description.textContent = 'Transcription can’t run on this device. You can still record audio and save it in Library.';
  }
  for (const item of view.engines) {
    const [id, engineView] = item.engine === 'parakeet' ? ['parakeet', parakeetView] : ['qwen', qwenView];
    const trigger = document.getElementById(`onboarding-${id}-trigger`);
    trigger.closest('.onboarding-engine-card').hidden = item.availability.startsWith('not-');
    trigger.querySelector('.language-coverage').textContent = item.message?.text || '';
    const state = window.onboardingWizardHelpers.buildOnboardingEngineBadge(engineView, {
      isRecommended: Boolean(item.message && item.coversAll && view.suggestedEngine === item.engine),
      needsBoth: view.messages.some(message => message.key === 'setUpBoth'),
    });
    trigger.querySelector('.language-recommendation').hidden = !state.showsRecommendationInCard;
    const badge = document.getElementById(`onboarding-${id}-badge`);
    badge.hidden = !state.text;
    badge.className = state.isPill ? 'onboarding-pill' : 'setting-badge';
    badge.classList.toggle('is-accent', state.tone === 'accent');
    setOnboardingBadge(badge, state.text, state.tone);
  }
}

function renderSetupModelChoice(s) {
  const select = document.getElementById('onboarding-summary-model-picker');
  if (!select) return;
  const output = document.getElementById('onboarding-summary-language');
  const settings = normalizeSettingsPreferences(loadSettings());
  const library = summaryLibrary();
  const suggestion = window.recordingLanguageHelpers.suggestSummaryModel(library, settings);
  const key = JSON.stringify(s.modelOptions);
  if (select.dataset.models !== key) {
    select.dataset.models = key;
    select.replaceChildren(...s.modelOptions.map(item => {
      const blocked = item.disabled && (item.memoryBlocked ? ' · Needs more memory' : ' · Not enough free disk space');
      const option = new Option(`${item.modelName}${blocked || ''}`, item.modelId);
      option.disabled = item.disabled;
      option.title = item.disabledReason;
      if (item.needsRepair) option.textContent += ' · Needs repair';
      return option;
    }));
  }
  // Without a choice only a ready model is named, and during a download only its model.
  const canChoose = s.showModelPicker && !s.isBusy;
  const ready = s.modelOptions.filter(option => option.ready);
  const shownId = s.isBusy ? s.downloadingModelId : canChoose ? s.selectedModelId
    : (ready.find(option => option.modelId === s.selectedModelId) || ready[0])?.modelId;
  select.value = shownId || '';
  select.disabled = !canChoose;
  select.parentElement.hidden = !s.modelOptions.length || (!canChoose && !shownId);
  select.onchange = () => {
    onboardingSelectedSummaryModelId = select.value;
    renderOnboardingWizard();
  };
  fillSummaryLanguages(output, settings, null, null, settings.summaryLanguage);
  output.onchange = () => {
    saveSettings({ summaryLanguage: output.value });
    onboardingSelectedSummaryModelId = '';
    syncLanguageSettings();
    renderOnboardingWizard();
  };
  const item = s.modelOptions.find(option => option.modelId === shownId);
  const model = library?.models?.find(entry => entry.modelId === shownId);
  const { describeSummaryModelLanguages, getWeakLanguageNote } = window.summaryLanguageHelpers;
  const language = output.value === 'recording' ? settings.recordingLanguages?.find(code => code !== 'en') : output.value;
  const note = !canChoose && !shownId ? null
    : suggestion.modelId === model?.modelId ? suggestion.note : getWeakLanguageNote({ model, language });
  const facts = [
    item?.tierLabel,
    describeSummaryModelLanguages(model)?.text,
    // Only a fit that needs attention is worth the space here.
    item && !item.ready && !['fits', 'likely_fits'].includes(item.fitStatus) && item.fitLabel,
    item?.ready ? 'Ready for Summaries & Chat' : s.showSetupButton && s.downloadNote,
  ].filter(Boolean).join(' · ');
  const isRecommended = suggestion.modelId ? suggestion.modelId === item?.modelId : item?.recommended;
  document.getElementById('onboarding-summary-recommended').hidden = !isRecommended;
  document.getElementById('onboarding-summary-model-facts').textContent = facts;
  // The same reason as on the card in Settings.
  const card = window.aiAddonUiHelpers.describeSummaryModelCard(model, settings.recordingLanguages);
  document.getElementById('onboarding-model-language-note').textContent = [card.reason, ...card.noteDetails, note?.text].filter(Boolean).join(' ');
  syncWizardDownloadFacts(document.getElementById('onboarding-summary-action-row'), 'onboarding-summary-setup-btn', {
    key: 'onboarding-summary', name: item?.modelName || 'Summaries & Chat', facts: s.downloadFacts, offered: Boolean(s.showSetupButton),
  });
}
