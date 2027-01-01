// "Report" under a summary and under an answer of Chat: a window that says what the email holds, then a draft in the
// person's own mail program. Main writes the draft. The page only says which model wrote the text.
// Above it stands the line that an AI wrote the text, which is not part of what is copied, saved or exported.

const SUPPORT_EMAIL = 'support@avanevis.com';

/** `isAppointment`: the text is a summary in the format of an appointment, often one with a doctor. */
function createAiNote({ isAppointment = false } = {}) {
  const note = document.createElement('p');
  note.className = 'ai-note';
  note.textContent = 'Written by AI. It can be wrong, so check important details against the recording.';
  if (isAppointment) note.textContent += ' For health questions, ask your doctor.';
  return note;
}

/** `modelId` is the model that wrote the text, when that was stored. */
function createReportLink(modelId) {
  const link = document.createElement('button');
  link.type = 'button';
  link.className = 'report-link';
  link.textContent = 'Report';
  link.addEventListener('click', () => { void reportProblem(modelId); });
  return link;
}

async function reportProblem(modelId) {
  const trigger = document.activeElement;
  const target = document.createElement('span');
  const address = document.createElement('strong');
  address.textContent = SUPPORT_EMAIL;
  target.append('AvaNevis will open a draft to ', address, '.');
  const answer = await showQuestionDialog({
    title: 'Report a problem',
    message: [
      target,
      'It includes the app version, your operating system and the model used. No audio or recording text is included.',
      'You can review the email before sending it.',
    ],
    actions: [{ id: 'cancel', label: 'Cancel' }, { id: 'open', label: 'Open email', kind: 'primary' }],
    cancelId: 'cancel',
    focusId: 'open',
  });
  if (answer !== 'open') return;
  if (trigger?.isConnected) trigger.focus();
  let isOpened = false;
  try {
    isOpened = (await window.electronAPI.openProblemReport({ modelId: modelId || null }))?.opened === true;
  } catch (error) {
    addLog(`Could not open an email draft: ${error.message}`);
  }
  if (!isOpened) showSupportAddress();
}

/** No mail program opened. */
function showSupportAddress() {
  const address = document.createElement('strong');
  address.className = 'report-address';
  address.textContent = SUPPORT_EMAIL;
  void showQuestionDialog({
    title: 'No email app found',
    message: ['Copy the address and write to us from your email account.', address],
    actions: [{ id: 'close', label: 'Close' }, { id: 'copy', label: 'Copy address', kind: 'primary', onPress: copySupportAddress }],
    cancelId: 'close',
    focusId: 'copy',
  });
}

async function copySupportAddress(button) {
  try {
    await navigator.clipboard.writeText(SUPPORT_EMAIL);
  } catch (error) {
    addLog(`Could not copy support email: ${error.message}`);
    showAppToast('Couldn’t copy the address.', 'error');
    return;
  }
  const row = button.parentElement;
  if (!row) return;
  // The place is in the page before its text, so that a screen reader hears it.
  const said = document.createElement('strong');
  said.className = 'report-copied';
  said.setAttribute('role', 'status');
  row.append(said);
  row.querySelector('button').focus();
  button.remove();
  said.textContent = 'Address copied';
}
