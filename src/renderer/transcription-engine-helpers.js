(function attachTranscriptionEngineHelpers(root) {
  const helpers = buildTranscriptionEngineHelpers();

  if (typeof module === 'object' && module.exports) {
    module.exports = helpers;
  }
  root.transcriptionEngineHelpers = helpers;

  function buildTranscriptionEngineHelpers() {
    'use strict';

    const ENGINE_NAMES = Object.freeze(['whisper', 'parakeet']);
    const ACTIVE_SETUP_STATES = new Set([
      'downloading',
      'verifying',
      'waiting-for-validation',
      'validating',
    ]);

    function sanitizeParakeetPreference(value) {
      if (!value || typeof value !== 'object') return null;
      const adapterId = typeof value.adapterId === 'string' && value.adapterId.trim()
        ? value.adapterId.trim()
        : '';
      const device = typeof value.device === 'string' && value.device.trim()
        ? value.device.trim().toLowerCase()
        : '';
      if (!adapterId && !device) return null;
      return {
        ...(adapterId ? { adapterId } : {}),
        ...(device ? { device } : {}),
      };
    }

    function normalizeTranscriptionEnginePreferences(savedSettings = {}, policy = null) {
      const settings = savedSettings && typeof savedSettings === 'object' ? savedSettings : {};
      const migrated = policy && typeof policy.migrateEnginePreferences === 'function'
        ? policy.migrateEnginePreferences(settings)
        : fallbackMigration(settings);
      const whisperSource = settings.whisper && typeof settings.whisper === 'object'
        ? settings.whisper
        : settings;
      const rawLanguage = String(whisperSource.language == null ? '' : whisperSource.language)
        .trim()
        .toLowerCase();
      const normalizedParakeet = sanitizeParakeetPreference(settings.parakeet);
      const preferences = {
        schemaVersion: 1,
        activeEngine: ENGINE_NAMES.includes(migrated.activeEngine) ? migrated.activeEngine : 'whisper',
        whisper: {
          // Keep a retired value durable so policy can keep requiring a choice
          // after restart instead of treating an empty saved value as a fresh default.
          language: migrated.requiresChoice && rawLanguage
            ? rawLanguage
            : (migrated.whisper?.language == null ? 'en' : migrated.whisper.language),
          modelSize: migrated.whisper?.modelSize == null ? 'small' : migrated.whisper.modelSize,
        },
        ...(normalizedParakeet ? { parakeet: normalizedParakeet } : {}),
      };
      const alreadyVersioned = Number(settings.schemaVersion) === 1
        && settings.whisper
        && typeof settings.whisper === 'object';
      const shouldPersist = !alreadyVersioned
        || Boolean(migrated.whisperMigrated)
        || !ENGINE_NAMES.includes(settings.activeEngine)
        || settings.whisper.language !== preferences.whisper.language
        || settings.whisper.modelSize !== preferences.whisper.modelSize;

      return {
        preferences,
        shouldPersist,
        requiresChoice: Boolean(migrated.requiresChoice),
        normalizedLarge: Boolean(migrated.normalizedLarge),
        whisperMigrated: Boolean(migrated.whisperMigrated),
      };
    }

    function fallbackMigration(settings) {
      const versioned = Number(settings.schemaVersion) === 1
        && settings.whisper && typeof settings.whisper === 'object';
      const source = versioned ? settings.whisper : settings;
      const rawModel = String(source.modelSize || source.model || '').trim().toLowerCase();
      const modelSize = rawModel === 'medium' ? 'medium' : 'small';
      return {
        activeEngine: versioned && settings.activeEngine === 'parakeet' ? 'parakeet' : 'whisper',
        whisper: {
          language: String(source.language || 'en').trim().toLowerCase(),
          modelSize,
        },
        requiresChoice: false,
        normalizedLarge: false,
        whisperMigrated: Boolean(rawModel && rawModel !== modelSize),
      };
    }

    function updateTranscriptionEnginePreferences(current = {}, updates = {}) {
      const activeEngine = ENGINE_NAMES.includes(updates.activeEngine)
        ? updates.activeEngine
        : (ENGINE_NAMES.includes(current.activeEngine) ? current.activeEngine : 'whisper');
      const currentWhisper = current.whisper && typeof current.whisper === 'object'
        ? current.whisper
        : {};
      const updateWhisper = updates.whisper && typeof updates.whisper === 'object'
        ? updates.whisper
        : {};
      const nextParakeet = Object.prototype.hasOwnProperty.call(updates, 'parakeet')
        ? sanitizeParakeetPreference(updates.parakeet)
        : sanitizeParakeetPreference(current.parakeet);
      return {
        schemaVersion: 1,
        activeEngine,
        whisper: {
          language: updateWhisper.language == null
            ? (currentWhisper.language == null ? 'en' : String(currentWhisper.language))
            : String(updateWhisper.language),
          modelSize: updateWhisper.modelSize == null
            ? (currentWhisper.modelSize == null ? 'small' : String(currentWhisper.modelSize))
            : String(updateWhisper.modelSize),
        },
        ...(nextParakeet ? { parakeet: nextParakeet } : {}),
      };
    }

    function snapshotTranscriptionSelection(preferences = {}) {
      const activeEngine = ENGINE_NAMES.includes(preferences.activeEngine)
        ? preferences.activeEngine
        : 'whisper';
      if (activeEngine === 'parakeet') {
        const parakeet = preferences.parakeet && typeof preferences.parakeet === 'object'
          ? preferences.parakeet
          : {};
        return {
          engine: 'parakeet',
          language: 'auto',
          ...(parakeet.adapterId ? { adapterId: String(parakeet.adapterId) } : {}),
          ...(parakeet.device ? { device: String(parakeet.device) } : {}),
        };
      }
      const whisper = preferences.whisper && typeof preferences.whisper === 'object'
        ? preferences.whisper
        : {};
      return {
        engine: 'whisper',
        language: String(whisper.language == null ? 'en' : whisper.language),
        modelSize: String(whisper.modelSize == null ? 'small' : whisper.modelSize),
      };
    }

    function buildOrdinaryRetryOptions(meetingId) {
      return { meetingId: String(meetingId || '').trim() };
    }

    function buildWhisperRetryOptions(meetingId, selection = {}) {
      return {
        meetingId: String(meetingId || '').trim(),
        transcriptionSelection: {
          engine: 'whisper',
          language: String(selection.language || ''),
          modelSize: String(selection.modelSize || ''),
        },
      };
    }

    function buildSetupCancellationOptions(operationId) {
      return { operationId: operationId || null };
    }

    function buildParakeetGpuGuidance({
      platform = '',
      arch = '',
      isStoreBuild = false,
      gpuInfo = null,
      cudaInfo = null,
      systemCuda = null,
    } = {}) {
      let gpuStatus = root.gpuStatusHelpers || null;
      if (!gpuStatus && typeof require === 'function') {
        try {
          gpuStatus = require('./gpu-status-helpers');
        } catch (_error) {
          gpuStatus = null;
        }
      }
      if (!gpuStatus || typeof gpuStatus.buildBackendGpuGuidance !== 'function') {
        return null;
      }
      return gpuStatus.buildBackendGpuGuidance({
        backend: 'parakeet',
        platform,
        arch,
        isStoreBuild,
        gpuInfo,
        cudaInfo,
        systemCuda,
      });
    }

    function buildParakeetSettingsView({
      status = null,
      activeEngine = 'whisper',
      operation = null,
      progress = null,
      error = null,
      formatBytes = formatBytesFallback,
      isStoreBuild = false,
      platform = '',
      arch = '',
      gpuInfo = null,
      cudaInfo = null,
      systemCuda = null,
    } = {}) {
      const sourceStatus = status && typeof status === 'object' ? status : {};
      const runtimeBundled = Boolean(
        isStoreBuild === true
        || sourceStatus.bundledRuntime === true
        || sourceStatus.runtimeBundled === true,
      );
      const currentEngine = ENGINE_NAMES.includes(activeEngine) ? activeEngine : 'whisper';
      const phase = String(progress && progress.phase || '').toLowerCase();
      let state = String(sourceStatus.status || 'checking').toLowerCase();

      if (operation === 'remove' || operation === 'removing') {
        state = 'removing';
      } else if (operation === 'validate' || operation === 'validating') {
        state = 'validating';
      } else if (ACTIVE_SETUP_STATES.has(phase)) {
        state = phase;
      } else if ((operation === 'install' || operation === 'repair') && !phase) {
        state = 'downloading';
      }

      const isCpuMode = sourceStatus.device === 'cpu';
      const labels = {
        checking: 'Checking',
        unsupported: 'Unsupported',
        'device-unavailable': isCpuMode ? 'CPU unavailable' : 'GPU unavailable',
        'not-installed': 'Not set up',
        downloading: 'Downloading',
        verifying: 'Verifying',
        'waiting-for-validation': 'Waiting for AI work',
        validating: isCpuMode ? 'Testing CPU' : 'Testing GPU',
        ready: 'Ready',
        'repair-required': 'Repair required',
        removing: 'Removing',
      };
      const readyModeLabel = sourceStatus.device === 'cpu'
        ? 'Ready (CPU int8). Auto-detects 25 European languages.'
        : (sourceStatus.device === 'metal'
          ? 'Ready (Apple Silicon). Auto-detects 25 European languages.'
          : (sourceStatus.device === 'cuda'
            ? 'Ready (CUDA). Auto-detects 25 European languages.'
            : 'Ready. Auto-detects 25 European languages.'));
      const statusTexts = {
        checking: 'Checking Parakeet…',
        unsupported: sourceStatus.message || 'Parakeet is not supported on this system.',
        'device-unavailable': isCpuMode
          ? 'CPU runtime unavailable. Recheck or repair Parakeet to use it.'
          : 'Compatible GPU not found. Recheck or repair Parakeet to use it.',
        'not-installed': runtimeBundled
          ? 'Download the Parakeet v3 model to use it on this device.'
          : (isCpuMode
            ? 'Download the Parakeet v3 CPU (int8) model and runtime to use it on this device.'
            : 'Download the Parakeet v3 model and runtime to use it on this device.'),
        downloading: runtimeBundled
          ? 'Downloading Parakeet v3 model…'
          : 'Downloading Parakeet v3 model and runtime…',
        verifying: 'Verifying downloaded files…',
        'waiting-for-validation': 'Waiting for current transcription or AI work to finish…',
        validating: isCpuMode
          ? 'Testing Parakeet v3 on your CPU…'
          : 'Testing Parakeet v3 on your GPU…',
        ready: readyModeLabel,
        'repair-required': sourceStatus.message || (runtimeBundled
          ? 'Parakeet model files are missing or damaged. Run Repair to re-download the model.'
          : 'Parakeet files are missing or damaged. Run Repair to reinstall them.'),
        removing: 'Removing Parakeet…',
      };
      if (!Object.hasOwn(statusTexts, state)) {
        state = 'unknown';
      }

      const actions = [];
      if (state === 'device-unavailable') {
        actions.push('recheck');
        if (sourceStatus.installed) actions.push('repair', 'remove');
      } else if (state === 'not-installed') {
        actions.push('setup');
      } else if (ACTIVE_SETUP_STATES.has(state)) {
        actions.push('cancel');
      } else if (state === 'ready') {
        if (currentEngine !== 'parakeet') actions.push('use-parakeet');
        actions.push('validate', 'repair', 'remove');
      } else if (state === 'repair-required') {
        actions.push('repair', 'remove');
      } else if (state === 'unknown') {
        actions.push('recheck');
      }
      if (currentEngine === 'parakeet' && state !== 'removing' && !actions.includes('use-whisper')) {
        actions.push('use-whisper');
      }

      const downloadedBytes = Number(progress && progress.downloadedBytes);
      const totalBytes = Number(progress && progress.totalBytes);
      const hasDownloaded = progress && progress.downloadedBytes != null && progress.downloadedBytes !== ''
        && Number.isFinite(downloadedBytes) && downloadedBytes >= 0;
      const hasTotal = progress && progress.totalBytes != null && progress.totalBytes !== ''
        && Number.isFinite(totalBytes) && totalBytes > 0;
      const hasDownloadProgress = state === 'downloading'
        && hasDownloaded
        && hasTotal;
      const explicitPercent = progress && progress.percent != null && progress.percent !== ''
        && Number.isFinite(Number(progress.percent))
        ? Math.max(0, Math.min(100, Math.round(Number(progress.percent))))
        : null;
      const progressPercent = hasDownloadProgress
        ? Math.max(0, Math.min(100, Math.round((downloadedBytes / totalBytes) * 100)))
        : (state === 'downloading' ? explicitPercent : null);
      const speedBytesPerSec = Number(progress && progress.speedBytesPerSec);
      const etaSeconds = Number(progress && progress.etaSeconds);
      const hasSpeed = progress && progress.speedBytesPerSec != null && progress.speedBytesPerSec !== ''
        && Number.isFinite(speedBytesPerSec) && speedBytesPerSec > 0;
      const hasEta = progress && progress.etaSeconds != null && progress.etaSeconds !== ''
        && Number.isFinite(etaSeconds) && etaSeconds >= 0;
      let progressText = statusTexts[state] || 'Could not check Parakeet. Recheck its status.';
      if (state === 'downloading' && (hasSpeed || hasEta || (hasDownloaded && !hasTotal))) {
        const stats = formatParakeetTransferStats({
          downloadedBytes: hasDownloaded ? downloadedBytes : null,
          totalBytes: hasTotal ? totalBytes : null,
          speedBytesPerSec: hasSpeed ? speedBytesPerSec : null,
          etaSeconds: hasEta ? etaSeconds : null,
        });
        if (stats) {
          progressText = progressPercent != null ? `${stats} (${progressPercent}%)` : stats;
        }
      } else if (hasDownloadProgress) {
        progressText = `${formatBytes(downloadedBytes)} of ${formatBytes(totalBytes)} downloaded (${progressPercent}%)`;
      }
      const activeUnavailable = currentEngine === 'parakeet'
        && state !== 'ready'
        && state !== 'checking';
      const setupClarityText = buildParakeetSetupClarityText({
        state,
        status: sourceStatus,
        runtimeBundled,
        formatBytes,
      });

      const legacyV2Installed = Boolean(sourceStatus.legacyV2Installed);
      const legacyV2Bytes = Number.isFinite(Number(sourceStatus.legacyV2Bytes))
        ? Math.max(0, Number(sourceStatus.legacyV2Bytes))
        : 0;
      const legacyV2Notice = legacyV2Installed
        ? `Legacy Parakeet v2 files (${formatBytes(legacyV2Bytes)}) are still on disk and will be cleaned up automatically after upgrading to Parakeet v3 or removing Parakeet.`
        : '';

      const gpuGuidance = (platform && (state === 'device-unavailable' || state === 'unsupported'))
        ? buildParakeetGpuGuidance({
          platform,
          arch,
          isStoreBuild,
          gpuInfo,
          cudaInfo,
          systemCuda,
        })
        : null;

      return {
        state,
        statusLabel: labels[state] || 'Unavailable',
        statusText: error && state === 'unknown'
          ? String(error.message || error)
          : (statusTexts[state] || 'Could not check Parakeet. Recheck its status.'),
        progressText,
        progressPercent,
        downloadBytes: Number.isFinite(Number(sourceStatus.downloadBytes))
          ? Number(sourceStatus.downloadBytes)
          : null,
        requiredFreeBytes: resolveParakeetRequiredFreeBytes(sourceStatus),
        setupClarityText,
        runtimeBundled,
        activeEngine: currentEngine,
        activeUnavailable,
        legacyV2Installed,
        legacyV2Bytes,
        legacyV2Notice,
        gpuGuidance,
        actions,
      };
    }

    function resolveParakeetRequiredFreeBytes(status = {}) {
      const candidate = status && (status.requiredFreeBytes ?? status.peakFreeBytes ?? status.diskSpaceBytes);
      if (candidate == null || candidate === '') return null;
      const num = Number(candidate);
      return Number.isFinite(num) && num > 0 ? num : null;
    }

    function formatParakeetTransferStats(stats) {
      if (root.aiAddonUiHelpers && typeof root.aiAddonUiHelpers.formatTransferStats === 'function') {
        return root.aiAddonUiHelpers.formatTransferStats(stats);
      }
      const downloaded = Number(stats && stats.downloadedBytes);
      const total = Number(stats && stats.totalBytes);
      const hasDownloaded = stats && stats.downloadedBytes != null && Number.isFinite(downloaded) && downloaded >= 0;
      const hasTotal = stats && stats.totalBytes != null && Number.isFinite(total) && total > 0;
      if (!hasDownloaded && !hasTotal) return '';
      const fmtCompact = (value) => {
        const bytes = Math.max(0, Number(value) || 0);
        if (bytes < 1024) return `${Math.round(bytes)} B`;
        if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
        if (bytes < 1024 * 1024 * 1024) {
          const mb = bytes / (1024 * 1024);
          return mb < 10 ? `${mb.toFixed(1)} MB` : `${Math.round(mb)} MB`;
        }
        return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
      };
      const parts = [
        hasTotal ? `${fmtCompact(hasDownloaded ? downloaded : 0)} / ${fmtCompact(total)}` : fmtCompact(downloaded),
      ];
      const speed = Number(stats && stats.speedBytesPerSec);
      if (Number.isFinite(speed) && speed > 0) {
        if (speed < 1024) parts.push(`${Math.round(speed)} B/s`);
        else if (speed < 1024 * 1024) parts.push(`${Math.round(speed / 1024)} KB/s`);
        else if (speed < 1024 * 1024 * 1024) parts.push(`${(speed / (1024 * 1024)).toFixed(1)} MB/s`);
        else parts.push(`${(speed / (1024 * 1024 * 1024)).toFixed(2)} GB/s`);
      }
      const eta = Number(stats && stats.etaSeconds);
      if (hasTotal && stats && stats.etaSeconds != null && Number.isFinite(eta) && eta >= 0) {
        if (eta < 1) parts.push('< 1s left');
        else {
          const totalSec = Math.round(eta);
          const h = Math.floor(totalSec / 3600);
          const m = Math.floor((totalSec % 3600) / 60);
          const s = totalSec % 60;
          if (h > 0) parts.push(m > 0 ? `${h}h ${m}m left` : `${h}h left`);
          else if (m > 0) parts.push(s > 0 ? `${m}m ${s}s left` : `${m}m left`);
          else parts.push(`${s}s left`);
        }
      }
      return parts.join(' · ');
    }

    function buildParakeetSetupClarityText({
      state = 'checking',
      status = null,
      runtimeBundled = false,
      formatBytes = formatBytesFallback,
    } = {}) {
      const sourceStatus = status && typeof status === 'object' ? status : {};
      const requiredFreeBytes = resolveParakeetRequiredFreeBytes(sourceStatus);
      const diskNote = requiredFreeBytes != null
        ? `Requires about ${formatBytes(requiredFreeBytes)} free disk space. `
        : '';

      if (ACTIVE_SETUP_STATES.has(state)) {
        return 'Runs locally on this device — no cloud upload. Cancel stops setup and cleans up partial files without affecting saved recordings or any prior Ready install.';
      }
      if (state === 'not-installed' || state === 'repair-required') {
        const isCpuMode = sourceStatus.device === 'cpu';
        const scope = runtimeBundled
          ? 'model files'
          : (isCpuMode ? 'CPU (int8) model and runtime files' : 'model and runtime files');
        return `${diskNote}Downloads ${scope} to this device and runs locally with no cloud upload. You can cancel or retry at any time; saved recordings and any prior Ready install stay untouched.`;
      }
      if (state === 'ready') {
        return 'Runs locally on this device with no cloud upload. Existing recordings stay in History.';
      }
      return '';
    }

    function getParakeetDownloadConsentMessage({
      status = null,
      runtimeBundled = false,
      formatBytes = formatBytesFallback,
    } = {}) {
      const sourceStatus = status && typeof status === 'object' ? status : {};
      const downloadBytes = Number.isFinite(Number(sourceStatus.downloadBytes)) && Number(sourceStatus.downloadBytes) > 0
        ? Number(sourceStatus.downloadBytes)
        : null;
      const requiredFreeBytes = resolveParakeetRequiredFreeBytes(sourceStatus);
      const isCpuMode = sourceStatus.device === 'cpu';
      const lines = [
        runtimeBundled
          ? 'Download the Parakeet v3 model to this device?'
          : (isCpuMode
            ? 'Download the Parakeet v3 CPU (int8) model and runtime to this device?'
            : 'Download the Parakeet v3 model and runtime to this device?'),
        '',
      ];
      if (downloadBytes != null) {
        lines.push(
          runtimeBundled
            ? `Model download: ${formatBytes(downloadBytes)} (runtime included with app)`
            : `Model and runtime download: ${formatBytes(downloadBytes)}`,
        );
      }
      if (requiredFreeBytes != null) {
        lines.push(`Free disk space needed: ${formatBytes(requiredFreeBytes)}`);
      }
      if (sourceStatus.legacyV2Installed) {
        lines.push('Legacy Parakeet v2 model files will be cleaned up automatically after v3 is activated.');
      }
      lines.push('Auto-detects 25 European languages locally on this device — no account or cloud upload.');
      lines.push('You can cancel or retry at any time. Existing recordings and any prior Ready install remain untouched.');
      return lines.join('\n');
    }

    function formatBytesFallback(value) {
      const bytes = Math.max(0, Number(value) || 0);
      if (bytes < 1024) return `${bytes} B`;
      if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
      return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
    }

    return {
      ENGINE_NAMES,
      normalizeTranscriptionEnginePreferences,
      updateTranscriptionEnginePreferences,
      snapshotTranscriptionSelection,
      buildOrdinaryRetryOptions,
      buildWhisperRetryOptions,
      buildSetupCancellationOptions,
      buildParakeetGpuGuidance,
      buildParakeetSettingsView,
      buildParakeetSetupClarityText,
      getParakeetDownloadConsentMessage,
    };
  }
})(typeof globalThis !== 'undefined' ? globalThis : this);
