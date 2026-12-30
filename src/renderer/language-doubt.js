// The line above a transcript that may be in another language than the chosen one. Main finds the doubt once and stores
// it with the transcript. Nobody claims here which language it is.

/** `key` names the transcript whose doubt is on the page, or is empty. */
const languageDoubt = { key: '', meeting: null, box: null, text: null };

/** The line stands empty in the page from the start: only a change in a region that is there is read out. */
function mountLanguageDoubt() {
  const box = document.createElement('div');
  box.className = 'language-doubt';
  const text = document.createElement('p');
  text.setAttribute('role', 'status');
  const button = (label, press) => {
    const element = document.createElement('button');
    element.type = 'button';
    element.className = 'btn btn-small';
    element.textContent = label;
    element.addEventListener('click', press);
    return element;
  };
  box.append(
    text,
    button('Retranscribe in another language?', () => window.openRetranscribeWindow(languageDoubt.meeting)),
    button('Dismiss', () => { void dismissLanguageDoubt(); }),
  );
  document.getElementById('meeting-transcript').before(box);
  Object.assign(languageDoubt, { box, text });
}

/** `meeting` is the open recording. A row of the list has no text yet, and the line comes with the text. */
function drawLanguageDoubt(meeting) {
  const { attemptId, language, languageDoubt: isInDoubt } = meeting?.transcriptionResult || {};
  const name = window.languageModelHelpers.getLanguageName(language);
  const isShown = isInDoubt === true && Boolean(name) && hasMeetingTranscript(meeting);
  const key = isShown ? `${meeting.id} ${attemptId}` : '';
  languageDoubt.meeting = isShown ? meeting : null;
  // The same line is not written again, so it is read out once and a focus on its buttons stays.
  if (!languageDoubt.box || key === languageDoubt.key) return;
  languageDoubt.key = key;
  languageDoubt.box.classList.toggle('is-shown', isShown);
  languageDoubt.text.textContent = isShown ? `This may not be ${name}.` : '';
}

/** Closes the line for good for this transcript. */
async function dismissLanguageDoubt() {
  const { meeting } = languageDoubt;
  if (!meeting) return;
  const id = String(meeting.id);
  const { languageDoubt: _doubt, ...transcriptionResult } = meeting.transcriptionResult;
  keepTranscriptFocus(() => drawLanguageDoubt({ ...meeting, transcriptionResult }));
  try {
    await window.electronAPI.updateMeeting(id, {
      languageDoubt: false, expectedTranscriptionAttemptId: transcriptionResult.attemptId,
    });
    invalidateMeetingDetailCache(id);
  } catch (error) {
    const { message, details } = window.errorMessageHelpers.describeError(error, { fallback: 'The notice could not be closed for good. Try again.' });
    addLog(joinErrorDetails(message, details), 'error');
    showAppToast(message, 'error', undefined, { details });
    invalidateMeetingDetailCache(id);
    // It shows what is stored, also when another transcript has come meanwhile.
    if (meetingIdsEqual(currentMeetingId, id)) await refreshMeetingDetails(id);
  }
}
