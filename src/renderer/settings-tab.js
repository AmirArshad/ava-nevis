// The Settings tab: saving and loading settings, and the platform and distribution checks.

// Settings persistence
const SETTINGS_KEY = 'avanevis-settings';

// Load settings from localStorage
function loadSettings() {
  try {
    const saved = localStorage.getItem(SETTINGS_KEY);
    return saved ? JSON.parse(saved) : {};
  } catch (error) {
    console.error('Failed to load settings:', error);
    return {};
  }
}

// Save settings to localStorage
function saveSettings(settings) {
  try {
    const current = loadSettings();
    const updated = { ...current, ...settings };
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(updated));
  } catch (error) {
    console.error('Failed to save settings:', error);
  }
}

function saveTranscriptionEnginePreferences(preferences) {
  // Remove the retired flat fields as part of the one-time settings migration.
  saveSettings({ ...preferences, language: undefined, modelSize: undefined });
}

/** The settings that languageChoiceHelpers reads. What a recording starts with is in transcriptionEnginePreferences. */
function getLanguagePreferences() {
  return { ...loadSettings(), ...transcriptionEnginePreferences };
}

function getLanguageContext() {
  return getChoiceContext({ isStoreBuild: Boolean(cachedDistributionMode?.isStoreBuild), qwenStatus: qwenEngineStatus });
}

/** What transcribes a language, or without one the choice on Record: `{ language, engine, modelId }`. */
function getTranscriptionModel(language = getRecordLanguage()) {
  return resolveTranscriptionModel(getLanguagePreferences(), language, getLanguageContext());
}

function snapshotTranscriptionSelection(language = undefined) {
  return snapshotEngineSelection(transcriptionEnginePreferences, getTranscriptionModel(language));
}

/** Stores a change that languageChoiceHelpers returned, in one step, and shows it. Null is no change. */
function saveLanguageChange(change, { isByPerson = true } = {}) {
  if (change) {
    if (isByPerson) dropUnusedRecordLanguage();
    saveSettings(change);
    if (change.transcriptionLanguage) {
      persistTranscriptionEnginePreferences({ transcriptionLanguage: change.transcriptionLanguage });
    }
  }
  syncTranscriptionLanguageControls();
  syncLanguageSettings();
  updateHomeAiAddonCTA(aiAddonStatusSnapshot);
}

/** "Use" on an engine card: this engine for every chosen language that it knows. */
function useTranscriptionEngine(engine, modelId = '') {
  const settings = getLanguagePreferences();
  const updates = { activeEngine: engine, ...(modelId ? { qwen3Asr: { ...settings.qwen3Asr, modelId } } : {}) };
  const change = setEngineForLanguages({ ...settings, ...updates, activeEngine: settings.activeEngine }, engine, {
    ...getLanguageContext(), recordLanguage: getNextRecordLanguage(),
  });
  // One write, so that an app that stops here has either all of the choice or none of it.
  if (change) saveSettings({ ...change, ...updates });
  persistTranscriptionEnginePreferences({ ...updates, ...(change ? { transcriptionLanguage: change.transcriptionLanguage } : {}) });
  updateHomeAiAddonCTA(aiAddonStatusSnapshot);
}

function getLanguageSelectionHint(engine) {
  return `Choose Auto-detect or a language ${engine === 'qwen3-asr' ? 'Qwen3-ASR' : 'Parakeet v3'} can transcribe.`;
}

function reportUnsupportedTranscriptionSelection(validation) {
  const message = (validation && validation.message)
    || getLanguageSelectionHint(transcriptionEnginePreferences?.activeEngine);
  addLog(`Error: ${message}`, 'error');
  setTranscriptMessage(message, true);
}

function persistTranscriptionEnginePreferences(updates = {}) {
  transcriptionEnginePreferences = updateTranscriptionEnginePreferences(
    transcriptionEnginePreferences,
    updates,
  );
  saveTranscriptionEnginePreferences(transcriptionEnginePreferences);
  syncTranscriptionLanguageControls();
  renderTranscriptionEngineSettings();
  return transcriptionEnginePreferences;
}

// Fill a <select> with every language of this build (one list for Record, import and Settings), and Auto-detect
// where it is allowed. A value that cannot be used becomes the start choice.
function populateTranscriptionLanguageSelect(select, value) {
  if (!select) return;
  const settings = getLanguagePreferences();
  const context = getLanguageContext();
  const groups = window.recordingLanguageHelpers.buildTranscriptionLanguageGroups(settings, context);
  fillLanguageGroups(select, groups, window.languageChoiceHelpers.resolveLanguageChoice(settings, value, context));
}

