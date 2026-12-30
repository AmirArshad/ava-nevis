'use strict';

const test = require('node:test');
const { factsOf } = require('./download-facts-fixtures');
const assert = require('node:assert/strict');

let helpers = null;
try {
  helpers = require('../../src/renderer/transcription-engine-helpers');
} catch (_error) {
  // Keep the missing implementation as an assertion failure in the test body.
}

function requireHelpers() {
  assert.ok(helpers, 'transcription-engine-helpers should be available');
  return helpers;
}

test('legacy preferences migrate once with Parakeet active and Whisper fields kept readable (H-1)', () => {
  const { normalizeTranscriptionEnginePreferences } = requireHelpers();
  const result = normalizeTranscriptionEnginePreferences({ language: 'de', modelSize: 'medium' });

  assert.deepEqual(result.preferences, {
    schemaVersion: 1,
    activeEngine: 'parakeet',
    transcriptionLanguage: 'de',
    whisper: { language: 'de', modelSize: 'medium' },
  });
  assert.equal(result.shouldPersist, true);
  const reloaded = normalizeTranscriptionEnginePreferences(result.preferences);
  assert.equal(reloaded.shouldPersist, false);
  assert.deepEqual(reloaded.preferences, result.preferences);
});

test('a saved Whisper-active preference is persisted once as Parakeet active (H-1)', () => {
  const { normalizeTranscriptionEnginePreferences } = requireHelpers();
  const saved = { schemaVersion: 1, activeEngine: 'whisper', whisper: { language: 'fr', modelSize: 'small' } };
  const result = normalizeTranscriptionEnginePreferences(saved);
  assert.equal(result.preferences.activeEngine, 'parakeet');
  assert.equal(result.shouldPersist, true);
  assert.deepEqual(result.preferences.whisper, { language: 'fr', modelSize: 'small' });
  assert.equal(normalizeTranscriptionEnginePreferences(result.preferences).shouldPersist, false);
});

test('a retired Whisper language stays saved but new work is Parakeet with auto-detect', () => {
  const { normalizeTranscriptionEnginePreferences, snapshotTranscriptionSelection, updateTranscriptionEnginePreferences } = requireHelpers();
  const result = normalizeTranscriptionEnginePreferences({ language: 'fa', modelSize: 'medium' });

  assert.equal(result.preferences.activeEngine, 'parakeet');
  assert.equal(result.preferences.whisper.language, 'fa');
  assert.deepEqual(snapshotTranscriptionSelection(result.preferences), {
    engine: 'parakeet', language: 'auto',
  });

  const reloaded = normalizeTranscriptionEnginePreferences(result.preferences);
  assert.equal(reloaded.preferences.whisper.language, 'fa');
  assert.equal(reloaded.shouldPersist, false);

  const modelUpdated = updateTranscriptionEnginePreferences(result.preferences, {
    whisper: { modelSize: 'small' },
  });
  assert.equal(modelUpdated.whisper.language, 'fa');
});

test('versioned preferences preserve Parakeet activation and keep Whisper changes independent', () => {
  const { normalizeTranscriptionEnginePreferences, updateTranscriptionEnginePreferences } = requireHelpers();
  const source = {
    schemaVersion: 1,
    activeEngine: 'parakeet',
    whisper: { language: 'fr', modelSize: 'small' },
  };
  const migrated = normalizeTranscriptionEnginePreferences(source);
  const updated = updateTranscriptionEnginePreferences(migrated.preferences, {
    whisper: { language: 'ja', modelSize: 'medium' },
  });

  // First load writes transcriptionLanguage once (H-2), then it is stable.
  assert.equal(migrated.shouldPersist, true);
  assert.equal(normalizeTranscriptionEnginePreferences(migrated.preferences).shouldPersist, false);
  assert.equal(updated.activeEngine, 'parakeet');
  assert.deepEqual(updated.whisper, { language: 'ja', modelSize: 'medium' });
  assert.deepEqual(source.whisper, { language: 'fr', modelSize: 'small' });
});

test('recording selection is always Parakeet and does not change with later Settings edits', () => {
  const { snapshotTranscriptionSelection, updateTranscriptionEnginePreferences } = requireHelpers();
  const preferences = {
    schemaVersion: 1,
    activeEngine: 'parakeet',
    whisper: { language: 'fr', modelSize: 'medium' },
  };
  const captured = snapshotTranscriptionSelection(preferences);
  const changed = updateTranscriptionEnginePreferences(preferences, {
    activeEngine: 'whisper',
    whisper: { language: 'de', modelSize: 'small' },
  });

  assert.deepEqual(captured, { engine: 'parakeet', language: 'auto' });
  // Whisper can no longer be activated (Decision T1).
  assert.equal(changed.activeEngine, 'parakeet');
  assert.deepEqual(changed.whisper, { language: 'de', modelSize: 'small' });
  assert.deepEqual(captured, { engine: 'parakeet', language: 'auto' });

  assert.deepEqual(snapshotTranscriptionSelection(changed), { engine: 'parakeet', language: 'auto' });
  assert.deepEqual(
    snapshotTranscriptionSelection({ activeEngine: 'whisper', whisper: { language: 'de', modelSize: 'small' } }),
    { engine: 'parakeet', language: 'auto' },
  );
  assert.deepEqual(
    snapshotTranscriptionSelection({ parakeet: { adapterId: 'parakeet-onnx-linux-cuda-v1', device: 'cuda' } }),
    { engine: 'parakeet', language: 'auto', adapterId: 'parakeet-onnx-linux-cuda-v1', device: 'cuda' },
  );
});

