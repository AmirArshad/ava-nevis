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

/** Shows the language that main has for the running recording: an answer can be lost to a reload or a stop that failed. */
function takeRunningRecordLanguage(selection) {
  if (!selection?.language || selection.language === getRunningRecordLanguage()) return;
  activeRecordingTranscriptionSelection = selection;
  setRecordLanguagePick({ language: selection.language, isUsed: true, isPicked: true });
  showRecordLanguage();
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

function syncLanguageSettings() {
  const settings = normalizeSettingsPreferences(loadSettings());
  // A card says more about a model that is good for one of your languages.
  if (typeof summaryLibrary === 'function' && summaryLibrary()) renderSummaryModelLibrary(summaryLibrary());
  const output = document.getElementById('settings-summary-language');
  if (output) fillSummaryLanguages(output, settings, null, null, settings.summaryLanguage);
}

function setupLanguageSettings() {
  syncLanguageSettings();
  const summaryLanguage = document.getElementById('settings-summary-language');
  if (summaryLanguage) summaryLanguage.onchange = event => saveSettings({ summaryLanguage: event.target.value });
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
