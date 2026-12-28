/**
 * What the Record card shows when the audio of a source does not arrive: a sentence under the
 * controls and a grey trace that stands still. Only a message can say so. Silence from the recorder
 * proves nothing, because a hidden window gets no levels.
 */

let micAudioState = 'arriving'; // of the last levels message
let microphoneShownLost = false; // the line names it now
let desktopProblemSessionId = null; // the last recording whose desktop audio had a problem
let listensForDesktopProblems = false;

function isMicrophoneShownLost() {
  return microphoneShownLost;
}

/** Shows what is known now. Runs after every message, mute and change of the recording state. */
function refreshSourceLoss() {
  const lost = recordingState === 'recording' && !isCaptureEnded()
    ? sourceLossHelpers.getSourceLossView({
      captureMode: activeCaptureMode,
      mutedSources: activeRecordingMutedSources,
      micState: micAudioState,
      desktopDegraded: activeDesktopDegraded,
      desktopFailed: desktopProblemSessionId !== null && desktopProblemSessionId === activeRecordingSessionId,
    })
    : { mic: false, desktop: false, text: '' };
  setRecordCardLine('sourceLoss', lost.text);
  if (lost.mic !== microphoneShownLost) {
    microphoneShownLost = lost.mic;
    // Only at a change: the levels come several times a second, and other words may stand there.
    if (recordingState === 'recording') {
      statusText.textContent = getRecordingSourceStatusText(
        activeCaptureMode,
        activeRecordingMutedSources,
        { desktopDegraded: activeDesktopDegraded, micLost: lost.mic },
      );
      const { canvasAriaLabel } = getSourceMuteButtonView({
        source: 'mic', muted: activeRecordingMutedSources.mic, lost: lost.mic,
      });
      micWaveformCanvas.setAttribute('aria-label', canvasAriaLabel);
      // On every other page the label of the top bar is the only sign.
      updateRecordingPresenceUI();
    }
  }
  // Beside `recording` on the dot of the status chip: the dot and the words of the chip are amber.
  statusIndicator.classList.toggle('no-audio', recordingStateHelpers.isNoAudioRecorded(
    activeCaptureMode, activeRecordingMutedSources, { desktopDegraded: activeDesktopDegraded, micLost: lost.mic },
  ));
  if (audioVisualizer && typeof audioVisualizer.setSourceLost === 'function') {
    audioVisualizer.setSourceLost('mic', lost.mic);
    audioVisualizer.setSourceLost('desktop', lost.desktop);
  }
  return lost;
}

/** Takes in one levels message of the running recording and returns the levels to draw. */
function noteArrivingAudio(levels) {
  micAudioState = sourceLossHelpers.getMicAudioState(levels);
  return sourceLossHelpers.withoutLostLevels(levels, micAudioState, refreshSourceLoss());
}

/**
 * Main tells of a recording without desktop audio, but not of the reason. There was a problem when
 * it also sent a warning about it: any before the start, afterwards one that ends desktop audio.
 */
function noteDesktopProblem(warning) {
  if (warning?.sessionId == null || !warning.code) return;
  const endsDesktopAudio = recordingState === 'recording'
    ? LATE_DESKTOP_FAILURE_WARNING_CODES.has(warning.code)
    : /^(DESKTOP_|NO_DESKTOP_)/.test(warning.code);
  if (!endsDesktopAudio) return;
  desktopProblemSessionId = warning.sessionId;
  refreshSourceLoss();
}

onRecordingStateChange((state) => {
  if (!listensForDesktopProblems && typeof window.electronAPI?.onRecordingWarning === 'function') {
    listensForDesktopProblems = true;
    registerCleanup(window.electronAPI.onRecordingWarning(noteDesktopProblem));
  }
  if (state !== 'recording') {
    micAudioState = 'arriving';
  }
  refreshSourceLoss();
});