test('a retry carries a selection only when the retry rule gives one (H-2)', () => {
  const { buildOrdinaryRetryOptions } = requireHelpers();

  assert.deepEqual(buildOrdinaryRetryOptions('meeting-1', {
    activeEngine: 'parakeet', whisper: { language: 'fr', modelSize: 'medium' },
  }), { meetingId: 'meeting-1' });
  const transcriptionSelection = { engine: 'qwen3-asr', modelId: 'qwen3-asr-0.6b' };
  assert.deepEqual(buildOrdinaryRetryOptions('meeting-1', { selection: transcriptionSelection }), { meetingId: 'meeting-1', transcriptionSelection });
  assert.deepEqual(buildOrdinaryRetryOptions('meeting-1', { selection: null }), { meetingId: 'meeting-1' });
  assert.deepEqual(buildOrdinaryRetryOptions('meeting-1', null, 'stamp'), { meetingId: 'meeting-1', replacementStamp: 'stamp' });
});

test('setup cancellation targets only its operation ID', () => {
  const { buildSetupCancellationOptions } = requireHelpers();
  assert.deepEqual(buildSetupCancellationOptions('operation-7'), { operationId: 'operation-7' });
});

test('Parakeet settings view covers all documented setup and removal states', () => {
  const { buildParakeetSettingsView } = requireHelpers();
  const states = [
    [{ status: 'checking' }, 'checking', []],
    [{ status: 'unsupported', message: 'Parakeet requires macOS 14 or newer on Apple Silicon.' }, 'unsupported', []],
    [{ status: 'device-unavailable', installed: true }, 'device-unavailable', ['recheck', 'repair', 'remove']],
    [{ status: 'not-installed', downloadBytes: 1234 }, 'not-installed', ['setup']],
    [{ status: 'ready' }, 'ready', ['validate', 'repair', 'remove']],
    [{ status: 'repair-required', message: 'A pinned runtime file is missing.' }, 'repair-required', ['repair', 'remove']],
  ];

  for (const [status, expectedState, expectedActions] of states) {
    const view = buildParakeetSettingsView({ status });
    assert.equal(view.state, expectedState);
    assert.deepEqual(view.actions, expectedActions, expectedState);
    assert.equal(view.activeUnavailable, !['checking', 'ready'].includes(expectedState), expectedState);
  }

  const checking = buildParakeetSettingsView({ status: { status: 'checking' } });
  assert.match(checking.statusText, /Checking Parakeet/);
  assert.equal(checking.activeUnavailable, false);
  const unsupported = buildParakeetSettingsView({ status: states[1][0] });
  assert.match(unsupported.statusText, /needs (?:64-bit Windows or Linux|a Mac with Apple Silicon and macOS 15 or newer)\./);
  const notInstalled = buildParakeetSettingsView({ status: states[3][0] });
  assert.equal(notInstalled.downloadOffered, true);
});

test('download, verification, validation wait, validation, and removal expose the right progress actions', () => {
  const { buildParakeetSettingsView } = requireHelpers();
  const cases = [
    [{ phase: 'downloading' }, 'downloading', null, 'Downloading Parakeet v3 model and runtime…'],
    [{ phase: 'downloading', downloadedBytes: 0, totalBytes: 100 }, 'downloading', 0, '0 MB of 100 B downloaded (0%)'],
    [{ phase: 'downloading', downloadedBytes: 25, totalBytes: 100 }, 'downloading', 25, '25 B of 100 B downloaded (25%)'],
    [{ phase: 'verifying', downloadedBytes: 100, totalBytes: 100 }, 'verifying', null, null],
    [{ phase: 'waiting-for-validation' }, 'waiting-for-validation', null, null],
    [{ phase: 'validating' }, 'validating', null, null],
  ];

  for (const [progress, state, percent, expectedText] of cases) {
    const view = buildParakeetSettingsView({
      status: { status: 'not-installed' },
      operation: 'install',
      progress,
    });
    assert.equal(view.state, state);
    assert.ok(view.actions.includes('cancel'));
    assert.equal(view.progressPercent, percent);
    if (expectedText !== null) {
      assert.equal(view.progressText, expectedText);
    }
  }

  const validating = buildParakeetSettingsView({
    status: { status: 'ready' }, operation: 'validate',
  });
  assert.equal(validating.state, 'validating');
  assert.ok(validating.actions.includes('cancel'));

  const removing = buildParakeetSettingsView({
    status: { status: 'ready' }, operation: 'remove',
  });
  assert.equal(removing.state, 'removing');
  assert.deepEqual(removing.actions, []);
  assert.equal(removing.activeUnavailable, false);
  assert.equal(validating.activeUnavailable, false);
});

