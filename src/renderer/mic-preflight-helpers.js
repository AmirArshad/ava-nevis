(function initMicPreflightHelpers(root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }

  root.micPreflightHelpers = factory();
}(typeof globalThis !== 'undefined' ? globalThis : this, function buildMicPreflightHelpers() {
  'use strict';

  const MIC_PREFLIGHT_STATES = Object.freeze({
    IDLE: 'idle',
    REQUESTING: 'requesting',
    LISTENING: 'listening',
    DETECTED: 'detected',
    SILENT: 'silent',
    ERROR: 'error',
  });

  const DEFAULT_MIN_SIGNAL_THRESHOLD = 0.015;
  const DEFAULT_MIN_ELAPSED_MS = 2500;
  const DEFAULT_MIN_ACTIVE_SAMPLES = 2;
  const DEFAULT_SAMPLE_INTERVAL_MS = 80;

  const PREFLIGHT_MESSAGES = Object.freeze({
    idle: '',
    requesting: 'Requesting microphone access…',
    listening: 'Listening… speak into your microphone',
    detected: 'Audio detected — your microphone is working',
    silent: 'No signal — check mute switch or selected mic',
    error: 'Could not access microphone.',
  });

  function isMicPreflightAvailable({
    captureMode = '',
    isRecording = false,
    isRecordingStopping = false,
    isRecordingCancelling = false,
  } = {}) {
    if (captureMode === 'desktop-only') {
      return false;
    }
    if (isRecording || isRecordingStopping || isRecordingCancelling) {
      return false;
    }
    return true;
  }

  function computeRmsLevel(samples) {
    if (!samples || typeof samples.length !== 'number' || samples.length === 0) {
      return 0;
    }
    const isByteBuffer = typeof Uint8Array !== 'undefined' && samples instanceof Uint8Array;
    let sumSquares = 0;
    const len = samples.length;
    for (let i = 0; i < len; i += 1) {
      const raw = samples[i];
      if (!Number.isFinite(raw)) {
        continue;
      }
      const normalized = isByteBuffer ? (raw - 128) / 128 : raw;
      sumSquares += normalized * normalized;
    }
    const rms = Math.sqrt(sumSquares / len);
    if (!Number.isFinite(rms) || rms <= 0) {
      return 0;
    }
    return Math.min(1, rms);
  }

  function classifyMicPreflightResult({
    peakLevel = 0,
    activeSampleCount = 0,
    elapsedMs = 0,
    minSignalThreshold = DEFAULT_MIN_SIGNAL_THRESHOLD,
    minElapsedMs = DEFAULT_MIN_ELAPSED_MS,
    minActiveSamples = DEFAULT_MIN_ACTIVE_SAMPLES,
  } = {}) {
    const peak = Number(peakLevel) || 0;
    const activeCount = Number(activeSampleCount) || 0;
    const elapsed = Number(elapsedMs) || 0;
    const threshold = Number.isFinite(Number(minSignalThreshold))
      ? Number(minSignalThreshold)
      : DEFAULT_MIN_SIGNAL_THRESHOLD;
    const minDuration = Number.isFinite(Number(minElapsedMs))
      ? Number(minElapsedMs)
      : DEFAULT_MIN_ELAPSED_MS;
    const requiredActiveSamples = Number.isFinite(Number(minActiveSamples))
      ? Math.max(1, Number(minActiveSamples))
      : DEFAULT_MIN_ACTIVE_SAMPLES;

    if (peak >= threshold && activeCount >= requiredActiveSamples) {
      return {
        state: MIC_PREFLIGHT_STATES.DETECTED,
        message: PREFLIGHT_MESSAGES.detected,
      };
    }
    if (elapsed >= minDuration) {
      return {
        state: MIC_PREFLIGHT_STATES.SILENT,
        message: PREFLIGHT_MESSAGES.silent,
      };
    }
    return {
      state: MIC_PREFLIGHT_STATES.LISTENING,
      message: PREFLIGHT_MESSAGES.listening,
    };
  }

  function normalizeDeviceLabel(label) {
    return String(label || '')
      .trim()
      .toLowerCase()
      .replace(/\s+/g, ' ');
  }

  // How the selected app microphone was mapped to a browser capture device:
  // - 'device': same browser deviceId as the selection
  // - 'label': unambiguous label match
  // - 'default': the selection itself is the system default (or nothing chosen)
  // - 'fallback': a specific mic was selected but could not be mapped, so the
  //   system default microphone is tested instead
  const MIC_PREFLIGHT_MATCH = Object.freeze({
    DEVICE: 'device',
    LABEL: 'label',
    DEFAULT: 'default',
    FALLBACK: 'fallback',
  });

  const FALLBACK_RESULT_MESSAGES = Object.freeze({
    detected: 'Audio detected from the system default microphone. Your selected mic could not be tested directly.',
    silent: 'No signal from the system default microphone. Your selected mic could not be tested directly.',
  });

  function resolveMicPreflightTarget({
    selectedMicId = '',
    selectedMicLabel = '',
    browserAudioInputs = [],
  } = {}) {
    const inputs = Array.isArray(browserAudioInputs)
      ? browserAudioInputs.filter((device) => (
        device
        && typeof device === 'object'
        && typeof device.deviceId === 'string'
        && device.deviceId.trim() !== ''
        && (!device.kind || device.kind === 'audioinput')
      ))
      : [];

    const trimmedId = String(selectedMicId || '').trim();
    const isGenericId = !trimmedId || trimmedId === 'default' || trimmedId === 'communications';

    // Only use a deviceId if it matches a real Web MediaDeviceInfo.deviceId.
    // Never pass Linux opaque PulseAudio/PipeWire IDs raw as an `exact` constraint.
    if (!isGenericId) {
      const exactIdMatch = inputs.find((device) => device.deviceId === trimmedId);
      if (exactIdMatch) {
        return {
          constraints: { audio: { deviceId: { ideal: exactIdMatch.deviceId } } },
          match: MIC_PREFLIGHT_MATCH.DEVICE,
        };
      }
    }

    const normalizedLabel = normalizeDeviceLabel(selectedMicLabel);
    if (normalizedLabel) {
      const exactLabelMatches = inputs.filter((device) => normalizeDeviceLabel(device.label) === normalizedLabel);
      if (exactLabelMatches.length === 1) {
        return {
          constraints: { audio: { deviceId: { ideal: exactLabelMatches[0].deviceId } } },
          match: MIC_PREFLIGHT_MATCH.LABEL,
        };
      }

      // A partial label match is only trusted when exactly one browser input
      // fits; a short label that prefixes several devices stays ambiguous.
      if (exactLabelMatches.length === 0) {
        const partialLabelMatches = inputs.filter((device) => {
          const candidate = normalizeDeviceLabel(device.label);
          return candidate && (candidate.includes(normalizedLabel) || normalizedLabel.includes(candidate));
        });
        if (partialLabelMatches.length === 1) {
          return {
            constraints: { audio: { deviceId: { ideal: partialLabelMatches[0].deviceId } } },
            match: MIC_PREFLIGHT_MATCH.LABEL,
          };
        }
      }
    }

    return {
      constraints: { audio: true },
      match: isGenericId ? MIC_PREFLIGHT_MATCH.DEFAULT : MIC_PREFLIGHT_MATCH.FALLBACK,
    };
  }

  function buildMicPreflightConstraints(options = {}) {
    return resolveMicPreflightTarget(options).constraints;
  }

  function formatMicPreflightError(error) {
    const name = String((error && error.name) || '').trim();
    if (name === 'NotAllowedError' || name === 'PermissionDeniedError') {
      return 'Microphone permission was denied. Allow microphone access and try again.';
    }
    if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
      return 'No microphone was found. Connect a microphone and try again.';
    }
    if (name === 'NotReadableError' || name === 'TrackStartError') {
      return 'Microphone is busy or unavailable. Close other apps using it and try again.';
    }
    const message = String((error && error.message) || '').trim();
    return message || PREFLIGHT_MESSAGES.error;
  }

  function stopStreamTracks(stream) {
    if (!stream || typeof stream.getTracks !== 'function') {
      return;
    }
    const tracks = stream.getTracks();
    if (!Array.isArray(tracks)) {
      return;
    }
    for (const track of tracks) {
      if (track && typeof track.stop === 'function') {
        try {
          track.stop();
        } catch (_err) {
          // Best-effort track release.
        }
      }
    }
  }

  function createMicPreflightController({
    getUserMedia,
    enumerateDevices = null,
    createAudioContext,
    setTimer = (fn, ms) => setTimeout(fn, ms),
    clearTimer = (id) => clearTimeout(id),
    onStateChange = null,
    now = () => Date.now(),
    sampleIntervalMs = DEFAULT_SAMPLE_INTERVAL_MS,
    minSignalThreshold = DEFAULT_MIN_SIGNAL_THRESHOLD,
    minElapsedMs = DEFAULT_MIN_ELAPSED_MS,
    minActiveSamples = DEFAULT_MIN_ACTIVE_SAMPLES,
  } = {}) {
    let runId = 0;
    let state = MIC_PREFLIGHT_STATES.IDLE;
    let level = 0;
    let peakLevel = 0;
    let activeSampleCount = 0;
    let message = PREFLIGHT_MESSAGES.idle;
    let error = null;
    let activeStream = null;
    let audioContext = null;
    let sourceNode = null;
    let analyserNode = null;
    let pollTimer = null;
    let startedAt = 0;
    let deviceMatch = null;

    function snapshot() {
      return {
        state,
        level,
        peakLevel,
        activeSampleCount,
        message,
        error,
        deviceMatch,
      };
    }

    function emit(next) {
      if (Object.prototype.hasOwnProperty.call(next, 'state')) state = next.state;
      if (Object.prototype.hasOwnProperty.call(next, 'level')) level = next.level;
      if (Object.prototype.hasOwnProperty.call(next, 'peakLevel')) peakLevel = next.peakLevel;
      if (Object.prototype.hasOwnProperty.call(next, 'activeSampleCount')) activeSampleCount = next.activeSampleCount;
      if (Object.prototype.hasOwnProperty.call(next, 'message')) message = next.message;
      if (Object.prototype.hasOwnProperty.call(next, 'error')) error = next.error;
      if (typeof onStateChange === 'function') {
        onStateChange(snapshot());
      }
    }

    function teardownResources() {
      if (pollTimer != null) {
        try {
          clearTimer(pollTimer);
        } catch (_err) {
          // Best-effort timer clear.
        }
        pollTimer = null;
      }
      if (sourceNode && typeof sourceNode.disconnect === 'function') {
        try { sourceNode.disconnect(); } catch (_err) { /* ignore */ }
      }
      if (analyserNode && typeof analyserNode.disconnect === 'function') {
        try { analyserNode.disconnect(); } catch (_err) { /* ignore */ }
      }
      sourceNode = null;
      analyserNode = null;

      if (activeStream) {
        stopStreamTracks(activeStream);
        activeStream = null;
      }

      if (audioContext) {
        const ctx = audioContext;
        audioContext = null;
        if (typeof ctx.close === 'function' && ctx.state !== 'closed') {
          try {
            return Promise.resolve(ctx.close()).catch(() => {});
          } catch (_err) {
            // Best-effort AudioContext close.
          }
        }
      }
      return Promise.resolve();
    }

    function stop({ nextState = MIC_PREFLIGHT_STATES.IDLE } = {}) {
      runId += 1;
      const teardownPromise = teardownResources();
      emit({
        state: nextState,
        level: 0,
        message: PREFLIGHT_MESSAGES[nextState] || '',
        error: null,
      });
      return teardownPromise;
    }

    function sampleAnalyser(currentRunId) {
      if (currentRunId !== runId || !analyserNode) {
        return;
      }
      const fftSize = Number(analyserNode.fftSize) > 0 ? Number(analyserNode.fftSize) : 256;
      let sampleLevel = 0;
      if (typeof analyserNode.getFloatTimeDomainData === 'function') {
        const buf = new Float32Array(fftSize);
        analyserNode.getFloatTimeDomainData(buf);
        sampleLevel = computeRmsLevel(buf);
      } else if (typeof analyserNode.getByteTimeDomainData === 'function') {
        const buf = new Uint8Array(fftSize);
        analyserNode.getByteTimeDomainData(buf);
        sampleLevel = computeRmsLevel(buf);
      }

      const nextPeak = Math.max(peakLevel, sampleLevel);
      const nextActiveCount = sampleLevel >= minSignalThreshold
        ? activeSampleCount + 1
        : activeSampleCount;
      const elapsedMs = Math.max(0, now() - startedAt);
      const result = classifyMicPreflightResult({
        peakLevel: nextPeak,
        activeSampleCount: nextActiveCount,
        elapsedMs,
        minSignalThreshold,
        minElapsedMs,
        minActiveSamples,
      });

      if (result.state === MIC_PREFLIGHT_STATES.DETECTED || result.state === MIC_PREFLIGHT_STATES.SILENT) {
        teardownResources();
        emit({
          state: result.state,
          level: sampleLevel,
          peakLevel: nextPeak,
          activeSampleCount: nextActiveCount,
          message: deviceMatch === MIC_PREFLIGHT_MATCH.FALLBACK
            ? FALLBACK_RESULT_MESSAGES[result.state]
            : result.message,
          error: null,
        });
        return;
      }

      emit({
        state: MIC_PREFLIGHT_STATES.LISTENING,
        level: sampleLevel,
        peakLevel: nextPeak,
        activeSampleCount: nextActiveCount,
        message: result.message,
        error: null,
      });

      pollTimer = setTimer(() => {
        pollTimer = null;
        sampleAnalyser(currentRunId);
      }, sampleIntervalMs);
    }

    async function start({
      captureMode = 'mic-and-desktop',
      isRecording = false,
      isRecordingStopping = false,
      isRecordingCancelling = false,
      selectedMicId = '',
      selectedMicLabel = '',
    } = {}) {
      if (!isMicPreflightAvailable({ captureMode, isRecording, isRecordingStopping, isRecordingCancelling })) {
        await stop();
        return { started: false, reason: 'unavailable' };
      }

      if (typeof getUserMedia !== 'function' || typeof createAudioContext !== 'function') {
        const err = new Error('Microphone preflight is unavailable in this environment.');
        await stop({ nextState: MIC_PREFLIGHT_STATES.ERROR });
        emit({ state: MIC_PREFLIGHT_STATES.ERROR, message: formatMicPreflightError(err), error: err });
        return { started: false, reason: 'error', error: err };
      }

      runId += 1;
      const currentRunId = runId;
      const priorTeardown = teardownResources();
      deviceMatch = null;
      emit({
        state: MIC_PREFLIGHT_STATES.REQUESTING,
        level: 0,
        peakLevel: 0,
        activeSampleCount: 0,
        message: PREFLIGHT_MESSAGES.requesting,
        error: null,
      });
      await priorTeardown;

      if (currentRunId !== runId) {
        return { started: false, reason: 'cancelled' };
      }

      let browserAudioInputs = [];
      if (typeof enumerateDevices === 'function') {
        try {
          const devices = await enumerateDevices();
          if (Array.isArray(devices)) {
            browserAudioInputs = devices;
          }
        } catch (_err) {
          browserAudioInputs = [];
        }
      }

      if (currentRunId !== runId) {
        return { started: false, reason: 'cancelled' };
      }

      const target = resolveMicPreflightTarget({
        selectedMicId,
        selectedMicLabel,
        browserAudioInputs,
      });
      const constraints = target.constraints;
      deviceMatch = target.match;

      let stream;
      try {
        stream = await getUserMedia(constraints);
      } catch (err) {
        if (currentRunId !== runId) {
          return { started: false, reason: 'cancelled' };
        }
        emit({
          state: MIC_PREFLIGHT_STATES.ERROR,
          level: 0,
          message: formatMicPreflightError(err),
          error: err,
        });
        return { started: false, reason: 'error', error: err };
      }

      // If stop() or a newer start() was called while getUserMedia was pending,
      // release every track immediately so nothing leaks into real recording.
      if (currentRunId !== runId) {
        stopStreamTracks(stream);
        return { started: false, reason: 'cancelled' };
      }

      activeStream = stream;

      try {
        audioContext = createAudioContext();
        sourceNode = audioContext.createMediaStreamSource(stream);
        analyserNode = audioContext.createAnalyser();
        sourceNode.connect(analyserNode);
        if (audioContext.state === 'suspended' && typeof audioContext.resume === 'function') {
          await audioContext.resume();
        }
      } catch (err) {
        if (currentRunId !== runId) {
          await teardownResources();
          return { started: false, reason: 'cancelled' };
        }
        await teardownResources();
        emit({
          state: MIC_PREFLIGHT_STATES.ERROR,
          level: 0,
          message: formatMicPreflightError(err),
          error: err,
        });
        return { started: false, reason: 'error', error: err };
      }

      if (currentRunId !== runId) {
        await teardownResources();
        return { started: false, reason: 'cancelled' };
      }

      startedAt = now();
      emit({
        state: MIC_PREFLIGHT_STATES.LISTENING,
        level: 0,
        peakLevel: 0,
        activeSampleCount: 0,
        message: PREFLIGHT_MESSAGES.listening,
        error: null,
      });

      pollTimer = setTimer(() => {
        pollTimer = null;
        sampleAnalyser(currentRunId);
      }, sampleIntervalMs);

      return { started: true };
    }

    return {
      start,
      stop,
      getState: snapshot,
    };
  }

  return {
    MIC_PREFLIGHT_STATES,
    PREFLIGHT_MESSAGES,
    isMicPreflightAvailable,
    computeRmsLevel,
    classifyMicPreflightResult,
    MIC_PREFLIGHT_MATCH,
    buildMicPreflightConstraints,
    resolveMicPreflightTarget,
    createMicPreflightController,
  };
}));
