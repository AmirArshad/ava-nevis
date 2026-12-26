// The one-time reminder before a recording that other people may have to agree to it.

/** While the reminder is open. A start that comes meanwhile does nothing. */
let recordingReminderOpen = false;

/** A value that is missing or cannot be read counts as not seen. */
function hasSeenRecordingReminder() {
  return window.settingsPreferencesHelpers.normalizeSettingsPreferences(loadSettings()).recordingReminderSeen;
}

/**
 * Asks before a start leaves idle, and resolves with true when that start may go on. Only "Start
 * recording" is stored. When it cannot be stored, the recording starts anyway and the next start asks
 * again. `startControl` gets the focus back when an earlier question of the same start took it.
 */
async function askRecordingReminder(startControl = null) {
  startControl?.focus();
  const control = startControl || document.activeElement;
  recordingReminderOpen = true;
  try {
    const answer = await showQuestionDialog({
      title: 'Before you record',
      message: 'Recording other people may need their permission. The law differs from place to place. AvaNevis keeps the recording on this computer.',
      actions: [
        { id: 'cancel', label: 'Cancel', kind: 'secondary' },
        { id: 'start', label: 'Start recording', kind: 'primary' },
      ],
      cancelId: 'cancel',
    });
    if (answer !== 'start') return false;
  } finally {
    recordingReminderOpen = false;
  }
  saveSettings({ recordingReminderSeen: true });
  // The page ran on meanwhile: a quit can have begun, or a recording can have been found.
  if (!isRecordingCommandAdmitted('start')) {
    addLog('Not started. AvaNevis is no longer ready to record.', 'warning');
    return false;
  }
  control?.focus();
  return true;
}

// The question must not cover the Stop button of a recording that was found meanwhile.
onRecordingStateChange((state) => {
  if (recordingReminderOpen && state !== 'idle') closeQuestionDialog();
});