/** What Record and Settings say about the model of the shown language. */
function describeLanguageModel({ language, engine, modelId }) {
  const name = window.languageModelHelpers.getModelName(modelId);
  if (engine === ENGINE_PARAKEET) {
    const title = 'Parakeet v3 detects the language automatically.';
    return { title, hint: `New recordings start with this choice. ${title}` };
  }
  if (language === 'auto') {
    return {
      title: 'Choose the spoken language, or use Auto-detect.',
      hint: 'Qwen3-ASR transcribes in the language you pick here, or uses Auto-detect. New recordings start with it.',
    };
  }
  const family = engine === ENGINE_TINYASR ? 'TinyASR' : 'Qwen3-ASR';
  return {
    title: `Transcribed with ${name}.`,
    hint: `${family} transcribes in the language you pick here. New recordings start with it.`,
  };
}

function syncTranscriptionLanguageControls() {
  const language = transcriptionEnginePreferences.transcriptionLanguage || 'auto';
  const model = getTranscriptionModel();
  const texts = describeLanguageModel(getTranscriptionModel(language));
  populateTranscriptionLanguageSelect(languageSelect, getRecordLanguage());
  if (languageSelect) languageSelect.title = describeLanguageModel(model).title;
  const hasDoc = typeof document !== 'undefined' && typeof document.getElementById === 'function';
  const settingsLangSelect = hasDoc ? document.getElementById('settings-default-language') : null;
  populateTranscriptionLanguageSelect(settingsLangSelect, language);
  const settingsLangHint = hasDoc ? document.getElementById('settings-default-language-hint') : null;
  if (settingsLangHint) {
    settingsLangHint.textContent = texts.hint;
  }
  const importLangSelect = hasDoc ? document.getElementById('import-audio-language') : null;
  if (importLangSelect) {
    populateTranscriptionLanguageSelect(importLangSelect, importLangSelect.value || language);
  }
  const vocabField = hasDoc ? document.getElementById('qwen-vocabulary-field') : null;
  if (vocabField) {
    vocabField.hidden = model.engine !== ENGINE_QWEN3_ASR
      && !window.languageChoiceHelpers.listUsedModels(getLanguagePreferences(), getLanguageContext()).some(({ engine }) => engine === ENGINE_QWEN3_ASR);
  }
  const vocabInput = hasDoc ? document.getElementById('qwen-custom-vocabulary') : null;
  const vocabCount = hasDoc ? document.getElementById('qwen-vocabulary-count') : null;
  const vocabValue = typeof transcriptionEnginePreferences?.qwen3Asr?.contextTerms === 'string'
    ? transcriptionEnginePreferences.qwen3Asr.contextTerms
    : '';
  const maxChars = typeof QWEN3_ASR_MAX_CONTEXT_CHARS === 'number' ? QWEN3_ASR_MAX_CONTEXT_CHARS : 1000;
  if (vocabInput && document.activeElement !== vocabInput) {
    vocabInput.value = vocabValue;
  }
  if (vocabCount) {
    vocabCount.textContent = `${Array.from(vocabInput ? vocabInput.value : vocabValue).length} / ${maxChars}`;
  }
}

// Load the saved transcription preferences once at startup, migrating them
// when needed, and show them in the Record and Settings language pickers.
function loadTranscriptionPreferences() {
  // A first start: no earlier version chose an engine, so the languages decide from the beginning.
  if (Object.keys(loadSettings()).length === 0) saveSettings({ languageModels: {} });
  const enginePreferences = normalizeTranscriptionEnginePreferences(loadSettings());
  transcriptionEnginePreferences = enginePreferences.preferences;
  if (enginePreferences.shouldPersist) {
    saveTranscriptionEnginePreferences(transcriptionEnginePreferences);
  }
  if (enginePreferences.languageMigrated) {
    // Decision T2: a saved language that no engine has becomes Auto-detect once;
    // the legacy Whisper fields are left as they are.
    addLog(
      `AvaNevis can’t transcribe ${getTranscriptionLanguageLabel(enginePreferences.previousLanguage)}. Recording language was set to Auto-detect.`,
      'warning',
    );
  }
  syncTranscriptionLanguageControls();
  renderTranscriptionEngineSettings();
  return transcriptionEnginePreferences;
}

function syncDeviceSelectTitle(selectEl) {
  if (!selectEl || !selectEl.options) {
    return;
  }
  const selected = selectEl.selectedIndex >= 0 ? selectEl.options[selectEl.selectedIndex] : null;
  selectEl.title = selected ? String(selected.textContent || '').trim() : '';
}