test('settings view reports the adapter in use and Parakeet storage (H-2)', () => {
  const { buildParakeetSettingsView } = requireHelpers();
  const formatBytes = (bytes) => `${bytes} B`;
  const cases = [
    [{ status: 'ready', device: 'cpu', storageBytes: 673000000 }, 'CPU (int8)', '673000000 B on this device'],
    [{ status: 'ready', device: 'cuda', storageBytes: 5 }, 'NVIDIA GPU (CUDA, fp32)', '5 B on this device'],
    [{ status: 'ready', device: 'metal', storageBytes: 9 }, 'Apple Silicon GPU (Metal)', '9 B on this device'],
    [{ status: 'not-installed', device: 'cpu', storageBytes: 0 }, 'CPU (int8)', 'Nothing downloaded yet'],
    [{ status: 'device-unavailable', device: 'cuda', installed: true, storageBytes: 12 }, 'NVIDIA GPU (CUDA, fp32)', '12 B on this device'],
    [{ status: 'checking' }, '', ''],
    [{ status: 'unsupported', message: 'Unsupported.' }, '', ''],
  ];
  for (const [status, runsOn, storageText] of cases) {
    const view = buildParakeetSettingsView({ status, formatBytes });
    assert.equal(view.runsOn, runsOn, status.status);
    assert.equal(view.storageText, storageText, status.status);
  }
});

