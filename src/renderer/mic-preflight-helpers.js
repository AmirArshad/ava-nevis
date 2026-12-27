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
  const DEFAULT_MIN_ELAPSED_MS = 3000;
  const DEFAULT_MIN_ACTIVE_SAMPLES = 3;
  const DEFAULT_SAMPLE_INTERVAL_MS = 80;
  const DEFAULT_STARTUP_IGNORE_MS = 300;
  const DEFAULT_MAX_SESSION_MS = 15000;

  const METER_MIN_DB = -60;
  const METER_MAX_DB = -6;
  const METER_ATTACK_COEFF = 0.55;
  const METER_RELEASE_COEFF = 0.18;

  const RAW_AUDIO_CONSTRAINTS = Object.freeze({
    echoCancellation: false,
    noiseSuppression: false,
    autoGainControl: false,
  });

  const PREFLIGHT_MESSAGES = Object.freeze({
    idle: '',
    requesting: 'Asking for microphone access…',
    listening: 'Listening…',
    detected: 'Sound detected',
    silent: 'No sound yet · Speak or check mute',
    silentFinished: 'No sound detected · Check mute',
    error: 'Microphone unavailable · Try again',
    permissionDenied: 'Microphone blocked · Allow access in system settings',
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

  function mapRmsToMeterRatio(rms) {
    const value = Number(rms) || 0;
    if (!Number.isFinite(value) || value <= 0) {
      return 0;
    }
    const db = 20 * Math.log10(value);
    const ratio = (db - METER_MIN_DB) / (METER_MAX_DB - METER_MIN_DB);
    return Math.max(0, Math.min(1, ratio));
  }

  function smoothMeterRatio(previousRatio, targetRatio) {
    const prev = Number.isFinite(Number(previousRatio)) ? Math.max(0, Math.min(1, Number(previousRatio))) : 0;
    const target = Number.isFinite(Number(targetRatio)) ? Math.max(0, Math.min(1, Number(targetRatio))) : 0;
    const coeff = target > prev ? METER_ATTACK_COEFF : METER_RELEASE_COEFF;
    const next = prev + coeff * (target - prev);
    return next < 0.002 && target === 0 ? 0 : Math.max(0, Math.min(1, next));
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

  const HARDWARE_SUFFIX_PATTERN = /\s*\((?:[0-9a-f]{4}:[0-9a-f]{4}|\d+(?:\.\d+)?\s*k?hz|built-?in|usb|usb audio|bluetooth|core audio|analog stereo|analog mono|digital stereo|hdmi|displayport|internal|external|hands-free|headset|hfp|a2dp)\)\s*$/i;
  const SYNTHETIC_PREFIX_PATTERN = /^(?:default|communications)\s*[-–—:]\s*/i;

  function cleanMicDisplayName(label, fallback = '') {
    let text = String(label || '').replace(/\s+/g, ' ').trim();
    if (!text) {
      text = String(fallback || '').replace(/\s+/g, ' ').trim();
    }
    if (!text) return 'Default mic';
    text = text.replace(SYNTHETIC_PREFIX_PATTERN, '').trim();
    let prev = '';
    while (text && text !== prev) {
      prev = text;
      text = text.replace(HARDWARE_SUFFIX_PATTERN, '').trim();
    }
    return text || String(label || fallback || 'Default mic').trim();
  }

  function normalizeDeviceLabelForComparison(label) {
    return normalizeDeviceLabel(cleanMicDisplayName(label, ''));
  }

  function isSyntheticBrowserDeviceId(deviceId) {
    const id = String(deviceId || '').trim().toLowerCase();
    return id === 'default' || id === 'communications';
  }

  // How the selected app microphone was mapped to a browser capture device:
  // - 'device': same browser deviceId as the selection
  // - 'label': unambiguous label match
  // - 'default': the selection itself is the system default
  // - 'fallback': a specific mic was selected but could not be mapped, so the
  //   system default microphone is tested instead
  const MIC_PREFLIGHT_MATCH = Object.freeze({
    DEVICE: 'device',
    LABEL: 'label',
    DEFAULT: 'default',
    FALLBACK: 'fallback',
  });

  function buildAudioConstraints(deviceId = null) {
    if (deviceId) {
      return {
        audio: {
          deviceId: { ideal: deviceId },
          ...RAW_AUDIO_CONSTRAINTS,
        },
      };
    }
    return {
      audio: {
        ...RAW_AUDIO_CONSTRAINTS,
      },
    };
  }

  /**
   * Whether the system has another default microphone since the list was filled. The recording keeps the one that the
   * list names, so the test looks for that one by its name.
   */
  function isAnotherDefaultNow(inputs, selectedMicLabel) {
    const current = inputs.find((device) => device.deviceId === 'default')?.label;
    if (!current || !selectedMicLabel) return false;
    return normalizeDeviceLabelForComparison(current) !== normalizeDeviceLabelForComparison(selectedMicLabel);
  }

  function resolveMicPreflightTarget({
    selectedMicId = '',
    selectedMicLabel = '',
    isSystemDefault = false,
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

    const trimmedId = String(selectedMicId == null ? '' : selectedMicId).trim();
    const isGenericId = trimmedId === 'default' || trimmedId === 'communications';
    const isDefault = Boolean(isSystemDefault) || isGenericId || !trimmedId;
    if (isDefault && !isAnotherDefaultNow(inputs, selectedMicLabel)) {
      return {
        constraints: buildAudioConstraints('default'),
        match: MIC_PREFLIGHT_MATCH.DEFAULT,
        matchedDeviceId: 'default',
      };
    }

    // Exclude synthetic 'default' and 'communications' candidates for specific devices.
    const realInputs = inputs.filter((device) => !isSyntheticBrowserDeviceId(device.deviceId));

    // Only use a deviceId if it matches a real Web MediaDeviceInfo.deviceId.
    // Never pass OS numeric indexes or Linux Pulse IDs raw as an `exact` constraint.
    const exactIdMatch = realInputs.find((device) => device.deviceId === trimmedId);
    if (exactIdMatch) {
      return {
        constraints: buildAudioConstraints(exactIdMatch.deviceId),
        match: MIC_PREFLIGHT_MATCH.DEVICE,
        matchedDeviceId: exactIdMatch.deviceId,
      };
    }

    const rawNormalizedLabel = normalizeDeviceLabel(selectedMicLabel);
    const strippedLabel = normalizeDeviceLabelForComparison(selectedMicLabel);
    if (rawNormalizedLabel || strippedLabel) {
      const exactRawMatches = rawNormalizedLabel
        ? realInputs.filter((device) => normalizeDeviceLabel(device.label) === rawNormalizedLabel)
        : [];
      if (exactRawMatches.length === 1) {
        return {
          constraints: buildAudioConstraints(exactRawMatches[0].deviceId),
          match: MIC_PREFLIGHT_MATCH.LABEL,
          matchedDeviceId: exactRawMatches[0].deviceId,
        };
      }

      const exactStrippedMatches = strippedLabel
        ? realInputs.filter((device) => normalizeDeviceLabelForComparison(device.label) === strippedLabel)
        : [];
      if (exactStrippedMatches.length === 1) {
        return {
          constraints: buildAudioConstraints(exactStrippedMatches[0].deviceId),
          match: MIC_PREFLIGHT_MATCH.LABEL,
          matchedDeviceId: exactStrippedMatches[0].deviceId,
        };
      }

      // A partial label match is only trusted when exactly one real browser input fits.
      if (exactRawMatches.length === 0 && exactStrippedMatches.length === 0 && strippedLabel) {
        const partialLabelMatches = realInputs.filter((device) => {
          const candidate = normalizeDeviceLabelForComparison(device.label);
          return candidate && (candidate.includes(strippedLabel) || strippedLabel.includes(candidate));
        });
        if (partialLabelMatches.length === 1) {
          return {
            constraints: buildAudioConstraints(partialLabelMatches[0].deviceId),
            match: MIC_PREFLIGHT_MATCH.LABEL,
            matchedDeviceId: partialLabelMatches[0].deviceId,
          };
        }
      }
    }

    return {
      constraints: buildAudioConstraints(),
      match: MIC_PREFLIGHT_MATCH.FALLBACK,
      matchedDeviceId: null,
    };
  }

  function buildMicPreflightConstraints(options = {}) {
    return resolveMicPreflightTarget(options).constraints;
  }

  function formatMicPreflightError(error) {
    const name = String((error && error.name) || '').trim();
    if (name === 'NotAllowedError' || name === 'PermissionDeniedError') {
      return PREFLIGHT_MESSAGES.permissionDenied;
    }
    return PREFLIGHT_MESSAGES.error;
  }

  function formatMicPreflightFeedback({
    state,
    active = false,
    deviceMatch = null,
    testedDeviceName = '',
    error = null,
  } = {}) {
    const mic = cleanMicDisplayName(testedDeviceName, 'Default mic');
    const isFallback = deviceMatch === MIC_PREFLIGHT_MATCH.FALLBACK;
    const isDefault = deviceMatch === MIC_PREFLIGHT_MATCH.DEFAULT;

    if (!state || state === MIC_PREFLIGHT_STATES.IDLE) {
      return { message: '', detailMessage: '' };
    }
    if (state === MIC_PREFLIGHT_STATES.REQUESTING) {
      return {
        message: PREFLIGHT_MESSAGES.requesting,
        detailMessage: PREFLIGHT_MESSAGES.requesting,
      };
    }
    if (state === MIC_PREFLIGHT_STATES.ERROR) {
      const msg = formatMicPreflightError(error);
      return { message: msg, detailMessage: msg };
    }
    if (state === MIC_PREFLIGHT_STATES.DETECTED) {
      if (isFallback) {
        return {
          message: 'Sound detected · Default mic',
          detailMessage: `Couldn’t verify the selected mic. Testing ${mic} instead.`,
        };
      }
      return {
        message: `Sound detected · ${mic}`,
        detailMessage: isDefault ? `System default · ${mic}` : `Sound detected · ${mic}`,
      };
    }
    if (state === MIC_PREFLIGHT_STATES.SILENT) {
      const base = active ? PREFLIGHT_MESSAGES.silent : PREFLIGHT_MESSAGES.silentFinished;
      const detail = isFallback
        ? `Couldn’t verify the selected mic. Testing ${mic} instead. ${base}`
        : (isDefault ? `System default · ${mic} · ${base}` : `${base} · ${mic}`);
      return { message: base, detailMessage: detail };
    }
    // LISTENING
    if (isFallback) {
      return {
        message: `Using system default · ${mic}`,
        detailMessage: `Couldn’t verify the selected mic. Testing ${mic} instead.`,
      };
    }
    return {
      message: `Listening · ${mic}`,
      detailMessage: isDefault ? `System default · ${mic}` : `Listening · ${mic}`,
    };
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

  function getStreamAudioTrack(stream) {
    if (!stream) return null;
    if (typeof stream.getAudioTracks === 'function') {
      const audioTracks = stream.getAudioTracks();
      if (Array.isArray(audioTracks) && audioTracks.length > 0) {
        return audioTracks[0];
      }
    }
    if (typeof stream.getTracks === 'function') {
      const tracks = stream.getTracks();
      if (Array.isArray(tracks) && tracks.length > 0) {
        return tracks[0];
      }
    }
    return null;
  }

  function doesTrackMatchSelection(track, selectedMicLabel, matchedDeviceId = null) {
    if (!track) return true;
    const settings = typeof track.getSettings === 'function' ? track.getSettings() : null;
    if (matchedDeviceId && settings && settings.deviceId && settings.deviceId === matchedDeviceId) {
      return true;
    }
    const trackLabel = String(track.label || '').trim();
    if (!trackLabel) return true;
    const targetNorm = normalizeDeviceLabelForComparison(selectedMicLabel);
    const trackNorm = normalizeDeviceLabelForComparison(trackLabel);
    if (!targetNorm || !trackNorm) return true;
    return trackNorm === targetNorm || trackNorm.includes(targetNorm) || targetNorm.includes(trackNorm);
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
    startupIgnoreMs = DEFAULT_STARTUP_IGNORE_MS,
    maxSessionMs = DEFAULT_MAX_SESSION_MS,
  } = {}) {
    let runId = 0;
    let state = MIC_PREFLIGHT_STATES.IDLE;
    let active = false;
    let level = 0;
    let meterRatio = 0;
    let peakLevel = 0;
    let activeSampleCount = 0;
    let consecutiveActiveSamples = 0;
    let detectedLatched = false;
    let message = PREFLIGHT_MESSAGES.idle;
    let detailMessage = '';
    let error = null;
    let activeStream = null;
    let activeTrack = null;
    let activeTrackEndedHandler = null;
    let audioContext = null;
    let sourceNode = null;
    let analyserNode = null;
    let pollTimer = null;
    let startedAt = 0;
    let deviceMatch = null;
    let testedDeviceName = '';

    function snapshot() {
      return {
        state,
        active,
        level,
        meterRatio,
        peakLevel,
        activeSampleCount,
        message,
        detailMessage,
        error,
        deviceMatch,
        testedDeviceName,
      };
    }

    function emit(next) {
      if (Object.prototype.hasOwnProperty.call(next, 'state')) state = next.state;
      if (Object.prototype.hasOwnProperty.call(next, 'active')) active = next.active;
      if (Object.prototype.hasOwnProperty.call(next, 'level')) level = next.level;
      if (Object.prototype.hasOwnProperty.call(next, 'meterRatio')) meterRatio = next.meterRatio;
      if (Object.prototype.hasOwnProperty.call(next, 'peakLevel')) peakLevel = next.peakLevel;
      if (Object.prototype.hasOwnProperty.call(next, 'activeSampleCount')) activeSampleCount = next.activeSampleCount;
      if (Object.prototype.hasOwnProperty.call(next, 'message')) message = next.message;
      if (Object.prototype.hasOwnProperty.call(next, 'detailMessage')) detailMessage = next.detailMessage;
      if (Object.prototype.hasOwnProperty.call(next, 'error')) error = next.error;
      if (Object.prototype.hasOwnProperty.call(next, 'deviceMatch')) deviceMatch = next.deviceMatch;
      if (Object.prototype.hasOwnProperty.call(next, 'testedDeviceName')) testedDeviceName = next.testedDeviceName;
      if (typeof onStateChange === 'function') {
        onStateChange(snapshot());
      }
    }

    function closeLocalAudioResources({ stream = null, source = null, analyser = null, ctx = null } = {}) {
      if (source && typeof source.disconnect === 'function') {
        try { source.disconnect(); } catch (_err) { /* ignore */ }
      }
      if (analyser && typeof analyser.disconnect === 'function') {
        try { analyser.disconnect(); } catch (_err) { /* ignore */ }
      }
      if (stream) {
        stopStreamTracks(stream);
      }
      if (ctx && typeof ctx.close === 'function' && ctx.state !== 'closed') {
        try {
          return Promise.resolve(ctx.close()).catch(() => {});
        } catch (_err) {
          // Best-effort AudioContext close.
        }
      }
      return Promise.resolve();
    }

    function detachActiveTrackListener() {
      if (activeTrack && activeTrackEndedHandler && typeof activeTrack.removeEventListener === 'function') {
        try {
          activeTrack.removeEventListener('ended', activeTrackEndedHandler);
        } catch (_err) {
          // Ignore listener cleanup errors.
        }
      }
      activeTrack = null;
      activeTrackEndedHandler = null;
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
      detachActiveTrackListener();
      const prevSource = sourceNode;
      const prevAnalyser = analyserNode;
      const prevStream = activeStream;
      const prevCtx = audioContext;
      sourceNode = null;
      analyserNode = null;
      activeStream = null;
      audioContext = null;
      return closeLocalAudioResources({
        stream: prevStream,
        source: prevSource,
        analyser: prevAnalyser,
        ctx: prevCtx,
      });
    }

    function handleTrackEnded(currentRunId) {
      if (currentRunId !== runId) {
        return;
      }
      const err = new Error('Microphone disconnected during test.');
      const feedback = formatMicPreflightFeedback({ state: MIC_PREFLIGHT_STATES.ERROR, error: err });
      runId += 1;
      teardownResources();
      emit({
        state: MIC_PREFLIGHT_STATES.ERROR,
        active: false,
        level: 0,
        meterRatio: 0,
        message: feedback.message,
        detailMessage: feedback.detailMessage,
        error: err,
      });
    }

    function stop({ nextState = MIC_PREFLIGHT_STATES.IDLE, retainResult = false } = {}) {
      runId += 1;
      const prevState = state;
      const prevDetected = detectedLatched;
      const teardownPromise = teardownResources();

      if (retainResult && (prevState === MIC_PREFLIGHT_STATES.DETECTED || prevState === MIC_PREFLIGHT_STATES.SILENT || prevState === MIC_PREFLIGHT_STATES.LISTENING)) {
        const finalState = prevDetected || prevState === MIC_PREFLIGHT_STATES.DETECTED
          ? MIC_PREFLIGHT_STATES.DETECTED
          : MIC_PREFLIGHT_STATES.SILENT;
        const feedback = formatMicPreflightFeedback({
          state: finalState,
          active: false,
          deviceMatch,
          testedDeviceName,
        });
        emit({
          state: finalState,
          active: false,
          level: 0,
          meterRatio: 0,
          message: feedback.message,
          detailMessage: feedback.detailMessage,
          error: null,
        });
        return teardownPromise;
      }

      detectedLatched = false;
      consecutiveActiveSamples = 0;
      deviceMatch = null;
      testedDeviceName = '';
      emit({
        state: nextState,
        active: false,
        level: 0,
        meterRatio: 0,
        peakLevel: 0,
        activeSampleCount: 0,
        message: PREFLIGHT_MESSAGES[nextState] || '',
        detailMessage: PREFLIGHT_MESSAGES[nextState] || '',
        error: null,
      });
      return teardownPromise;
    }

    function sampleAnalyser(currentRunId) {
      if (currentRunId !== runId || !analyserNode) {
        return;
      }
      const currentTrack = getStreamAudioTrack(activeStream);
      if (currentTrack && currentTrack.readyState === 'ended') {
        handleTrackEnded(currentRunId);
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

      const elapsedMs = Math.max(0, now() - startedAt);
      const nextPeak = Math.max(peakLevel, sampleLevel);
      const nextMeterRatio = smoothMeterRatio(meterRatio, mapRmsToMeterRatio(sampleLevel));

      // Ignore the first startupIgnoreMs (300 ms) for detection, then require
      // minActiveSamples (3) consecutive qualifying samples to latch detection.
      if (elapsedMs >= startupIgnoreMs) {
        if (sampleLevel >= minSignalThreshold) {
          consecutiveActiveSamples += 1;
          if (consecutiveActiveSamples >= Math.max(1, Number(minActiveSamples) || DEFAULT_MIN_ACTIVE_SAMPLES)) {
            detectedLatched = true;
          }
        } else {
          consecutiveActiveSamples = 0;
        }
      }
      const nextActiveCount = detectedLatched
        ? Math.max(activeSampleCount, consecutiveActiveSamples, minActiveSamples)
        : consecutiveActiveSamples;

      // Safety auto-stop after maxSessionMs (15 seconds) of live sampling.
      if (maxSessionMs > 0 && elapsedMs >= maxSessionMs) {
        const finalState = detectedLatched ? MIC_PREFLIGHT_STATES.DETECTED : MIC_PREFLIGHT_STATES.SILENT;
        const feedback = formatMicPreflightFeedback({
          state: finalState,
          active: false,
          deviceMatch,
          testedDeviceName,
        });
        runId += 1;
        teardownResources();
        emit({
          state: finalState,
          active: false,
          level: 0,
          meterRatio: 0,
          peakLevel: nextPeak,
          activeSampleCount: nextActiveCount,
          message: feedback.message,
          detailMessage: feedback.detailMessage,
          error: null,
        });
        return;
      }

      let nextState = MIC_PREFLIGHT_STATES.LISTENING;
      if (detectedLatched) {
        nextState = MIC_PREFLIGHT_STATES.DETECTED;
      } else if (elapsedMs >= minElapsedMs) {
        nextState = MIC_PREFLIGHT_STATES.SILENT;
      }

      const feedback = formatMicPreflightFeedback({
        state: nextState,
        active: true,
        deviceMatch,
        testedDeviceName,
      });

      emit({
        state: nextState,
        active: true,
        level: sampleLevel,
        meterRatio: nextMeterRatio,
        peakLevel: nextPeak,
        activeSampleCount: nextActiveCount,
        message: feedback.message,
        detailMessage: feedback.detailMessage,
        error: null,
      });

      if (currentRunId !== runId) {
        return;
      }

      pollTimer = setTimer(() => {
        pollTimer = null;
        sampleAnalyser(currentRunId);
      }, sampleIntervalMs);
    }

    async function reportUnavailableEnvironment() {
      const err = new Error('Microphone preflight is unavailable in this environment.');
      const feedback = formatMicPreflightFeedback({ state: MIC_PREFLIGHT_STATES.ERROR, error: err });
      await stop({ nextState: MIC_PREFLIGHT_STATES.ERROR });
      emit({
        state: MIC_PREFLIGHT_STATES.ERROR,
        active: false,
        message: feedback.message,
        detailMessage: feedback.detailMessage,
        error: err,
      });
      return { started: false, reason: 'error', error: err };
    }

    /** Take over from any earlier run. The caller waits for `priorTeardown` before it opens a microphone. */
    function beginRun() {
      runId += 1;
      const currentRunId = runId;
      const priorTeardown = teardownResources();
      deviceMatch = null;
      testedDeviceName = '';
      detectedLatched = false;
      consecutiveActiveSamples = 0;
      emit({
        state: MIC_PREFLIGHT_STATES.REQUESTING,
        active: true,
        level: 0,
        meterRatio: 0,
        peakLevel: 0,
        activeSampleCount: 0,
        message: PREFLIGHT_MESSAGES.requesting,
        detailMessage: PREFLIGHT_MESSAGES.requesting,
        error: null,
      });
      return { currentRunId, priorTeardown };
    }

    /** Which microphone really opened, and the name to show for it. */
    function describeOpenedTrack({
      stream, isSpecificDevice, currentMatch, currentMatchedDeviceId, selectedMicLabel, browserAudioInputs,
    }) {
      const openedTrack = getStreamAudioTrack(stream);
      // The browser calls it "default" whichever it is, so here only the names tell.
      if (currentMatch === MIC_PREFLIGHT_MATCH.DEFAULT && selectedMicLabel && !doesTrackMatchSelection(openedTrack, selectedMicLabel)) {
        currentMatch = MIC_PREFLIGHT_MATCH.FALLBACK;
      }
      if (isSpecificDevice && (currentMatch === MIC_PREFLIGHT_MATCH.DEVICE || currentMatch === MIC_PREFLIGHT_MATCH.LABEL)) {
        if (openedTrack && !doesTrackMatchSelection(openedTrack, selectedMicLabel, currentMatchedDeviceId)) {
          currentMatch = MIC_PREFLIGHT_MATCH.FALLBACK;
        }
      }

      const fallbackDisplaySource = currentMatch === MIC_PREFLIGHT_MATCH.FALLBACK
        ? (browserAudioInputs.find((d) => d && d.deviceId === 'default' && d.label)?.label || 'Default mic')
        : (selectedMicLabel || 'Default mic');
      const nextTestedDeviceName = cleanMicDisplayName(openedTrack?.label, fallbackDisplaySource);
      return { openedTrack, openedMatch: currentMatch, nextTestedDeviceName };
    }

    /** Publish the opened stream and graph as the running test and schedule the first sample. */
    function beginListening({
      currentRunId, stream, openedTrack, openedMatch, nextTestedDeviceName, localCtx, localSource, localAnalyser,
    }) {
      testedDeviceName = nextTestedDeviceName;
      deviceMatch = openedMatch;
      activeStream = stream;
      audioContext = localCtx;
      sourceNode = localSource;
      analyserNode = localAnalyser;

      if (openedTrack && openedTrack.readyState === 'ended') {
        handleTrackEnded(currentRunId);
        return { started: false, reason: 'error', error: new Error('Microphone disconnected during test.') };
      }
      if (openedTrack && typeof openedTrack.addEventListener === 'function') {
        activeTrack = openedTrack;
        activeTrackEndedHandler = () => handleTrackEnded(currentRunId);
        try {
          openedTrack.addEventListener('ended', activeTrackEndedHandler, { once: true });
        } catch (_err) {
          activeTrack = null;
          activeTrackEndedHandler = null;
        }
      }

      startedAt = now();
      const listeningFeedback = formatMicPreflightFeedback({
        state: MIC_PREFLIGHT_STATES.LISTENING,
        active: true,
        deviceMatch,
        testedDeviceName,
      });
      emit({
        state: MIC_PREFLIGHT_STATES.LISTENING,
        active: true,
        level: 0,
        meterRatio: 0,
        peakLevel: 0,
        activeSampleCount: 0,
        message: listeningFeedback.message,
        detailMessage: listeningFeedback.detailMessage,
        error: null,
      });

      if (currentRunId !== runId) {
        return { started: false, reason: 'cancelled' };
      }

      pollTimer = setTimer(() => {
        pollTimer = null;
        sampleAnalyser(currentRunId);
      }, sampleIntervalMs);

      return { started: true };
    }

    async function start({
      captureMode = 'mic-and-desktop',
      isRecording = false,
      isRecordingStopping = false,
      isRecordingCancelling = false,
      selectedMicId = '',
      selectedMicLabel = '',
      isSystemDefault = false,
    } = {}) {
      if (!isMicPreflightAvailable({ captureMode, isRecording, isRecordingStopping, isRecordingCancelling })) {
        await stop();
        return { started: false, reason: 'unavailable' };
      }

      const trimmedSelectedId = String(selectedMicId == null ? '' : selectedMicId).trim();
      if (!trimmedSelectedId && !isSystemDefault) {
        await stop();
        return { started: false, reason: 'no-selection' };
      }

      if (typeof getUserMedia !== 'function' || typeof createAudioContext !== 'function') {
        return await reportUnavailableEnvironment();
      }

      const { currentRunId, priorTeardown } = beginRun();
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

      const audioInputsOnly = browserAudioInputs.filter((d) => d && (!d.kind || d.kind === 'audioinput'));
      const hadBlankLabels = audioInputsOnly.length === 0
        || audioInputsOnly.every((d) => !String(d.label || '').trim());

      const target = resolveMicPreflightTarget({
        selectedMicId: trimmedSelectedId,
        selectedMicLabel,
        isSystemDefault: Boolean(isSystemDefault),
        browserAudioInputs,
      });
      let currentMatch = target.match;
      let currentMatchedDeviceId = target.matchedDeviceId || null;

      let stream;
      try {
        stream = await getUserMedia(target.constraints);
      } catch (err) {
        if (currentRunId !== runId) {
          return { started: false, reason: 'cancelled' };
        }
        const feedback = formatMicPreflightFeedback({ state: MIC_PREFLIGHT_STATES.ERROR, error: err });
        emit({
          state: MIC_PREFLIGHT_STATES.ERROR,
          active: false,
          level: 0,
          meterRatio: 0,
          message: feedback.message,
          detailMessage: feedback.detailMessage,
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

      // Post-permission re-enumeration for blank pre-permission labels. A default with a name can be another one now.
      const isSpecificDevice = !isSystemDefault && !isSyntheticBrowserDeviceId(trimmedSelectedId);
      const isUnverified = isSpecificDevice ? currentMatch === MIC_PREFLIGHT_MATCH.FALLBACK : Boolean(selectedMicLabel);
      if (isUnverified && hadBlankLabels && typeof enumerateDevices === 'function') {
        let postInputs = [];
        try {
          const enumerated = await enumerateDevices();
          if (Array.isArray(enumerated)) {
            postInputs = enumerated;
          }
        } catch (_err) {
          postInputs = [];
        }

        if (currentRunId !== runId) {
          stopStreamTracks(stream);
          return { started: false, reason: 'cancelled' };
        }

        const retryTarget = resolveMicPreflightTarget({
          selectedMicId: trimmedSelectedId,
          selectedMicLabel,
          isSystemDefault: Boolean(isSystemDefault),
          browserAudioInputs: postInputs,
        });

        if (retryTarget.match === MIC_PREFLIGHT_MATCH.DEVICE || retryTarget.match === MIC_PREFLIGHT_MATCH.LABEL) {
          const initialTrack = getStreamAudioTrack(stream);
          const alreadyMatches = isSpecificDevice && initialTrack
            && doesTrackMatchSelection(initialTrack, selectedMicLabel, retryTarget.matchedDeviceId);
          if (alreadyMatches) {
            currentMatch = retryTarget.match;
            currentMatchedDeviceId = retryTarget.matchedDeviceId || null;
          } else {
            stopStreamTracks(stream);
            try {
              stream = await getUserMedia(retryTarget.constraints);
            } catch (err) {
              if (currentRunId !== runId) {
                return { started: false, reason: 'cancelled' };
              }
              const feedback = formatMicPreflightFeedback({ state: MIC_PREFLIGHT_STATES.ERROR, error: err });
              emit({
                state: MIC_PREFLIGHT_STATES.ERROR,
                active: false,
                level: 0,
                meterRatio: 0,
                message: feedback.message,
                detailMessage: feedback.detailMessage,
                error: err,
              });
              return { started: false, reason: 'error', error: err };
            }
            if (currentRunId !== runId) {
              stopStreamTracks(stream);
              return { started: false, reason: 'cancelled' };
            }
            currentMatch = retryTarget.match;
            currentMatchedDeviceId = retryTarget.matchedDeviceId || null;
          }
          browserAudioInputs = postInputs;
        } else {
          currentMatch = retryTarget.match;
        }
      }

      // Verify opened track against the selected non-default device.
      const { openedTrack, openedMatch, nextTestedDeviceName } = describeOpenedTrack({
        stream, isSpecificDevice, currentMatch, currentMatchedDeviceId, selectedMicLabel, browserAudioInputs,
      });

      let localCtx = null;
      let localSource = null;
      let localAnalyser = null;
      try {
        localCtx = createAudioContext();
        localSource = localCtx.createMediaStreamSource(stream);
        localAnalyser = localCtx.createAnalyser();
        localSource.connect(localAnalyser);
        if (localCtx.state === 'suspended' && typeof localCtx.resume === 'function') {
          await localCtx.resume();
        }
      } catch (err) {
        await closeLocalAudioResources({
          stream,
          source: localSource,
          analyser: localAnalyser,
          ctx: localCtx,
        });
        if (currentRunId !== runId) {
          return { started: false, reason: 'cancelled' };
        }
        const feedback = formatMicPreflightFeedback({ state: MIC_PREFLIGHT_STATES.ERROR, error: err });
        emit({
          state: MIC_PREFLIGHT_STATES.ERROR,
          active: false,
          level: 0,
          meterRatio: 0,
          message: feedback.message,
          detailMessage: feedback.detailMessage,
          error: err,
        });
        return { started: false, reason: 'error', error: err };
      }

      if (currentRunId !== runId) {
        await closeLocalAudioResources({
          stream,
          source: localSource,
          analyser: localAnalyser,
          ctx: localCtx,
        });
        return { started: false, reason: 'cancelled' };
      }

      return beginListening({
        currentRunId, stream, openedTrack, openedMatch, nextTestedDeviceName, localCtx, localSource, localAnalyser,
      });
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
    cleanMicDisplayName,
    mapRmsToMeterRatio,
    smoothMeterRatio,
    formatMicPreflightFeedback,
  };
}));
