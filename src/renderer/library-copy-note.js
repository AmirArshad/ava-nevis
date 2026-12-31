// The note of the Microsoft Store version that an uninstall deletes the library, because Windows deletes the data of a
// Store app with the app. It stands on the Record page above the recording, from the first recording that is saved until
// it is closed or an export was started from it. No other version loses its library, so no other one shows it.

const libraryCopyNote = { isOffered: false, box: null, text: null };

/** The box stands empty in the page from the start: only a change in a region that is there is read out. */
function createLibraryCopyNote() {
  const box = document.createElement('section');
  box.className = 'library-copy-note';
  box.setAttribute('aria-label', 'Keep a copy of your library');
  const text = document.createElement('div');
  text.className = 'library-copy-note-text';
  text.setAttribute('role', 'status');
  const button = (label, press) => {
    const element = document.createElement('button');
    element.type = 'button';
    element.className = 'btn btn-small';
    element.textContent = label;
    element.addEventListener('click', press);
    return element;
  };
  const exportButton = button('Export', () => openDataExportZipModal(exportButton, { onStarted: endLibraryCopyNote }));
  box.append(text, exportButton, button('Close', endLibraryCopyNote));
  Object.assign(libraryCopyNote, { box, text });
  void getCachedDistributionMode().then((mode) => {
    libraryCopyNote.isOffered = mode?.isStoreBuild === true && mode.storeChannel === 'microsoft-store';
    drawLibraryCopyNote();
  });
  return box;
}

/** Shows the note or takes it away. It never stands there from the start of a recording until that one has ended. */
function drawLibraryCopyNote() {
  const { isOffered, box, text } = libraryCopyNote;
  if (!box) return;
  const isShown = isOffered && recordingState === 'idle' && meetings.length > 0 && loadSettings()?.libraryCopyNoteSeen !== true;
  if (isShown === box.classList.contains('is-shown')) return;
  box.classList.toggle('is-shown', isShown);
  if (!isShown) {
    text.replaceChildren();
    return;
  }
  const title = document.createElement('strong');
  title.textContent = 'Keep a copy of your library';
  const line = document.createElement('p');
  line.textContent = 'Uninstalling AvaNevis deletes your library. Export it first to keep your recordings and transcripts.';
  text.replaceChildren(title, line);
}

/** For good. Returns the button that takes the focus, because those of the note are gone. */
function endLibraryCopyNote() {
  const hadFocus = libraryCopyNote.box.contains(document.activeElement);
  saveSettings({ libraryCopyNoteSeen: true });
  drawLibraryCopyNote();
  if (hadFocus) recordBtn.focus();
  return recordBtn;
}

onRecordingStateChange(drawLibraryCopyNote);
