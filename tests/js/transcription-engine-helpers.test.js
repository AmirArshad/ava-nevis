'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const policy = require('../../src/transcription-policy');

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
  const result = normalizeTranscriptionEnginePreferences({ language: 'de', modelSize: 'medium' }, policy);

  assert.deepEqual(result.preferences, {
    schemaVersion: 1,
    activeEngine: 'parakeet',
    whisper: { language: 'de', modelSize: 'medium' },
  });
  assert.equal(result.shouldPersist, true);
  assert.equal(result.requiresChoice, false);
  const reloaded = normalizeTranscriptionEnginePreferences(result.preferences, policy);
  assert.equal(reloaded.shouldPersist, false);
  assert.deepEqual(reloaded.preferences, result.preferences);
});

test('a saved Whisper-active preference is persisted once as Parakeet active (H-1)', () => {
  const { normalizeTranscriptionEnginePreferences } = requireHelpers();
  const saved = { schemaVersion: 1, activeEngine: 'whisper', whisper: { language: 'fr', modelSize: 'small' } };
  const result = normalizeTranscriptionEnginePreferences(saved, policy);
  assert.equal(result.preferences.activeEngine, 'parakeet');
  assert.equal(result.shouldPersist, true);
  assert.deepEqual(result.preferences.whisper, { language: 'fr', modelSize: 'small' });
  assert.equal(normalizeTranscriptionEnginePreferences(result.preferences, policy).shouldPersist, false);
});

