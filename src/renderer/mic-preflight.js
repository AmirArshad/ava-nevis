// The microphone test before a recording.

// ---- Record-page "Test mic" preflight check ----

let micPreflightController = null;
let micPreflightSnapshot = { state: 'idle', active: false, level: 0, meterRatio: 0, message: '', detailMessage: '', deviceMatch: null, testedDeviceName: '' };
let micPreflightMeterSmoothed = 0;
let micPreflightLastAnnouncedKey = '';

function isMicPreflightActiveState(snapshotOrState) {
  if (snapshotOrState && typeof snapshotOrState === 'object') {
    if (typeof snapshotOrState.active === 'boolean') {
      return snapshotOrState.active;
    }
    return snapshotOrState.state === 'requesting' || snapshotOrState.state === 'listening';
  }
  return snapshotOrState === 'requesting' || snapshotOrState === 'listening';
}

function renderMicPreflightState(snapshot) {
  micPreflightSnapshot = snapshot || { state: 'idle', active: false, level: 0, meterRatio: 0, message: '', detailMessage: '', deviceMatch: null, testedDeviceName: '' };
  renderMicPreflightState.activeSnapshot = micPreflightSnapshot;
  const btn = document.getElementById('mic-preflight-btn');
  const statusEl = document.getElementById('mic-preflight-status');
  const meterFill = document.getElementById('mic-preflight-meter-fill');
  const textEl = document.getElementById('mic-preflight-text');

  const active = isMicPreflightActiveState(micPreflightSnapshot);
  const state = micPreflightSnapshot.state || 'idle';
  if (btn) {
    btn.textContent = active ? 'Stop test' : 'Test mic';
    btn.classList.toggle('is-active', active);
    btn.setAttribute('aria-pressed', active ? 'true' : 'false');
  }
  if (!statusEl) return;

  const isDesktopOnly = typeof getDefaultCaptureMode === 'function' && getDefaultCaptureMode() === 'desktop-only';
  statusEl.hidden = isDesktopOnly;
  statusEl.dataset.state = state;

  if (meterFill) {
    let ratio = 0;
    if (active && state !== 'requesting' && state !== 'idle' && state !== 'error') {
      if (typeof micPreflightSnapshot.meterRatio === 'number' && Number.isFinite(micPreflightSnapshot.meterRatio)) {
        ratio = Math.max(0, Math.min(1, micPreflightSnapshot.meterRatio));
        micPreflightMeterSmoothed = ratio;
      } else {
        const rawRatio = typeof mapRmsToMeterRatio === 'function'
          ? mapRmsToMeterRatio(micPreflightSnapshot.level)
          : Math.max(0, Math.min(1, (Number(micPreflightSnapshot.level) || 0) * 4.5));
        ratio = typeof smoothMeterRatio === 'function'
          ? smoothMeterRatio(micPreflightMeterSmoothed, rawRatio)
          : rawRatio;
        micPreflightMeterSmoothed = ratio;
      }
    } else {
      micPreflightMeterSmoothed = 0;
    }
    if (meterFill.style) {
      meterFill.style.transform = `scaleX(${ratio.toFixed(4)})`;
    }
  }

  const nextMessage = state === 'idle' ? '' : (micPreflightSnapshot.message || '');
  const nextDetail = state === 'idle' ? '' : (micPreflightSnapshot.detailMessage || nextMessage);
  statusEl.title = nextDetail;
  if (typeof statusEl.setAttribute === 'function') {
    if (nextDetail) {
      statusEl.setAttribute('aria-label', nextDetail);
    } else if (typeof statusEl.removeAttribute === 'function') {
      statusEl.removeAttribute('aria-label');
    }
  }

  if (textEl) {
    // Update the live region only when state, device identity, or visible copy changes.
    const announceKey = `${state}|${micPreflightSnapshot.deviceMatch || ''}|${micPreflightSnapshot.testedDeviceName || ''}|${nextMessage}`;
    if (announceKey !== micPreflightLastAnnouncedKey || textEl.textContent !== nextMessage) {
      micPreflightLastAnnouncedKey = announceKey;
      textEl.textContent = nextMessage;
    }
  }
  if (typeof syncOnboardingMicPreflightState === 'function') {
    syncOnboardingMicPreflightState(micPreflightSnapshot);
  }
}

async function stopMicPreflight({ retainResult = false } = {}) {
  if (micPreflightController && typeof micPreflightController.stop === 'function') {
    return micPreflightController.stop({ retainResult });
  }
  renderMicPreflightState({ state: 'idle', active: false, level: 0, meterRatio: 0, message: '', detailMessage: '', deviceMatch: null, testedDeviceName: '' });
  return undefined;
}

