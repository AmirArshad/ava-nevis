'use strict';

const { dedupeMessages } = require('./ai-progress-helpers');
const { describeError, fileFaultTexts } = require('../renderer/error-message-helpers');

const MACOS_PERMISSION_CHECK_TIMEOUT_MS = 8000;

const QUIT_STOP_FAULTS = {
  full: 'Storage is full.',
  denied: 'A file could not be saved. It may be open in another program or protected.',
  missing: 'A file that AvaNevis needs was not found.',
};

const QUIT_STOP_TEXTS = [
  ...fileFaultTexts(QUIT_STOP_FAULTS),
  [/^Recorder stop is taking longer than expected\.$/],
  [/^Recording completed but output file not found\.$/, 'No audio file was found.'],
  [/^Recording stopped with exit code/, 'The recorder stopped unexpectedly.'],
];

function describeQuitStopError(stopErrorMessage) {
  if (!stopErrorMessage || !String(stopErrorMessage).trim()) {
    return '';
  }
  const { known, message } = describeError(stopErrorMessage, { texts: QUIT_STOP_TEXTS });
  return known ? message : '';
}

/** `stopResult` is the recorder's answer, when it gave one. Only its `audioSafe` promises that audio is kept. */
function buildQuitRecordingDialogOptions({ quitState, stopErrorMessage, stopResult = null }) {
  const plainStopError = stopResult?.storageFull === true ? QUIT_STOP_FAULTS.full : describeQuitStopError(stopErrorMessage);
  const errorDetail = plainStopError ? `${plainStopError}\n\n` : '';

  let title = 'Recorder Still Busy';
  let message = 'AvaNevis could not stop the recorder cleanly.';
  let detail = 'Quitting now may interrupt recorder startup or discard any audio already captured. Keep the app open and try stopping again, or quit anyway and risk losing the recording.';

  if (quitState === 'recording') {
    title = 'Recording Still In Progress';
    message = 'AvaNevis could not stop and save the current recording cleanly.';
    detail = 'Quitting now may discard the in-progress recording. Keep the app open to stop it manually and wait for saving to finish, or quit anyway and risk losing the recording.';
  } else if (quitState === 'stopping') {
    title = 'Recording Save Still Running';
    message = 'AvaNevis is still finishing the current recording.';
    detail = 'Quitting now may interrupt post-processing before the recording is fully saved. Keep the app open and let it finish, or quit anyway and risk losing the recording.';
  } else if (quitState === 'cancelling') {
    title = 'Still Discarding Recording';
    message = 'AvaNevis is still discarding the recording.';
    detail = 'Quitting now may leave audio on disk. Keep the app open to let it finish.';
  } else if (quitState === 'unsaved') {
    title = 'Recording Not In History Yet';
    message = 'The recording was saved, but it could not be added to History.';
    detail = 'Keep the app open to try again. If you quit, the audio file is kept and AvaNevis looks for it the next time it opens.';
  } else if (quitState === 'notDiscarded') {
    title = 'Recording Not Fully Discarded';
    message = 'The recording could not be fully deleted.';
    detail = 'Part of its audio may still be on this computer.';
  } else if (quitState === 'notSaved') {
    title = 'Recording Not Saved';
    message = 'The recording could not be saved.';
    detail = stopResult?.audioSafe === true
      ? 'The captured audio is kept, and AvaNevis offers to recover it. Keep the app open to recover it now, or quit and recover it the next time it opens.'
      : 'AvaNevis checks whether its audio can be recovered. Keep the app open to see the result. If you quit, it checks again the next time it opens.';
  }

  return {
    type: 'warning',
    title,
    message,
    detail: `${errorDetail}${detail}`,
    buttons: ['Keep App Open', 'Quit Anyway'],
    defaultId: 0,
    cancelId: 0,
    noLink: true,
  };
}

function buildPermissionErrorMessage(label, permissionCheck = {}) {
  const parts = [`${label} permission is not granted.`];

  if (permissionCheck.error) {
    parts.push(String(permissionCheck.error).trim());
  }

  if (permissionCheck.help) {
    parts.push(String(permissionCheck.help).trim());
  }

  return parts.join(' ');
}

function buildDesktopAudioAvailabilityError(desktopAudioCheck = {}) {
  const parts = ['Desktop audio capture is unavailable.'];

  if (desktopAudioCheck.error) {
    parts.push(String(desktopAudioCheck.error).trim());
  }

  if (desktopAudioCheck.help) {
    parts.push(String(desktopAudioCheck.help).trim());
  }

  return parts.join(' ');
}

function buildMacOSPermissionCheckFailureStatus(warning) {
  return {
    platform: 'darwin',
    all_granted: false,
    warning,
    microphone: { granted: true },
    screen_recording: { granted: null, skipped: true },
    system_audio_recording: { granted: null, probed: false },
    desktop_audio: {
      available: false,
      error: 'macOS recording permission and desktop-audio preflight could not be verified.',
      help: 'Restart AvaNevis. If this persists, reinstall the app or rebuild the macOS package.',
    },
  };
}