test('a retired Whisper language stays saved but new work is Parakeet with auto-detect', () => {
  const { normalizeTranscriptionEnginePreferences, snapshotTranscriptionSelection, updateTranscriptionEnginePreferences } = requireHelpers();
  const result = normalizeTranscriptionEnginePreferences({ language: 'fa', modelSize: 'medium' }, policy);

  assert.equal(result.preferences.activeEngine, 'parakeet');
  assert.equal(result.preferences.whisper.language, 'fa');
  assert.equal(result.requiresChoice, true);
  assert.deepEqual(snapshotTranscriptionSelection(result.preferences), {
    engine: 'parakeet', language: 'auto',
  });

  const reloaded = normalizeTranscriptionEnginePreferences(result.preferences, policy);
  assert.equal(reloaded.preferences.whisper.language, 'fa');
  assert.equal(reloaded.requiresChoice, true);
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
  const migrated = normalizeTranscriptionEnginePreferences(source, policy);
  const updated = updateTranscriptionEnginePreferences(migrated.preferences, {
    whisper: { language: 'ja', modelSize: 'medium' },
  });

  assert.equal(migrated.shouldPersist, false);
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

test('ordinary retry has no Settings payload; Whisper retry carries an explicit new selection', () => {
  const { buildOrdinaryRetryOptions, buildWhisperRetryOptions } = requireHelpers();

  assert.deepEqual(buildOrdinaryRetryOptions('meeting-1', {
    activeEngine: 'parakeet', whisper: { language: 'fr', modelSize: 'medium' },
  }), { meetingId: 'meeting-1' });
  assert.deepEqual(buildWhisperRetryOptions('meeting-1', {
    language: 'ja', modelSize: 'medium',
  }), {
    meetingId: 'meeting-1',
    transcriptionSelection: { engine: 'whisper', language: 'ja', modelSize: 'medium' },
  });
});

test('setup cancellation targets only its operation ID', () => {
  const { buildSetupCancellationOptions } = requireHelpers();
  assert.deepEqual(buildSetupCancellationOptions('operation-7'), { operationId: 'operation-7' });
});

test('Parakeet settings view covers all documented setup and removal states', () => {
  const { buildParakeetSettingsView } = requireHelpers();
  const states = [
    [{ status: 'checking' }, 'checking', []],
    [{ status: 'unsupported', message: 'Requires Apple Silicon macOS 14 or newer.' }, 'unsupported', []],
    [{ status: 'device-unavailable', installed: true }, 'device-unavailable', ['recheck', 'repair', 'remove']],
    [{ status: 'not-installed', downloadBytes: 1234 }, 'not-installed', ['setup']],
    [{ status: 'ready' }, 'ready', ['use-parakeet', 'validate', 'repair', 'remove']],
    [{ status: 'repair-required', message: 'A pinned runtime file is missing.' }, 'repair-required', ['repair', 'remove']],
  ];

  for (const [status, expectedState, expectedActions] of states) {
    const view = buildParakeetSettingsView({ status, activeEngine: 'whisper' });
    assert.equal(view.state, expectedState);
    for (const action of expectedActions) {
      assert.ok(view.actions.includes(action), `${expectedState} should offer ${action}`);
    }
  }

  const checking = buildParakeetSettingsView({ status: { status: 'checking' } });
  assert.match(checking.statusText, /Checking Parakeet/);
  assert.equal(buildParakeetSettingsView({
    status: { status: 'checking' }, activeEngine: 'parakeet',
  }).activeUnavailable, false);
  const unsupported = buildParakeetSettingsView({ status: states[1][0] });
  assert.match(unsupported.statusText, /Apple Silicon macOS 14/);
  const notInstalled = buildParakeetSettingsView({ status: states[3][0] });
  assert.equal(notInstalled.downloadBytes, 1234);
});

test('download, verification, validation wait, validation, and removal expose the right progress actions', () => {
  const { buildParakeetSettingsView } = requireHelpers();
  const cases = [
    [{ phase: 'downloading' }, 'downloading', null, 'Downloading Parakeet v3 model and runtime…'],
    [{ phase: 'downloading', downloadedBytes: 0, totalBytes: 100 }, 'downloading', 0, '0 B of 100 B downloaded (0%)'],
    [{ phase: 'downloading', downloadedBytes: 25, totalBytes: 100 }, 'downloading', 25, '25 B of 100 B downloaded (25%)'],
    [{ phase: 'verifying', downloadedBytes: 100, totalBytes: 100 }, 'verifying', null, null],
    [{ phase: 'waiting-for-validation' }, 'waiting-for-validation', null, null],
    [{ phase: 'validating' }, 'validating', null, null],
  ];

  for (const [progress, state, percent, expectedText] of cases) {
    const view = buildParakeetSettingsView({
      status: { status: 'not-installed' },
      activeEngine: 'whisper',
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
    status: { status: 'ready' }, activeEngine: 'whisper', operation: 'validate',
  });
  assert.equal(validating.state, 'validating');
  assert.ok(validating.actions.includes('cancel'));

  const removing = buildParakeetSettingsView({
    status: { status: 'ready' }, activeEngine: 'parakeet', operation: 'remove',
  });
  assert.equal(removing.state, 'removing');
  assert.deepEqual(removing.actions, []);
});

test('install does not activate Parakeet and removal leaves it selected until Use Whisper is explicit', () => {
  const { buildParakeetSettingsView } = requireHelpers();
  const preferences = {
    schemaVersion: 1,
    activeEngine: 'whisper',
    whisper: { language: 'en', modelSize: 'small' },
  };
  const afterInstall = buildParakeetSettingsView({
    status: { status: 'ready' }, activeEngine: preferences.activeEngine,
  });
  assert.equal(afterInstall.activeEngine, 'whisper');
  assert.ok(afterInstall.actions.includes('use-parakeet'));
  assert.equal(preferences.activeEngine, 'whisper');

  const afterRemoval = buildParakeetSettingsView({
    status: { status: 'not-installed' }, activeEngine: 'parakeet',
  });
  assert.equal(afterRemoval.activeEngine, 'parakeet');
  assert.equal(afterRemoval.activeUnavailable, true);
  assert.ok(!afterRemoval.actions.includes('use-whisper'), 'Whisper cannot be selected (H-1)');
  assert.ok(!afterRemoval.actions.includes('use-parakeet'));
});

test('ready activation is explicit and device-unavailable Parakeet keeps recovery without a Whisper switch', () => {
  const { buildParakeetSettingsView } = requireHelpers();
  const ready = buildParakeetSettingsView({
    status: { status: 'ready' }, activeEngine: 'whisper',
  });
  assert.ok(ready.actions.includes('use-parakeet'));
  assert.equal(ready.activeEngine, 'whisper');

  const unavailable = buildParakeetSettingsView({
    status: { status: 'device-unavailable', installed: true }, activeEngine: 'parakeet',
  });
  assert.equal(unavailable.activeEngine, 'parakeet');
  assert.equal(unavailable.activeUnavailable, true);
  assert.ok(!unavailable.actions.includes('use-whisper'));
  assert.ok(unavailable.actions.includes('recheck'));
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
  assert.equal(cpuReady.statusText, 'Ready (CPU int8). Auto-detects 25 European languages.');
  assert.equal(cpuReady.legacyV2Installed, true);
  assert.match(cpuReady.legacyV2Notice, /Legacy Parakeet v2 files/);

  const directRepair = buildParakeetSettingsView({ status: { status: 'repair-required' } });
  assert.equal(directRepair.runtimeBundled, false);
  assert.equal(directRepair.statusText, 'Parakeet files are missing or damaged. Run Repair to reinstall them.');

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
    assert.equal(repair.statusText, 'Parakeet model files are missing or damaged. Run Repair to re-download the model.');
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
  assert.equal(downloading.progressText, '142 MB / 480 MB · 12.4 MB/s · 27s left (30%)');
  assert.match(downloading.setupClarityText, /no cloud upload/i);
  assert.match(downloading.setupClarityText, /prior Ready install/i);

  const notInstalled = buildParakeetSettingsView({
    status: { status: 'not-installed', downloadBytes: 480 * MB, requiredFreeBytes: 960 * MB },
  });
  assert.match(notInstalled.setupClarityText, /free disk space/i);
  assert.match(notInstalled.setupClarityText, /cancel or retry/i);

  const consentDirect = getParakeetDownloadConsentMessage({
    status: { downloadBytes: 480 * MB, requiredFreeBytes: 960 * MB },
    runtimeBundled: false,
  });
  assert.match(consentDirect, /Model and runtime download:/);
  assert.match(consentDirect, /Free disk space needed:/);
  assert.match(consentDirect, /no account or cloud upload/i);
  assert.match(consentDirect, /prior Ready install remain untouched/i);

  const consentStore = getParakeetDownloadConsentMessage({
    status: { downloadBytes: 480 * MB },
    runtimeBundled: true,
  });
  assert.match(consentStore, /runtime included with app/i);
});


test('normalizeTranscriptionEnginePreferences and updateTranscriptionEnginePreferences preserve parakeet adapter selection', () => {
  const normalized = helpers.normalizeTranscriptionEnginePreferences({
    schemaVersion: 1,
    activeEngine: 'parakeet',
    whisper: { language: 'en', modelSize: 'small' },
    parakeet: { adapterId: 'parakeet-onnx-win-cpu-v1', device: 'cpu' },
  }, policy);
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
  assert.deepEqual(snapshot, {
    engine: 'parakeet',
    language: 'auto',
    adapterId: 'parakeet-onnx-win-cpu-v1',
    device: 'cpu',
  });
});