function updateMicPreflightControlsVisibility() {
  const btn = document.getElementById('mic-preflight-btn');
  const statusEl = document.getElementById('mic-preflight-status');
  if (!btn) return;
  const captureMode = getDefaultCaptureMode();
  const isDesktopOnly = captureMode === 'desktop-only';
  const available = typeof isMicPreflightAvailable === 'function'
    ? isMicPreflightAvailable({
      captureMode,
      isRecording: recordingState !== 'idle' && recordingState !== 'initializing',
      isRecordingStopping: recordingState === 'stopping',
      isRecordingCancelling: recordingState === 'cancelling',
    })
    : !isDesktopOnly && recordingState === 'idle';
  const micEl = typeof micSelect !== 'undefined' && micSelect ? micSelect : document.getElementById('mic-select');
  const noMicSelected = Boolean(micEl && String(micEl.value || '').trim() === '');

  btn.hidden = isDesktopOnly;
  btn.disabled = !available || noMicSelected || isInitializing || !recordingHydrated || rendererQuitCommitted;
  if (noMicSelected && !isDesktopOnly) {
    btn.title = 'Select a microphone first';
    if (typeof btn.setAttribute === 'function') {
      btn.setAttribute('aria-description', 'Select a microphone first');
    }
  } else {
    btn.title = 'Check microphone signal before recording';
    if (typeof btn.removeAttribute === 'function') {
      btn.removeAttribute('aria-description');
    }
  }
  if (statusEl) {
    statusEl.hidden = isDesktopOnly;
  }
  if (isDesktopOnly || !available || noMicSelected) {
    const activeSnap = renderMicPreflightState.activeSnapshot;
    if (activeSnap && activeSnap.state && activeSnap.state !== 'idle') {
      void stopMicPreflight({ retainResult: false });
    }
  }
}

function getMicPreflightController() {
  if (!micPreflightController) {
    micPreflightController = createMicPreflightController({
      getUserMedia: (constraints) => navigator.mediaDevices.getUserMedia(constraints),
      enumerateDevices: () => (
        navigator.mediaDevices && typeof navigator.mediaDevices.enumerateDevices === 'function'
          ? navigator.mediaDevices.enumerateDevices()
          : Promise.resolve([])
      ),
      createAudioContext: () => {
        const AudioCtx = window.AudioContext || window.webkitAudioContext;
        return new AudioCtx();
      },
      onStateChange: renderMicPreflightState,
    });
  }
  return micPreflightController;
}

/** Test mic on Home and in the set-up: stops a running test, or tests the microphone that `select` shows. */
async function toggleMicPreflight(select) {
  if (isMicPreflightActiveState(micPreflightSnapshot)) {
    await stopMicPreflight({ retainResult: true });
    return;
  }
  if (typeof createMicPreflightController !== 'function') return;
  const selectedId = select ? String(select.value || '').trim() : '';
  if (!selectedId) {
    updateMicPreflightControlsVisibility();
    return;
  }
  const selectedOption = select.options && select.selectedIndex >= 0 ? select.options[select.selectedIndex] : null;
  const rawDeviceName = selectedOption?.dataset?.deviceName
    || (selectedOption ? String(selectedOption.textContent || '').replace(/\s*\(\d+\s*Hz\)\s*$/i, '').trim() : '');
  const isDefault = Boolean(
    selectedOption?.dataset?.isDefault === 'true'
    || (lastDefaultInputId !== null && selectedId === lastDefaultInputId),
  );
  // Windows lists one microphone once for each host API, under the same name.
  const otherMicLabels = Array.from(select.options || [])
    .filter((option) => option !== selectedOption && option.dataset?.deviceName && option.dataset.hostApi === selectedOption?.dataset?.hostApi)
    .map((option) => option.dataset.deviceName);
  await getMicPreflightController().start({
    captureMode: getDefaultCaptureMode(),
    isRecording: recordingState !== 'idle',
    isRecordingStopping: recordingState === 'stopping',
    isRecordingCancelling: recordingState === 'cancelling',
    selectedMicId: selectedId,
    selectedMicLabel: rawDeviceName,
    otherMicLabels,
    isSystemDefault: isDefault,
  });
}

function setupMicPreflightControls() {
  const btn = document.getElementById('mic-preflight-btn');
  if (!btn || btn.dataset.bound === 'true') return;
  btn.dataset.bound = 'true';

  btn.addEventListener('click', () => toggleMicPreflight(micSelect));

  if (typeof registerCleanup === 'function') {
    registerCleanup(() => {
      void stopMicPreflight();
    });
  }
  updateMicPreflightControlsVisibility();
}