test('buildParakeetSettingsView switches copy to model-only in Store mode while preserving Direct-mode strings', () => {
  const { buildParakeetSettingsView } = requireHelpers();

  const directNotInstalled = buildParakeetSettingsView({ status: { status: 'not-installed' } });
  assert.equal(directNotInstalled.runtimeBundled, false);
  assert.equal(directNotInstalled.statusText, 'Download the Parakeet v3 model and runtime to use it on this device.');

  const directDownloading = buildParakeetSettingsView({
    status: { status: 'not-installed' },
    operation: 'install',
    progress: { phase: 'downloading' },
  });
  assert.equal(directDownloading.runtimeBundled, false);
  assert.equal(directDownloading.statusText, 'Downloading Parakeet v3 model and runtime…');

  const cpuReady = buildParakeetSettingsView({
    status: {
      status: 'ready',
      device: 'cpu',
      executionPrecision: 'int8',
      legacyV2Installed: true,
      legacyV2Bytes: 2 * 1024 * 1024,
    },
  });
  assert.equal(cpuReady.statusText, 'Ready');
  assert.equal(cpuReady.runsOn, 'CPU (int8)');
  assert.equal(cpuReady.setupClarityText, '');
  assert.equal(cpuReady.legacyV2Installed, true);
  assert.match(cpuReady.legacyV2Notice, /^Parakeet v2 files \(/);

  const directRepair = buildParakeetSettingsView({ status: { status: 'repair-required' } });
  assert.equal(directRepair.runtimeBundled, false);
  assert.equal(directRepair.statusText, 'Parakeet v3 files are missing or damaged. Run Repair to reinstall them.');

  for (const storeOpts of [
    { isStoreBuild: true },
    { status: { bundledRuntime: true } },
    { status: { runtimeBundled: true } },
  ]) {
    const notInstalled = buildParakeetSettingsView({
      ...storeOpts,
      status: { ...(storeOpts.status || {}), status: 'not-installed' },
    });
    assert.equal(notInstalled.runtimeBundled, true);
    assert.equal(notInstalled.statusText, 'Download the Parakeet v3 model to use it on this device.');

    const downloading = buildParakeetSettingsView({
      ...storeOpts,
      status: { ...(storeOpts.status || {}), status: 'not-installed' },
      operation: 'install',
      progress: { phase: 'downloading' },
    });
    assert.equal(downloading.runtimeBundled, true);
    assert.equal(downloading.statusText, 'Downloading Parakeet v3 model…');

    const repair = buildParakeetSettingsView({
      ...storeOpts,
      status: { ...(storeOpts.status || {}), status: 'repair-required' },
    });
    assert.equal(repair.runtimeBundled, true);
    assert.equal(repair.statusText, 'Parakeet v3 model files are missing or damaged. Run Repair to download the model again.');
  }
});

test('buildParakeetSettingsView surfaces speed/ETA transfer stats and setup clarity copy', () => {
  const {
    buildParakeetSettingsView,
    getParakeetDownloadConsentMessage,
  } = requireHelpers();
  const MB = 1024 * 1024;

  const downloading = buildParakeetSettingsView({
    status: { status: 'not-installed', downloadBytes: 480 * MB, requiredFreeBytes: 960 * MB },
    operation: 'install',
    progress: {
      phase: 'downloading',
      downloadedBytes: 142 * MB,
      totalBytes: 480 * MB,
      speedBytesPerSec: 12.4 * MB,
      etaSeconds: 27,
    },
  });
  assert.equal(downloading.progressPercent, 30);
  assert.equal(downloading.progressText, '148.9 MB / 503.3 MB · 13.0 MB/s · 27s left (30%)');
  assert.match(downloading.setupClarityText, /runs on this device/i);
  assert.match(downloading.setupClarityText, /any working Parakeet v3 setup/i);

  const notInstalled = buildParakeetSettingsView({
    status: { status: 'not-installed', downloadBytes: 480 * MB, requiredFreeBytes: 960 * MB },
  });
  assert.match(notInstalled.setupClarityText, /free disk space/i);
  assert.match(notInstalled.setupClarityText, /Cancelling keeps saved recordings/);

  const consentDirect = getParakeetDownloadConsentMessage({
    status: { downloadBytes: 480 * MB, requiredFreeBytes: 960 * MB, downloadFacts: factsOf(671000000) },
    runtimeBundled: false,
  });
  assert.match(consentDirect, /^Model and runtime download: 671 MB \(671,000,000 bytes\)$/m);
  assert.match(consentDirect, /Free disk space needed:/);
  assert.match(consentDirect, /Audio stays on this device\./);
  assert.doesNotMatch(consentDirect, /no account/i);
  assert.match(consentDirect, /any working Parakeet v3 setup are kept/i);

  const consentStore = getParakeetDownloadConsentMessage({
    status: { downloadBytes: 480 * MB, downloadFacts: factsOf(671000000, { upperBound: true }) },
    runtimeBundled: true,
  });
  assert.match(consentStore, /^Model download: up to 671 MB \(671,000,000 bytes\), runtime included with AvaNevis$/m);

  const consentWithoutFacts = getParakeetDownloadConsentMessage({ status: { downloadBytes: 480 * MB } });
  assert.match(consentWithoutFacts, /^Model and runtime download: size unavailable$/m);
});

test('getParakeetRepairConsentMessage and getParakeetReplacementConsentMessage disclose downloads clearly', () => {
  const {
    getParakeetRepairConsentMessage,
    getParakeetReplacementConsentMessage,
  } = requireHelpers();

  const runtimeFacts = factsOf(1530427740);
  const repairPrompt = getParakeetRepairConsentMessage({
    status: { status: 'ready', repairFacts: runtimeFacts },
    runtimeBundled: false,
  });
  assert.match(repairPrompt, /ask first/i);
  assert.doesNotMatch(repairPrompt, /A damaged model file is downloaded again too\./);

  const replacementPrompt = getParakeetReplacementConsentMessage({
    downloadFacts: {
      totalBytes: 671000000,
      upperBound: false,
      parts: [{
        kind: 'model',
        bytes: 671000000,
        fileCount: 1,
        sources: [{ role: 'original', host: 'huggingface.co', repository: 'istupakov/parakeet-tdt-0.6b-v3-onnx', revision: 'rev1', version: null }],
        licenses: ['CC-BY-4.0'],
        licensesConfirmed: true,
      }],
    },
    runtimeBundled: true,
  });
  assert.match(replacementPrompt, /Download: 671 MB \(671,000,000 bytes\)/);
  assert.match(replacementPrompt, /Model: 671,000,000 bytes, 1 file/);
  assert.match(replacementPrompt, /huggingface\.co/);
  assert.match(replacementPrompt, /CC BY 4\.0/);
  assert.match(replacementPrompt, /Audio stays on this device\./);
  assert.match(replacementPrompt, /Saved recordings and any working Parakeet v3 setup are kept\./);
});

test('the Qwen3-ASR rows and the Parakeet view take a download size from the facts and from nothing else', () => {
  const { buildQwen3AsrSettingsView, buildParakeetSettingsView } = requireHelpers();
  const [small, large] = buildQwen3AsrSettingsView({
    status: {
      supported: true,
      models: [
        { id: 'qwen3-asr-0.6b', installed: false, downloadBytes: 1006809760, downloadFacts: factsOf(1006809760) },
        { id: 'qwen3-asr-1.7b', installed: false },
      ],
    },
  }).models;
  assert.equal(small.metaLine, 'Download 1.01 GB (1,006,809,760 bytes) · For computers with 8 GB memory or more\nhuggingface.co · Apache 2.0');
  assert.deepEqual(small.downloadFacts, factsOf(1006809760));
  assert.equal(large.metaLine, 'Download size unavailable · Best with a graphics card or 16 GB+ memory');
  assert.equal(large.downloadFacts, null);
  assert.equal(large.sizeLabel, '');
  assert.equal(small.sizeLabel, '1.01 GB');

  const ready = buildQwen3AsrSettingsView({ status: { supported: true, models: [{ id: 'qwen3-asr-0.6b', installed: true, ready: true }] } });
  assert.equal(ready.models[0].metaLine, 'Ready on this device · processor (CPU)');

  const offered = (status) => buildParakeetSettingsView({ status }).downloadOffered;
  const downloadFacts = factsOf(1);
  assert.equal(offered({ status: 'not-installed' }), true);
  assert.equal(offered({ status: 'repair-required', downloadFacts }), true);
  assert.equal(offered({ status: 'device-unavailable', installed: true, downloadFacts }), true);
  assert.equal(offered({ status: 'device-unavailable', installed: true }), false);
  assert.equal(offered({ status: 'ready', downloadFacts }), false);
  assert.equal(buildParakeetSettingsView({ status: { status: 'not-installed', downloadFacts } }).downloadFacts, downloadFacts);
});


test('normalizeTranscriptionEnginePreferences and updateTranscriptionEnginePreferences preserve parakeet adapter selection', () => {
  const normalized = helpers.normalizeTranscriptionEnginePreferences({
    schemaVersion: 1,
    activeEngine: 'parakeet',
    whisper: { language: 'en', modelSize: 'small' },
    parakeet: { adapterId: 'parakeet-onnx-win-cpu-v1', device: 'cpu' },
  });
  assert.deepEqual(normalized.preferences.parakeet, {
    adapterId: 'parakeet-onnx-win-cpu-v1',
    device: 'cpu',
  });

  const updated = helpers.updateTranscriptionEnginePreferences(normalized.preferences, {
    activeEngine: 'whisper',
  });
  assert.deepEqual(updated.parakeet, {
    adapterId: 'parakeet-onnx-win-cpu-v1',
    device: 'cpu',
  });

  const snapshot = helpers.snapshotTranscriptionSelection(normalized.preferences);
  // The legacy Whisper language 'en' becomes the saved default once (H-2).
  assert.deepEqual(snapshot, {
    engine: 'parakeet',
    language: 'en',
    adapterId: 'parakeet-onnx-win-cpu-v1',
    device: 'cpu',
  });
});

test('renderer language list cannot drift from main and backend Parakeet v3 languages (H-2)', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const { PARAKEET_SUPPORTED_LANGUAGES: mainLanguages } = require('../../src/main/transcription-engine-catalog');
  const { PARAKEET_SUPPORTED_LANGUAGES: rendererLanguages, AUTO_DETECT_LANGUAGE } = requireHelpers();
  assert.deepEqual([...rendererLanguages].sort(), [...mainLanguages].sort());
  assert.equal(rendererLanguages.length, 25);
  assert.equal(new Set(rendererLanguages).size, 25);
  assert.equal(AUTO_DETECT_LANGUAGE, 'auto');

  const pythonSource = fs.readFileSync(
    path.join(__dirname, '..', '..', 'backend', 'meetings', 'normalization.py'),
    'utf8',
  );
  const block = /PARAKEET_SUPPORTED_LANGUAGES = \{([^}]*)\}/.exec(pythonSource);
  assert.ok(block, 'backend list present');
  const pythonLanguages = [...block[1].matchAll(/"([a-z]{2})"/g)].map((match) => match[1]);
  assert.deepEqual(pythonLanguages.sort(), [...mainLanguages].sort());
});

