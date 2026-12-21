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

function snapshotTranscriptionSelection() {
  return snapshotEngineSelection(transcriptionEnginePreferences);
}

function reportUnsupportedTranscriptionSelection(validation) {
  const message = (validation && validation.message)
    || 'Choose Auto-detect or one of the 25 languages Parakeet v3 supports.';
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

// Fill a <select> with Auto-detect + the active engine's supported languages
// (one list for Record, import, onboarding, and Settings) and select the value.
function populateTranscriptionLanguageSelect(select, value, engine = null) {
  if (!select) return;
  const activeEngine = engine
    || (typeof transcriptionEnginePreferences !== 'undefined' && transcriptionEnginePreferences?.activeEngine)
    || 'parakeet';
  if (select.dataset?.languageOptions !== activeEngine) {
    const options = buildTranscriptionLanguageOptions(activeEngine).map((entry) => {
      const option = document.createElement('option');
      option.value = entry.value;
      option.textContent = entry.label;
      return option;
    });
    select.replaceChildren(...options);
    if (select.dataset) select.dataset.languageOptions = activeEngine;
  }
  select.value = isSupportedTranscriptionLanguage(value, activeEngine) && value ? value : 'auto';
}

function syncTranscriptionLanguageControls() {
  const activeEngine = transcriptionEnginePreferences?.activeEngine || 'parakeet';
  const language = transcriptionEnginePreferences.transcriptionLanguage || 'auto';
  populateTranscriptionLanguageSelect(languageSelect, language, activeEngine);
  if (languageSelect) {
    languageSelect.title = activeEngine === 'qwen3-asr'
      ? 'Choose the main spoken language or use Auto-detect for mixed-language audio.'
      : 'The spoken language is detected automatically. Your selection only labels the recording.';
  }
  const hasDoc = typeof document !== 'undefined' && typeof document.getElementById === 'function';
  const settingsLangSelect = hasDoc ? document.getElementById('settings-default-language') : null;
  populateTranscriptionLanguageSelect(settingsLangSelect, language, activeEngine);
  const settingsLangHint = hasDoc ? document.getElementById('settings-default-language-hint') : null;
  if (settingsLangHint) {
    settingsLangHint.textContent = activeEngine === 'qwen3-asr'
      ? 'Choose the main spoken language or use Auto-detect for mixed-language audio.'
      : 'Parakeet detects the language automatically. Saved as a label on new recordings and imports. Synced with Record.';
  }
  const importLangSelect = hasDoc ? document.getElementById('import-audio-language') : null;
  if (importLangSelect) {
    populateTranscriptionLanguageSelect(importLangSelect, importLangSelect.value || language, activeEngine);
  }
  const onboardingLangSelect = hasDoc ? document.getElementById('onboarding-language-select') : null;
  if (onboardingLangSelect && !(typeof onboardingWizardOpen !== 'undefined' && onboardingWizardOpen)) {
    populateTranscriptionLanguageSelect(onboardingLangSelect, language, activeEngine);
  }
  const vocabField = hasDoc ? document.getElementById('qwen-vocabulary-field') : null;
  if (vocabField) {
    vocabField.hidden = activeEngine !== 'qwen3-asr';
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
  const enginePreferences = normalizeTranscriptionEnginePreferences(loadSettings());
  transcriptionEnginePreferences = enginePreferences.preferences;
  if (enginePreferences.shouldPersist) {
    saveTranscriptionEnginePreferences(transcriptionEnginePreferences);
  }
  if (enginePreferences.languageMigrated) {
    // Decision T2: a saved language Parakeet v3 cannot transcribe becomes
    // Auto-detect once; the legacy Whisper fields are left as they are.
    addLog(
      `${getTranscriptionLanguageLabel(enginePreferences.previousLanguage)} is not supported by Parakeet v3. The default transcription language is now Auto-detect.`,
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

// Apply saved settings to UI controls
function applySavedSettings(devices = {}, hostFamily = 'unknown') {
  const settings = loadSettings();

  micSelect.value = resolveInitialDeviceSelection({
    savedId: settings.micId,
    defaultId: devices.defaults?.default_input,
    devices: devices.inputs,
  });
  syncDeviceSelectTitle(micSelect);
  desktopSelect.value = resolveInitialDesktopSelection({
    savedId: settings.desktopId,
    defaultId: devices.defaults?.default_output,
    devices: decorateDesktopDevices(devices.loopbacks, hostFamily),
    hostFamily,
  });
  syncDeviceSelectTitle(desktopSelect);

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
  if (typeof refreshStorageUsage === 'function') {
    await refreshStorageUsage().catch(() => {});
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
      persistTranscriptionEnginePreferences({ transcriptionLanguage: settingsLangSelect.value });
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