// Apply saved settings to UI controls, after the device lists were filled
function applySavedSettings() {
  const settings = loadSettings();

  if (typeof refreshTimeLeftForChoice === 'function') refreshTimeLeftForChoice();

  syncTranscriptionLanguageControls();
  renderTranscriptionEngineSettings();

  const summaryProfileSelect = document.getElementById('summary-profile-select');
  if (summaryProfileSelect && settings.summaryProfile) {
    summaryProfileSelect.value = settings.summaryProfile;
  }
}

// ============================================================================
// Settings Tab - GPU Acceleration
// ============================================================================

async function initSettingsTab() {
  if (initSettingsTab.promise) {
    return initSettingsTab.promise;
  }

  initSettingsTab.promise = initSettingsTabOnce().catch((error) => {
    initSettingsTab.promise = null;
    throw error;
  });

  return initSettingsTab.promise;
}

async function initSettingsTabOnce() {
  // Get system info
  try {
    const systemInfo = await window.electronAPI.getSystemInfo();
    document.getElementById('app-version').textContent = systemInfo.app;
    document.getElementById('electron-version').textContent = systemInfo.electron;
    document.getElementById('python-version').textContent = systemInfo.python;
  } catch (error) {
    console.error('Failed to get system info:', error);
  }

  // Check GPU status
  await checkGPUStatus();

  // Set up event listeners
  document.getElementById('uninstall-gpu-btn').addEventListener('click', uninstallGPUAcceleration);
  const recheckSystemCudaBtn = document.getElementById('recheck-system-cuda-btn');
  if (recheckSystemCudaBtn) {
    recheckSystemCudaBtn.addEventListener('click', recheckStoreSystemCuda);
  }
  document.getElementById('direct-gpu-recheck-btn')?.addEventListener('click', () => {
    void recheckDirectGpu();
  });

  setupTranscriptionEngineSettings();
  await Promise.all([
    refreshTranscriptionEngineStatus(),
    refreshQwen3AsrEngineStatus(),
  ]);

  setupAiAddonSettingsListeners();
  await refreshAiAddonSettings();

  setupCudaMigrationListeners();
  await refreshParakeetCudaMigrationStatus();
  renderCudaMigrationCard();

  if (typeof syncRecordingAndExportSettingsControls === 'function') {
    syncRecordingAndExportSettingsControls();
  }

  if (typeof renderUpdateUi === 'function') {
    renderUpdateUi();
  }

  const openLegalNoticesBtn = document.getElementById('open-legal-notices-btn');
  if (openLegalNoticesBtn) {
    openLegalNoticesBtn.addEventListener('click', async () => {
      try {
        const result = await window.electronAPI.openLegalNotices();
        if (!result || !result.success) {
          addLog(`Could not open third-party notices: ${result?.error || 'unknown error'}`);
        }
      } catch (error) {
        addLog(`Could not open third-party notices: ${error.message}`);
      }
    });
  }
  bindAboutSupportEmailCopy();
}

function bindAboutSupportEmailCopy() {
  const copySupportEmailBtn = document.getElementById('copy-support-email-btn');
  if (!copySupportEmailBtn || copySupportEmailBtn.dataset.bound === 'true') {
    return;
  }
  copySupportEmailBtn.dataset.bound = 'true';
  let supportEmailCopyTimer = null;
  const setTransientLabel = (label) => {
    copySupportEmailBtn.textContent = label;
    if (supportEmailCopyTimer) {
      clearTimeout(supportEmailCopyTimer);
    }
    supportEmailCopyTimer = setTimeout(() => {
      copySupportEmailBtn.textContent = 'Copy';
      supportEmailCopyTimer = null;
    }, 1600);
  };
  copySupportEmailBtn.addEventListener('click', async () => {
    try {
      if (!navigator.clipboard || typeof navigator.clipboard.writeText !== 'function') {
        addLog('Could not copy support email: clipboard API unavailable');
        setTransientLabel('Copy failed');
        return;
      }
      await navigator.clipboard.writeText('support@avanevis.com');
      setTransientLabel('Copied');
    } catch (error) {
      addLog(`Could not copy support email: ${error.message}`);
      setTransientLabel('Copy failed');
    }
  });
}

let cachedDistributionMode = null;
let distributionModePromise = null;
let lastStoreSystemCudaStatus = null;
let lastGpuCheckInfo = null;
let lastCudaCheckInfo = null;
let isRecheckingSystemCuda = false;

function applySponsorsLinkVisibility(distributionMode) {
  const container = document.getElementById('app-footer-sponsors');
  if (!container) {
    return;
  }
  const helper = typeof sponsorsLinkHelpers !== 'undefined' && sponsorsLinkHelpers
    ? sponsorsLinkHelpers
    : (typeof window !== 'undefined' ? window.sponsorsLinkHelpers : null);
  const visible = Boolean(
    helper
    && typeof helper.shouldShowSponsorsLink === 'function'
    && helper.shouldShowSponsorsLink(distributionMode),
  );
  container.hidden = !visible;
}