test('one order for every language list: English, then Parakeet v3 best first, then the others by name', () => {
  const {
    LANGUAGE_ORDER, PARAKEET_SUPPORTED_LANGUAGES, QWEN3_ASR_SUPPORTED_LANGUAGES, getTranscriptionLanguageLabel, sortLanguages,
  } = requireHelpers();
  const { SUMMARY_LANGUAGE_NAMES } = require('../../src/summary-language-policy');
  assert.equal(
    LANGUAGE_ORDER.join(' '),
    'en it es pt de fr ru uk pl nl sk cs ro hr bg fi sv hu et da lt mt el lv sl ar yue zh fil hi id ja ko mk ms fa pa th tr vi',
  );
  const known = new Set([...PARAKEET_SUPPORTED_LANGUAGES, ...QWEN3_ASR_SUPPORTED_LANGUAGES, ...Object.keys(SUMMARY_LANGUAGE_NAMES)]);
  assert.deepEqual([...LANGUAGE_ORDER].sort(), [...known].sort(), 'every language stands in it once');
  assert.deepEqual([...LANGUAGE_ORDER.slice(0, 25)].sort(), [...PARAKEET_SUPPORTED_LANGUAGES].sort());
  const others = LANGUAGE_ORDER.slice(25).map(getTranscriptionLanguageLabel);
  assert.deepEqual(others, [...others].sort((left, right) => left.localeCompare(right, 'en')));

  const codes = ['vi', 'xx', 'sl', 'en'];
  assert.deepEqual(sortLanguages(codes), ['en', 'sl', 'vi', 'xx'], 'an unknown code is kept, at the end');
  assert.deepEqual(codes, ['vi', 'xx', 'sl', 'en'], 'the given list stays as it is');
});

test('one language picker: Auto-detect first, then the 25 languages in the one order of the app (H-2)', () => {
  const { LANGUAGE_ORDER, buildTranscriptionLanguageOptions, getTranscriptionLanguageLabel } = requireHelpers();
  const options = buildTranscriptionLanguageOptions();
  assert.equal(options.length, 26);
  assert.deepEqual(options[0], { value: 'auto', label: 'Auto-detect' });
  assert.deepEqual(options.slice(1).map((option) => option.value), LANGUAGE_ORDER.slice(0, 25));
  assert.ok(options.some((option) => option.value === 'uk' && option.label === 'Ukrainian'));
  for (const retired of ['zh', 'ja', 'pa', 'hi', 'ko', 'fa']) {
    assert.ok(!options.some((option) => option.value === retired), `${retired} is not offered`);
  }
  assert.equal(getTranscriptionLanguageLabel('zh'), 'Chinese');
  assert.equal(getTranscriptionLanguageLabel(''), 'Auto-detect');
  assert.equal(getTranscriptionLanguageLabel('xx'), 'XX');
  // Fresh copies: callers cannot mutate the shared list.
  options[0].label = 'changed';
  assert.equal(buildTranscriptionLanguageOptions()[0].label, 'Auto-detect');
});

