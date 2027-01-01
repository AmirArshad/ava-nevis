// The messages of the system when work is done: the switch in Settings, and what a click on a message opens.
// Main decides whether there is one (src/main/work-notices.js).

/** The window is in front by now. A dialog that is open there stays, and so does the page behind it. */
async function openFromWorkNotice({ kind, id } = {}) {
  if (isKeyboardShortcutDialogOpen()) return;
  if (kind === 'download') {
    navigateToDownloadSettings(['diarization', 'summary'].includes(id) ? id : 'transcription');
  } else if (id) {
    if (await openMeetingAtTimestamp(id, null, kind === 'summary' ? 'summary' : 'transcript')) revealMeetingDetails();
  } else {
    activateTab('history');
  }
}

/** The section of Settings, above Keyboard Shortcuts, and its link. index.html holds neither. */
function createWorkNoticesSection() {
  const section = document.createElement('section');
  section.className = 'settings-group';
  section.id = 'notification-settings';
  const header = document.createElement('div');
  header.className = 'setting-header';
  const heading = document.createElement('h3');
  heading.textContent = 'Notifications';
  header.append(heading);
  const { row, title, hint, toggle } = createSettingsSwitchRow('work-notices');
  title.textContent = 'Tell me when work is done';
  toggle.setAttribute('aria-label', title.textContent);
  hint.textContent = 'Your system shows a message when a transcript, a summary or a model download finishes or fails while you use'
    + ' another program. It never shows the name or the text of a recording.';
  section.append(header, row);

  const link = document.createElement('a');
  link.href = '#notification-settings';
  link.textContent = heading.textContent;
  const nextSection = document.getElementById('keyboard-shortcuts-settings');
  nextSection.parentElement.insertBefore(section, nextSection);
  const nextLink = document.querySelector('.settings-subnav a[href="#keyboard-shortcuts-settings"]');
  nextLink.parentElement.insertBefore(link, nextLink);
  return toggle;
}

function setupWorkNotices() {
  const toggle = createWorkNoticesSection();
  toggle.checked = loadSettings().workNotices !== false;
  toggle.addEventListener('change', () => {
    saveSettings({ workNotices: toggle.checked });
    void window.electronAPI?.setWorkNotices?.(toggle.checked);
  });
  void window.electronAPI?.setWorkNotices?.(toggle.checked);
  const stopListening = window.electronAPI?.onWorkNoticeOpened?.(openFromWorkNotice);
  if (stopListening) registerCleanup(stopListening);
}