async function getCachedDistributionMode() {
  if (cachedDistributionMode) {
    return cachedDistributionMode;
  }
  if (!window.electronAPI || typeof window.electronAPI.getDistributionMode !== 'function') {
    return { distributionMode: 'direct', isStoreBuild: false, allowsRuntimeCodeDownload: true, allowsSelfUpdate: true };
  }
  if (!distributionModePromise) {
    distributionModePromise = Promise.resolve(window.electronAPI.getDistributionMode())
      .then((mode) => {
        if (mode && typeof mode === 'object') {
          cachedDistributionMode = mode;
          window.appRepairHelpers.setAppRepairMode(mode);
          return mode;
        }
        return { distributionMode: 'unknown', isStoreBuild: false, allowsRuntimeCodeDownload: false, allowsSelfUpdate: false };
      })
      .catch(() => ({ distributionMode: 'unknown', isStoreBuild: false, allowsRuntimeCodeDownload: false, allowsSelfUpdate: false }))
      .finally(() => {
        distributionModePromise = null;
      });
  }
  return distributionModePromise;
}

// ---- Settings: Recording, Transcription, and Export Preferences Sync ----

function syncRecordingAndExportSettingsControls() {
  const prefs = typeof normalizeSettingsPreferences === 'function'
    ? normalizeSettingsPreferences(loadSettings())
    : {
      defaultCaptureMode: 'mic-and-desktop',
      language: 'en',
      model: 'small',
      defaultExportFormat: 'md',
      exportIncludeTimestamps: true,
      exportIncludeSpeakers: true,
    };

  const captureModeSelect = document.getElementById('settings-default-capture-mode');
  if (captureModeSelect) captureModeSelect.value = prefs.defaultCaptureMode;

  const exportFormatSelect = document.getElementById('settings-default-export-format');
  if (exportFormatSelect) exportFormatSelect.value = prefs.defaultExportFormat;

  const timestampsCheckbox = document.getElementById('settings-export-include-timestamps');
  if (timestampsCheckbox) timestampsCheckbox.checked = prefs.exportIncludeTimestamps !== false;

  const speakersCheckbox = document.getElementById('settings-export-include-speakers');
  if (speakersCheckbox) speakersCheckbox.checked = prefs.exportIncludeSpeakers !== false;

  syncTranscriptionLanguageControls();
  updateMicPreflightControlsVisibility();
}

function setupRecordingAndExportSettings() {
  const captureModeSelect = document.getElementById('settings-default-capture-mode');
  if (captureModeSelect && captureModeSelect.dataset.bound !== 'true') {
    captureModeSelect.dataset.bound = 'true';
    captureModeSelect.addEventListener('change', () => {
      const nextMode = captureModeSelect.value;
      saveSettings({ defaultCaptureMode: nextMode });
      if (nextMode === 'desktop-only') {
        void stopMicPreflight();
      }
      updateMicPreflightControlsVisibility();
    });
  }

  const settingsLangSelect = document.getElementById('settings-default-language');
  if (settingsLangSelect && settingsLangSelect.dataset.bound !== 'true') {
    settingsLangSelect.dataset.bound = 'true';
    settingsLangSelect.addEventListener('change', () => {
      dropUnusedRecordLanguage();
      persistTranscriptionEnginePreferences({ transcriptionLanguage: settingsLangSelect.value });
      updateHomeAiAddonCTA(aiAddonStatusSnapshot);
    });
  }

  const exportFormatSelect = document.getElementById('settings-default-export-format');
  if (exportFormatSelect && exportFormatSelect.dataset.bound !== 'true') {
    exportFormatSelect.dataset.bound = 'true';
    exportFormatSelect.addEventListener('change', () => {
      saveSettings({ defaultExportFormat: exportFormatSelect.value });
    });
  }

  const timestampsCheckbox = document.getElementById('settings-export-include-timestamps');
  if (timestampsCheckbox && timestampsCheckbox.dataset.bound !== 'true') {
    timestampsCheckbox.dataset.bound = 'true';
    timestampsCheckbox.addEventListener('change', () => {
      saveSettings({ exportIncludeTimestamps: Boolean(timestampsCheckbox.checked) });
    });
  }

  const speakersCheckbox = document.getElementById('settings-export-include-speakers');
  if (speakersCheckbox && speakersCheckbox.dataset.bound !== 'true') {
    speakersCheckbox.dataset.bound = 'true';
    speakersCheckbox.addEventListener('change', () => {
      saveSettings({ exportIncludeSpeakers: Boolean(speakersCheckbox.checked) });
    });
  }

  syncRecordingAndExportSettingsControls();
}