test('saved language preference migrates once; unsupported values become Auto-detect (H-2)', () => {
  const {
    normalizeTranscriptionEnginePreferences,
    resolveTranscriptionLanguagePreference,
    snapshotTranscriptionSelection,
    updateTranscriptionEnginePreferences,
  } = requireHelpers();
  const cases = [
    [{}, 'auto', false],
    [{ whisper: { language: 'de', modelSize: 'small' } }, 'de', false],
    [{ whisper: { language: 'ZH', modelSize: 'small' } }, 'auto', true],
    [{ whisper: { language: 'ja', modelSize: 'medium' } }, 'auto', true],
    [{ language: 'ko' }, 'auto', true],
    [{ whisper: { language: '', modelSize: 'small' } }, 'auto', false],
    [{ transcriptionLanguage: 'pa', whisper: { language: 'en' } }, 'auto', true],
    [{ transcriptionLanguage: 'auto', whisper: { language: 'zh' } }, 'auto', false],
    [{ transcriptionLanguage: 'fr', whisper: { language: 'zh' } }, 'fr', false],
  ];
  for (const [settings, expected, migrated] of cases) {
    const resolved = resolveTranscriptionLanguagePreference(settings);
    assert.equal(resolved.language, expected, JSON.stringify(settings));
    assert.equal(resolved.migrated, migrated, JSON.stringify(settings));
  }

  // A saved Whisper-era Chinese preference: persisted once as Auto-detect, the
  // legacy Whisper fields are kept as they were (non-destructive).
  const saved = { schemaVersion: 1, activeEngine: 'parakeet', whisper: { language: 'zh', modelSize: 'medium' } };
  const first = normalizeTranscriptionEnginePreferences(saved);
  assert.equal(first.shouldPersist, true);
  assert.equal(first.languageMigrated, true);
  assert.equal(first.previousLanguage, 'zh');
  assert.equal(first.preferences.transcriptionLanguage, 'auto');
  assert.equal(first.preferences.whisper.language, 'zh');
  assert.deepEqual(saved.whisper, { language: 'zh', modelSize: 'medium' });
  const restart = normalizeTranscriptionEnginePreferences({ ...saved, ...first.preferences });
  assert.equal(restart.shouldPersist, false);
  assert.equal(restart.languageMigrated, false);
  assert.deepEqual(snapshotTranscriptionSelection(restart.preferences), { engine: 'parakeet', language: 'auto' });

  // Picker updates: supported values stick, empty or unsupported values become Auto-detect (never '').
  const german = updateTranscriptionEnginePreferences(restart.preferences, { transcriptionLanguage: 'de' });
  assert.equal(german.transcriptionLanguage, 'de');
  assert.deepEqual(snapshotTranscriptionSelection(german), { engine: 'parakeet', language: 'de' });
  assert.equal(updateTranscriptionEnginePreferences(german, { whisper: { modelSize: 'small' } }).transcriptionLanguage, 'de');
  assert.equal(updateTranscriptionEnginePreferences(german, { transcriptionLanguage: 'zh' }).transcriptionLanguage, 'auto');
  assert.equal(updateTranscriptionEnginePreferences(german, { transcriptionLanguage: '' }).transcriptionLanguage, 'auto');
  assert.equal(updateTranscriptionEnginePreferences({}, { parakeet: { adapterId: 'parakeet-onnx-linux-cpu-v1', device: 'cpu' } }).transcriptionLanguage, 'auto');
  assert.deepEqual(
    snapshotTranscriptionSelection({ transcriptionLanguage: 'hi' }),
    { engine: 'parakeet', language: 'auto' },
  );

  // Retired non-European languages outside the static map still get readable English names via Intl.DisplayNames.
  const { getTranscriptionLanguageLabel } = requireHelpers();
  assert.equal(getTranscriptionLanguageLabel('ar'), 'Arabic');
  assert.equal(getTranscriptionLanguageLabel('tr'), 'Turkish');
});

test('Start-up resume mirrors main: saved Parakeet requests reuse, other languages must be supported (H-2)', () => {
  const { resolveTranscriptionResumeAvailability } = requireHelpers();
  const cases = [
    [{ transcriptionStatus: 'failed', language: 'en' }, true],
    [{ transcriptionStatus: 'failed', language: '' }, true],
    [{ transcriptionStatus: 'failed', language: 'auto' }, true],
    [{ transcriptionStatus: 'pending', transcriptionRequest: { engine: 'whisper', language: 'fr' } }, true],
    [{ transcriptionStatus: 'pending', transcriptionRequest: { engine: 'whisper', language: 'zh' }, language: 'en' }, false],
    [{ transcriptionStatus: 'failed', language: 'ja' }, false],
    [{ transcriptionStatus: 'failed', transcriptionRequest: { engine: 'parakeet', language: 'auto' }, language: 'ko' }, true],
    [{ transcriptionStatus: 'failed', transcriptionRequest: { engine: 'parakeet', language: 'ja' } }, false],
    [{ transcriptionStatus: 'failed', transcriptionRequest: { engine: 'whisper' }, language: 'Hi' }, false],
  ];
  for (const [meeting, available] of cases) {
    const result = resolveTranscriptionResumeAvailability(meeting);
    assert.equal(result.available, available, JSON.stringify(meeting));
    if (!available) {
      assert.equal(result.code, 'PARAKEET_UNSUPPORTED_LANGUAGE');
      assert.match(result.reason, /^Parakeet v3 only transcribes 25 European languages, not (Chinese|Japanese|Hindi)\.$/);
    }
  }
  assert.equal(resolveTranscriptionResumeAvailability(null).available, false);
});

test('normalizeTranscriptionEnginePreferences preserves legacy whisper modelSize (e.g. large-v3) without rewriting', () => {
  const { normalizeTranscriptionEnginePreferences } = requireHelpers();
  const normalized = normalizeTranscriptionEnginePreferences({
    schemaVersion: 1,
    activeEngine: 'parakeet',
    transcriptionLanguage: 'en',
    whisper: { language: 'en', modelSize: 'large-v3' },
  });
  assert.equal(normalized.preferences.whisper.modelSize, 'large-v3');
  assert.equal(normalized.shouldPersist, false);
});