function buildRecordingPreflightReport({
  platform,
  deviceCheck = {},
  diskCheck = {},
  audioOutputCheck = {},
  permissionCheck = null,
  captureMode = 'mic-and-desktop',
}) {
  // A single-source recording must never be blocked by the absence of the
  // source it did not request. Unknown values fall back to the two-source
  // default so this helper can only ever be more permissive than before for
  // an explicit single-source mode.
  const includeMic = captureMode !== 'desktop-only';
  const includeDesktop = captureMode !== 'mic-only';
  const errors = Array.isArray(deviceCheck.errors) ? [...deviceCheck.errors] : [];
  const warnings = Array.isArray(deviceCheck.warnings) ? [...deviceCheck.warnings] : [];
  let permissionStatus = null;

  if (deviceCheck.valid === false && errors.length === 0) {
    errors.push('Selected audio devices failed validation.');
  }

  if (diskCheck?.level) {
    warnings.push(
      diskCheck.availableGB
        ? `Only ${diskCheck.availableGB} GB free in the recordings folder. Recording and saving may fail.`
        : 'Low disk space in the recordings folder. Recording and saving may fail.'
    );
  }

  if (audioOutputCheck.warning) {
    warnings.push(audioOutputCheck.warning);
  }

  if (audioOutputCheck.suggestion) {
    warnings.push(`Suggestion: ${audioOutputCheck.suggestion}`);
  }

  if (platform === 'darwin' && permissionCheck) {
    // check_permissions.py cannot open a microphone that was unplugged. That is a
    // missing device, not a denied permission, so do not send the user to System Settings.
    const microphoneDisconnected = includeMic
      && /^Selected microphone device \(ID: .+\) not found$/.test(permissionCheck.microphone?.error || '');
    const missingMicrophone = includeMic
      && !microphoneDisconnected
      && permissionCheck.microphone?.granted === false;
    // Below macOS 13 there is no desktop audio at all, so no permission and no reinstall helps.
    const desktopAudioNeedsNewerMacOS = includeDesktop
      && permissionCheck.macos_version?.compatible === false;
    const missingScreenRecording = includeDesktop
      && !desktopAudioNeedsNewerMacOS
      && permissionCheck.screen_recording?.granted === false;
    const missingDesktopAudio = desktopAudioNeedsNewerMacOS || (includeDesktop
      && permissionCheck.desktop_audio?.available === false);

    if (microphoneDisconnected && errors.length === 0) {
      errors.push('The selected microphone was not found. It may have been disconnected.');
    }

    if (missingMicrophone) {
      errors.push(buildPermissionErrorMessage('Microphone', permissionCheck.microphone));
    }

    if (missingScreenRecording) {
      errors.push(buildPermissionErrorMessage('Screen Recording', permissionCheck.screen_recording));
    }

    if (desktopAudioNeedsNewerMacOS) {
      errors.push('Recording desktop audio needs macOS 13 (Ventura) or later.');
    } else if (missingDesktopAudio) {
      errors.push(buildDesktopAudioAvailabilityError(permissionCheck.desktop_audio));
    }

    if (permissionCheck.warning) {
      warnings.push(permissionCheck.warning);
    }

    permissionStatus = {
      missingMicrophone,
      missingScreenRecording,
      missingDesktopAudio,
      ...(desktopAudioNeedsNewerMacOS ? { desktopAudioNeedsNewerMacOS } : {}),
      settingsTarget: missingMicrophone && missingScreenRecording
        ? 'privacy'
        : (missingMicrophone ? 'microphone' : (missingScreenRecording ? 'screen' : null)),
    };
  }

  const normalizedErrors = dedupeMessages(errors);
  const normalizedWarnings = dedupeMessages(warnings);
  const isMac = platform === 'darwin';

  // Default two-source guidance is unchanged. Single-source modes drop the
  // lines about the source they never requested, so the user is not sent to
  // fix a device this recording does not use.
  const micGuidance = isMac
    ? 'If the microphone is missing, check System Settings > Privacy & Security > Microphone.'
    : platform === 'linux'
      ? 'If the microphone is missing, start PulseAudio or PipeWire and refresh devices.'
      : 'Reconnect the selected microphone if it was unplugged.';
  const desktopGuidance = isMac
    ? 'For desktop audio on macOS, keep System Audio (ScreenCaptureKit) selected.'
    : platform === 'linux'
      ? 'Desktop audio uses the selected output monitor. No screen-sharing permission is required.'
      : 'Reconnect the selected desktop audio device if it was unplugged.';

  const guidance = includeMic && includeDesktop
    ? (isMac
      ? [
        'Refresh your audio devices and try again.',
        micGuidance,
        desktopGuidance,
      ]
      : platform === 'linux'
        ? [
          'Refresh your audio devices and try again.',
          micGuidance,
          desktopGuidance,
        ]
        : [
          'Refresh your audio devices and try again.',
          'Reconnect the selected microphone or desktop audio device if it was unplugged.',
        ])
    : [
      'Refresh your audio devices and try again.',
      ...(includeMic ? [micGuidance] : []),
      ...(includeDesktop ? [desktopGuidance] : []),
    ];

  const errorMessage = normalizedErrors.length
    ? [
      'Recording checks failed:',
      ...normalizedErrors.map((message) => `- ${message}`),
      '',
      ...guidance,
    ].join('\n')
    : null;

  const warningMessage = normalizedWarnings.length
    ? [
      'Recording checks found warnings:',
      ...normalizedWarnings.map((message) => `- ${message}`),
      '',
      'Continue anyway?',
    ].join('\n')
    : null;

  return {
    canStart: normalizedErrors.length === 0,
    errors: normalizedErrors,
    warnings: normalizedWarnings,
    errorMessage,
    permissionStatus,
    warningMessage,
  };
}

module.exports = {
  buildRecordingPreflightReport,
  buildPermissionErrorMessage,
  buildQuitRecordingDialogOptions,
  buildDesktopAudioAvailabilityError,
  buildMacOSPermissionCheckFailureStatus,
  MACOS_PERMISSION_CHECK_TIMEOUT_MS,
};
