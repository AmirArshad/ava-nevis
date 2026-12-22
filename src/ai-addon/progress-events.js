'use strict';

const { spawn } = require('child_process');
const os = require('os');
const { redactSensitiveText, SENSITIVE_PROGRESS_KEY_SET } = require('../ai-progress-sanitizer');
const { redactHostPathsInDiagnosticText } = require('../main/storage/export-plan');

const AI_ADDON_PROGRESS_CHANNEL = 'ai-addon-progress';

const AI_ADDON_CANCEL_CODE = 'AI_ADDON_SETUP_CANCELLED';

// File errors quote full paths, and so the user name. The home folder goes first,
// because the patterns stop at a space in it.
function hideLocalPaths(text, privateRoots = []) {
  return redactHostPathsInDiagnosticText(text, { privateRoots: [...privateRoots, os.homedir()], caseInsensitive: true })
    .replace(/(?<=['"])\[path\][\\/][^'"]*|\[path\][\\/][^\s"'<>|]*/g, '[path]');
}

function sanitizeProgressMessage(message) {
  return hideLocalPaths(redactSensitiveText(message))
    .slice(0, 300);
}

function createAiAddonProgressEvent(input = {}) {
  const event = {
    feature: input.feature === 'summary' ? 'summary' : 'diarization',
    phase: String(input.phase || 'status').replace(/[^A-Za-z0-9._-]+/g, '-').slice(0, 80),
    message: sanitizeProgressMessage(input.message),
  };

  if (Number.isFinite(input.percent)) {
    event.percent = Math.max(0, Math.min(100, Number(input.percent)));
  }
  if (typeof input.modelId === 'string' && input.modelId.trim()) {
    event.modelId = input.modelId.trim();
  }
  if (typeof input.status === 'string' && input.status.trim()) {
    event.status = input.status.trim();
  }
  if (Number.isFinite(input.downloadedBytes) && input.downloadedBytes >= 0) {
    event.downloadedBytes = Math.floor(input.downloadedBytes);
  }
  if (Number.isFinite(input.totalBytes) && input.totalBytes > 0) {
    event.totalBytes = Math.floor(input.totalBytes);
  }
  if (event.totalBytes && event.downloadedBytes > event.totalBytes) {
    event.downloadedBytes = event.totalBytes;
  }
  if (Number.isFinite(input.speedBytesPerSec) && input.speedBytesPerSec >= 0) {
    event.speedBytesPerSec = Math.round(Number(input.speedBytesPerSec));
  }
  if (Number.isFinite(input.etaSeconds) && input.etaSeconds >= 0) {
    event.etaSeconds = Math.round(Number(input.etaSeconds));
  }

  for (const key of Object.keys(input)) {
    if (SENSITIVE_PROGRESS_KEY_SET.has(key)) {
      delete event[key];
    }
  }

  return event;
}

function emitSafeProgress(emitProgress, payload) {
  if (typeof emitProgress === 'function') {
    emitProgress(createAiAddonProgressEvent(payload));
  }
}

function clampPercent(value) {
  return Math.max(0, Math.min(100, Number(value) || 0));
}

function clampBytes(value, maxValue) {
  const bytes = Math.max(0, Math.floor(Number(value) || 0));
  const maxBytes = Math.max(0, Math.floor(Number(maxValue) || 0));
  return maxBytes > 0 ? Math.min(bytes, maxBytes) : bytes;
}

function createTransferSpeedTracker({
  now = () => Date.now(),
  alpha = 0.25,
  minSampleMs = 150,
  initialBytes = 0,
} = {}) {
  const smoothingAlpha = Number.isFinite(alpha) && alpha > 0 && alpha <= 1 ? alpha : 0.25;
  const sampleWindowMs = Number.isFinite(minSampleMs) && minSampleMs > 0 ? minSampleMs : 150;
  let baselineBytes = Math.max(0, Math.floor(Number(initialBytes) || 0));
  let lastSampleBytes = baselineBytes;
  let lastSampleMs = null;
  let smoothedBytesPerSec = null;

  const computeSnapshot = (currentBytes, totalBytes) => {
    const speedBytesPerSec = smoothedBytesPerSec !== null && Number.isFinite(smoothedBytesPerSec) && smoothedBytesPerSec > 0
      ? Math.round(smoothedBytesPerSec)
      : null;
    let etaSeconds = null;
    if (speedBytesPerSec && Number.isFinite(totalBytes) && totalBytes > 0) {
      const remainingBytes = Math.max(0, Math.floor(Number(totalBytes)) - currentBytes);
      etaSeconds = remainingBytes === 0 ? 0 : Math.max(1, Math.ceil(remainingBytes / speedBytesPerSec));
    }
    return { speedBytesPerSec, etaSeconds };
  };

  return {
    reset(newInitialBytes = 0, timestampMs = now()) {
      baselineBytes = Math.max(0, Math.floor(Number(newInitialBytes) || 0));
      lastSampleBytes = baselineBytes;
      lastSampleMs = Number.isFinite(timestampMs) ? timestampMs : now();
      smoothedBytesPerSec = null;
    },
    update(downloadedBytes, totalBytes = 0, timestampMs = now()) {
      const currentBytes = Math.max(0, Math.floor(Number(downloadedBytes) || 0));
      const ts = Number.isFinite(timestampMs) ? timestampMs : now();
      if (lastSampleMs === null) {
        lastSampleMs = ts;
        lastSampleBytes = Math.max(baselineBytes, currentBytes);
        return { speedBytesPerSec: null, etaSeconds: null };
      }
      if (currentBytes < lastSampleBytes) {
        // Rollback (e.g., Range 200 restart): reset baseline cleanly.
        baselineBytes = currentBytes;
        lastSampleBytes = currentBytes;
        lastSampleMs = ts;
        smoothedBytesPerSec = null;
        return { speedBytesPerSec: null, etaSeconds: null };
      }
      const deltaMs = ts - lastSampleMs;
      const deltaBytes = currentBytes - lastSampleBytes;
      if (deltaMs >= sampleWindowMs && deltaBytes > 0) {
        const instantBytesPerSec = (deltaBytes * 1000) / deltaMs;
        smoothedBytesPerSec = smoothedBytesPerSec === null
          ? instantBytesPerSec
          : (smoothingAlpha * instantBytesPerSec) + ((1 - smoothingAlpha) * smoothedBytesPerSec);
        lastSampleBytes = currentBytes;
        lastSampleMs = ts;
      }
      return computeSnapshot(currentBytes, totalBytes);
    },
    getSnapshot(downloadedBytes, totalBytes = 0) {
      const currentBytes = Math.max(0, Math.floor(Number(downloadedBytes) || 0));
      return computeSnapshot(currentBytes, totalBytes);
    },
  };
}

function formatBytesShort(bytes) {
  const value = Number(bytes);
  if (!Number.isFinite(value) || value < 0) {
    return '0 B';
  }
  if (value < 1024) {
    return `${Math.round(value)} B`;
  }
  const units = ['KB', 'MB', 'GB', 'TB'];
  let scaled = value / 1024;
  let unitIndex = 0;
  while (scaled >= 1024 && unitIndex < units.length - 1) {
    scaled /= 1024;
    unitIndex += 1;
  }
  const decimals = scaled >= 100 ? 0 : (scaled >= 10 ? 1 : 2);
  return `${scaled.toFixed(decimals)} ${units[unitIndex]}`;
}

function formatDurationShort(seconds) {
  const value = Number(seconds);
  if (!Number.isFinite(value) || value < 0) {
    return '';
  }
  const totalSeconds = Math.round(value);
  if (totalSeconds < 1) {
    return '<1s';
  }
  if (totalSeconds < 60) {
    return `${totalSeconds}s`;
  }
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const secs = totalSeconds % 60;
  if (hours > 0) {
    return `${hours}h ${String(minutes).padStart(2, '0')}m`;
  }
  return secs > 0 ? `${minutes}m ${secs}s` : `${minutes}m`;
}

function formatTransferProgress({ downloadedBytes, totalBytes, speedBytesPerSec, etaSeconds } = {}) {
  const parts = [];
  const hasDownloaded = Number.isFinite(downloadedBytes) && downloadedBytes >= 0;
  const hasTotal = Number.isFinite(totalBytes) && totalBytes > 0;
  if (hasDownloaded && hasTotal) {
    parts.push(`${formatBytesShort(downloadedBytes)} / ${formatBytesShort(totalBytes)}`);
  } else if (hasDownloaded) {
    parts.push(formatBytesShort(downloadedBytes));
  }
  if (Number.isFinite(speedBytesPerSec) && speedBytesPerSec > 0) {
    parts.push(`${formatBytesShort(speedBytesPerSec)}/s`);
  }
  if (Number.isFinite(etaSeconds) && etaSeconds > 0) {
    const duration = formatDurationShort(etaSeconds);
    if (duration) {
      parts.push(`${duration} left`);
    }
  }
  return parts.join(' · ');
}

function createAiAddonCancelError(message = 'AI add-on setup was cancelled.') {
  const error = new Error(message);
  error.name = 'AbortError';
  error.code = AI_ADDON_CANCEL_CODE;
  return error;
}

function forceKillChildProcess(child) {
  if (!child || child.exitCode !== null || child.signalCode) {
    return;
  }
  try {
    if (process.platform === 'win32' && child.pid) {
      spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }).on('error', () => {});
      return;
    }
    child.kill('SIGTERM');
    setTimeout(() => {
      try {
        if (child.exitCode === null && !child.signalCode) {
          child.kill('SIGKILL');
        }
      } catch (killError) {
        // Best effort cleanup only.
      }
    }, 2000).unref?.();
  } catch (killError) {
    // Best effort cleanup only.
  }
}

function isAiAddonCancelError(error) {
  return Boolean(error && (error.code === AI_ADDON_CANCEL_CODE || error.name === 'AbortError'));
}

function throwIfAiAddonCanceled(cancelSignal, message) {
  if (cancelSignal && cancelSignal.aborted) {
    throw createAiAddonCancelError(message);
  }
}

function onAiAddonCancel(cancelSignal, callback) {
  if (!cancelSignal || typeof cancelSignal.addEventListener !== 'function') {
    return () => {};
  }

  const handleAbort = () => callback(createAiAddonCancelError());
  cancelSignal.addEventListener('abort', handleAbort, { once: true });
  return () => cancelSignal.removeEventListener('abort', handleAbort);
}

module.exports = {
  AI_ADDON_PROGRESS_CHANNEL,
  AI_ADDON_CANCEL_CODE,
  createAiAddonProgressEvent,
  isAiAddonCancelError,
  // Private helpers used by setup flows / other ai-addon modules
  hideLocalPaths,
  emitSafeProgress,
  clampPercent,
  clampBytes,
  createTransferSpeedTracker,
  formatBytesShort,
  formatDurationShort,
  formatTransferProgress,
  createAiAddonCancelError,
  forceKillChildProcess,
  throwIfAiAddonCanceled,
  onAiAddonCancel,
};