test('Qwen3-ASR language catalog matches main, keeps the one order of the app, and aligns 1000-char vocabulary cap', () => {
  const mainCatalog = require('../../src/main/qwen3-asr-catalog');
  const {
    QWEN3_ASR_SUPPORTED_LANGUAGES,
    QWEN3_ASR_MAX_CONTEXT_CHARS,
    LANGUAGE_ORDER,
    buildTranscriptionLanguageOptions,
    isSupportedTranscriptionLanguage,
  } = requireHelpers();

  assert.deepEqual([...QWEN3_ASR_SUPPORTED_LANGUAGES].sort(), [...mainCatalog.QWEN3_ASR_SUPPORTED_LANGUAGES].sort());
  assert.equal(QWEN3_ASR_SUPPORTED_LANGUAGES.length, 30);
  assert.equal(QWEN3_ASR_MAX_CONTEXT_CHARS, mainCatalog.QWEN3_ASR_MAX_CONTEXT_CHARS);
  assert.equal(QWEN3_ASR_MAX_CONTEXT_CHARS, 1000);

  const qwenOptions = buildTranscriptionLanguageOptions('qwen3-asr');
  assert.equal(qwenOptions.length, 31);
  assert.deepEqual(qwenOptions[0], { value: 'auto', label: 'Auto-detect' });
  assert.deepEqual(
    qwenOptions.slice(1).map((option) => option.value),
    LANGUAGE_ORDER.filter((code) => QWEN3_ASR_SUPPORTED_LANGUAGES.includes(code)),
  );
  // Typing in the list finds it by either name.
  assert.equal(qwenOptions.find((option) => option.value === 'fa').label, 'Persian');

  assert.equal(isSupportedTranscriptionLanguage('fa', 'qwen3-asr'), true);
  assert.equal(isSupportedTranscriptionLanguage('fa', 'parakeet'), false);
});

test('engine switching preserves per-engine language preferences and Qwen3-ASR selection snapshot', () => {
  const {
    updateTranscriptionEnginePreferences,
    snapshotTranscriptionSelection,
    formatActiveTranscriptionEngineLabel,
    resolveTranscriptionResumeAvailability,
  } = requireHelpers();

  let prefs = {
    schemaVersion: 1,
    activeEngine: 'parakeet',
    transcriptionLanguage: 'de',
    whisper: { language: 'en', modelSize: 'small' },
  };
  prefs = updateTranscriptionEnginePreferences(prefs, {
    activeEngine: 'qwen3-asr',
    qwen3Asr: { modelId: 'qwen3-asr-1.7b', contextTerms: 'metformin, فشار خون، دیابت\u200C' },
    transcriptionLanguage: 'fa',
  });
  assert.equal(prefs.activeEngine, 'qwen3-asr');
  assert.equal(prefs.transcriptionLanguage, 'fa');
  assert.equal(formatActiveTranscriptionEngineLabel(prefs), 'Using Qwen3-ASR 1.7B');

  assert.deepEqual(snapshotTranscriptionSelection(prefs), {
    engine: 'qwen3-asr',
    modelId: 'qwen3-asr-1.7b',
    language: 'fa',
    contextTerms: 'metformin, فشار خون، دیابت\u200C',
  });

  // Switch back to Parakeet: restores prior Parakeet language ('de') and keeps Qwen vocabulary saved
  prefs = updateTranscriptionEnginePreferences(prefs, { activeEngine: 'parakeet' });
  assert.equal(prefs.activeEngine, 'parakeet');
  assert.equal(prefs.transcriptionLanguage, 'de');
  assert.equal(prefs.qwen3Asr.contextTerms, 'metformin, فشار خون، دیابت\u200C');
  assert.deepEqual(snapshotTranscriptionSelection(prefs), { engine: 'parakeet', language: 'de' });
  assert.equal(formatActiveTranscriptionEngineLabel(prefs), 'Using Parakeet v3');

  // Switch back to Qwen3-ASR: restores Persian ('fa')
  prefs = updateTranscriptionEnginePreferences(prefs, { activeEngine: 'qwen3-asr' });
  assert.equal(prefs.transcriptionLanguage, 'fa');

  // Start-up resume honors Qwen3-ASR language list
  assert.equal(
    resolveTranscriptionResumeAvailability({ transcriptionRequest: { engine: 'qwen3-asr', language: 'fa' } }).available,
    true,
  );
  assert.equal(
    resolveTranscriptionResumeAvailability({ transcriptionRequest: { engine: 'qwen3-asr', language: 'xx' } }).available,
    false,
  );
});

test('buildQwen3AsrSettingsView maps hardware-fit badges, model actions, progress, and active removal copy', () => {
  const { buildQwen3AsrSettingsView, getQwen3AsrRemoveConfirmMessage } = requireHelpers();
  const status = {
    engine: 'qwen3-asr',
    status: 'ready',
    supported: true,
    device: 'cpu',
    recommendedModelId: 'qwen3-asr-0.6b',
    models: [
      {
        id: 'qwen3-asr-0.6b',
        installed: true,
        ready: true,
        modelBytes: 670_000_000,
        fit: { status: 'fits', hardBlocked: false },
      },
      {
        id: 'qwen3-asr-1.7b',
        installed: false,
        ready: false,
        downloadBytes: 1_600_000_000,
        fit: { status: 'tight', hardBlocked: false },
      },
    ],
  };

  const view = buildQwen3AsrSettingsView({
    status,
    activeEngine: 'qwen3-asr',
    activeModelId: 'qwen3-asr-0.6b',
  });
  assert.equal(view.models[0].fitBadge, 'Recommended');
  assert.equal(view.models[0].statusBadge, 'In use');
  assert.deepEqual(view.models[0].actions.map((a) => a.id), ['repair', 'remove']);
  assert.equal(view.models[1].fitBadge, 'Low memory');
  assert.deepEqual(view.models[1].actions.map((a) => a.id), ['download']);

  const blockedView = buildQwen3AsrSettingsView({
    status: {
      ...status,
      models: [
        status.models[0],
        { id: 'qwen3-asr-1.7b', installed: false, ready: false, fit: { status: 'needs_more_memory', hardBlocked: true } },
      ],
    },
    activeEngine: 'parakeet',
  });
  assert.equal(blockedView.models[0].statusBadge, 'Ready');
  assert.deepEqual(blockedView.models[0].actions.map((a) => a.id), ['use', 'repair', 'remove']);
  assert.equal(blockedView.models[1].fitBadge, 'Needs more memory');
  assert.deepEqual(blockedView.models[1].actions, []);

  assert.match(
    getQwen3AsrRemoveConfirmMessage('qwen3-asr-0.6b', { isActive: true }),
    /Remove Qwen3-ASR 0\.6B\? New audio cannot be transcribed with this model until you download it again\./,
  );
});

test('unsupported Qwen models only allow removal when installed and idle', () => {
  const { buildQwen3AsrSettingsView } = requireHelpers();
  const status = { supported: false, status: 'unsupported', models: [
    { id: 'qwen3-asr-0.6b', installed: true, ready: true },
    { id: 'qwen3-asr-1.7b', installed: false },
  ] };
  const view = buildQwen3AsrSettingsView({ status });
  assert.deepEqual(view.models[0].actions.map((action) => action.id), ['remove']);
  assert.equal(view.models[0].actions[0].disabled, false);
  assert.deepEqual(view.models[1].actions, []);
  assert.equal(buildQwen3AsrSettingsView({ status, actionBlocked: true }).models[0].actions[0].disabled, true);
  assert.equal(buildQwen3AsrSettingsView({ status, operation: 'remove', operationModelId: 'qwen3-asr-0.6b' }).models[0].actions[0].disabled, true);
});

test('C3 cross-layer contract: real qwen3-asr-setup.getStatus() feeds directly into buildQwen3AsrSettingsView and buildOnboardingQwenStepView', async () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { getStatus } = require('../../src/main/qwen3-asr-setup');
  const { buildQwen3AsrSettingsView } = requireHelpers();
  const { buildOnboardingQwenStepView } = require('../../src/renderer/onboarding-wizard-helpers');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-qwen-c3-'));
  try {
    const status = await getStatus({
      userDataDir: tmpDir,
      platform: 'win32',
      arch: 'x64',
      totalRamBytes: 16 * 1024 ** 3,
      freeRamBytes: 10 * 1024 ** 3,
      cpuSupportsAvx2: true,
      hasCuda13: false,
    });

    assert.equal(status.ok, true);
    assert.equal(status.engine, 'qwen3-asr');

    // Facts of the written shape where this status has none.
    for (const model of status.models) model.downloadFacts ??= factsOf(model.downloadBytes);
    const settingsView = buildQwen3AsrSettingsView({ status });
    assert.equal(Array.isArray(settingsView.models), true);
    assert.equal(settingsView.models.length, 2);
    for (const model of settingsView.models) {
      assert.equal(typeof model.downloadBytes, 'number', `${model.id} must have numeric downloadBytes`);
      assert.ok(model.downloadBytes > 0, `${model.id} downloadBytes must be > 0`);
      assert.ok(['fits', 'tight', 'needs_more_memory'].includes(model.fitStatus), `${model.id} fitStatus must be valid`);
      assert.equal(Array.isArray(model.actions), true, `${model.id} actions must be an array`);
      assert.ok(model.actions.length > 0, `${model.id} on 16GB AVX2 host must expose download action`);
    }

    const onboardingView = buildOnboardingQwenStepView({ qwenStatus: status });
    assert.equal(Array.isArray(onboardingView.variants), true);
    assert.equal(onboardingView.variants.length, 2);
    for (const variant of onboardingView.variants) {
      assert.ok(['fits', 'tight', 'needs_more_memory'].includes(variant.fitStatus), `${variant.modelId} onboarding fitStatus must be valid`);
      assert.ok(variant.sizeLabel && !variant.sizeLabel.startsWith('~'), `${variant.modelId} onboarding sizeLabel must come from the facts`);
      assert.ok(variant.detail.startsWith(`${variant.sizeLabel} · `), variant.detail);
    }
    assert.equal(onboardingView.canSetup, true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('both engines call the state of a broken install "Needs repair"', () => {
  const { buildParakeetSettingsView, buildQwen3AsrSettingsView } = requireHelpers();
  assert.equal(buildParakeetSettingsView({ status: { status: 'repair-required' } }).statusLabel, 'Needs repair');
  const qwen = buildQwen3AsrSettingsView({
    status: { engine: 'qwen3-asr', status: 'repair-required', supported: true, models: [{ id: 'qwen3-asr-0.6b', installed: true, status: 'repair-required' }] },
  });
  assert.equal(qwen.models[0].statusBadge, 'Needs repair');
});
