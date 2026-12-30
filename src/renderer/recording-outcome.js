// Two lines of the Record card: what became of the last recording, until the next start, and why the next one gets no transcript.

/** The line about a recording whose end this window did not see. */
const ENDED_UNSEEN = 'Recording ended. If the audio was saved, it appears in Library.';
/** How long History may take to answer before the line appears without a link to the recording. */
const SAVED_RECORDING_LOOKUP_MS = 5000;
/** The start, by startRecordingEpoch, whose recording main has saved by itself. The answer to a stop can say it again. */
let savedByMainEpoch = null;
/** The newest recording that main has named, with its start. At idle the page no longer holds its session. */
let newestRecording = { epoch: null, sessionId: null };
/** Whether the recording that runs or ends now has had its line. */
let recordingOutcomeTold = true;
/** Why main said that a recording ends by itself, with its start: the event of the save does not say it. */
let recordingEndReason = { epoch: null, code: '' };
/**
 * The line that follows the transcription of its recording: the recording, the words about the transcript,
 * whether these are still the first "Waiting …", and whether the queue has had a job for it.
 */
let followedTranscription = null;

/**
 * Shows the outcome of a recording: `title`, `duration` and `details` as describeSavedRecording gives
 * them, `meetingId` for the link, and `failed` for the look of an error. `transcript` is what becomes of the
 * transcript, as resolveTranscriptOutcome gives it. `epoch` is the start it belongs to: one of an older
 * recording is not shown.
 */
function showRecordingOutcome({ title, duration = '', details = [], transcript = null, meetingId = null, failed = false }, epoch = startRecordingEpoch) {
  if (epoch !== startRecordingEpoch) return;
  recordingOutcomeTold = true;

  const text = document.createElement('span');
  text.className = 'record-result-text';
  text.append(title);
  if (duration) {
    text.append(' · ', ...createSeenAndHeard('time', duration, window.formatters.formatSpokenLength(duration)));
  }
  for (const detail of details) text.append(` · ${detail}`);
  // An element of its own, so that only these words change later.
  const transcriptText = document.createElement('span');
  transcriptText.textContent = describeTranscriptPart(transcript);
  text.append(transcriptText);
  followedTranscription = meetingId == null ? null
    : { meetingId: String(meetingId), node: transcriptText, firstWaiting: transcript?.state === 'waiting', hadJob: false };
  followRecordingTranscription();

  const actions = document.createElement('span');
  actions.className = 'record-result-actions';
  if (meetingId != null) actions.append(createOutcomeButton('record-result-open', 'Open in Library', () => { void openRecordingOutcome(meetingId); }));
  const dismiss = createOutcomeButton('record-result-dismiss', '×', clearRecordingOutcome);
  dismiss.setAttribute('aria-label', 'Dismiss');
  actions.append(dismiss);
  ensureRecordCardLines().result.classList.toggle('is-failed', failed);
  setRecordCardLine('result', [text, actions]);
}

function describeTranscriptPart(transcript) {
  const words = window.recordingOutcomeHelpers.describeTranscript(transcript);
  return words ? ` · ${words}` : '';
}

/** Brings the words about the transcript up to the job of the line's recording. Runs when the line or the queue changes. */
function followRecordingTranscription() {
  const followed = followedTranscription;
  if (!followed) return;
  const job = (transcriptionQueueState.jobs || []).find((item) => String(item.meetingId) === followed.meetingId);
  // No job yet says nothing. One that is gone again was removed with its recording.
  if (!job && !followed.hadJob) return;
  followed.hadJob = true;
  let state = job?.status;
  // Main keeps a cancelled job as a failed one, told apart by its phase.
  if (!job || job.phase === 'cancelled') state = 'cancelled';
  if (state === 'queued' || state === 'active') {
    if (followed.firstWaiting) return; // It names the engine, and is still true.
    state = 'waiting';
  } else {
    followed.firstWaiting = false;
  }
  const words = describeTranscriptPart({ state, noSpeech: job?.noSpeech });
  // The line is read out, so it is written only when it says something else.
  if (followed.node.textContent !== words) followed.node.textContent = words;
}

/** Whether the line is in sight and follows this recording. A screen reader then hears from it how the transcription ended. */
function isEndSaidByOutcomeLine(meetingId) {
  return followedTranscription?.meetingId === String(meetingId) && isRecordScreenShown();
}

function createOutcomeButton(className, label, onClick) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = className;
  button.textContent = label;
  button.addEventListener('click', onClick);
  return button;
}

function clearRecordingOutcome() {
  const hadFocus = ensureRecordCardLines().result.contains(document.activeElement);
  followedTranscription = null;
  setRecordCardLine('result', null);
  if (hadFocus) recordBtn.focus();
}

async function openRecordingOutcome(meetingId) {
  if (!findMeetingById(meetingId)) await loadMeetingHistory();
  if (findMeetingById(meetingId)) openMeetingInHistory(meetingId);
  else showAppToast('This recording is no longer in Library.', 'warning');
}

/** Shows a recording that the library returned. `outcome` is what describeSavedRecording takes. */
function showSavedRecording(meeting, outcome, epoch) {
  const { transcript = null, ...saved } = outcome;
  showRecordingOutcome({
    ...window.recordingOutcomeHelpers.describeSavedRecording(saved), transcript, meetingId: meeting?.id ?? null,
  }, epoch);
}

/** The recording in History by the name of its audio file, because the library may know its folder by another path. */
function findMeetingByAudioFile(audioPath) {
  const nameOf = (value) => String(value || '').split(/[\\/]/).pop();
  const name = nameOf(audioPath);
  return name ? meetings.find((meeting) => nameOf(meeting.audioPath) === name) || null : null;
}

/**
 * Whether main speaks of an older recording than the one of the newest start. It is not known, and so not
 * said, without a session, and when the newest start has none and the session is a new one too.
 */
function isOlderRecording(sessionId) {
  if (sessionId == null) return false;
  return (newestRecording.epoch === startRecordingEpoch) !== (newestRecording.sessionId === sessionId);
}

/** The tag chosen for the recording that has just been saved. It belongs to that one, so the next starts without it. */
function takeRecordingTag() {
  const tag = activeRecordingTag;
  activeRecordingTag = null;
  selectedRecordingTag = null;
  renderRecordingTagControl();
  return tag;
}

/** Main saves a recording itself when the app quits. For that it knows the tag that is chosen now. */
function tellMainRecordingTag() {
  if (!Number.isInteger(activeRecordingSessionId) || typeof window.electronAPI?.setRecordingTag !== 'function') return;
  window.electronAPI.setRecordingTag({ sessionId: activeRecordingSessionId, tag: activeRecordingTag })
    .catch((error) => console.warn('Could not tell the tag of the recording:', error));
}

/** Main saved with `savedTag`. Another choice that was made since then is stored here. */
async function tagRecordingSavedByMain(tag, savedTag, audioPath, historyRead) {
  await historyRead.catch(() => {});
  const meeting = findMeetingByAudioFile(audioPath);
  if (!meeting) {
    showAppToast('The recording was saved without its tag. Open Library to add it.', 'warning');
    return;
  }
  // What was chosen in History meanwhile is newer, also when it is still being stored or took a tag away.
  if (normalizeTag(meeting.tag) === savedTag && !meetingTagMutationVersions.has(String(meeting.id))) await commitMeetingTagChange(meeting.id, tag);
}

/** What main saved by itself is new too: its first transcript opens on Home, as after Stop. */
function markRecordingSavedByMainAsNew(audioPath) {
  const meeting = findMeetingByAudioFile(audioPath);
  if (meeting && meeting.transcriptionStatus !== 'completed' && !isAudioOnlyMeeting(meeting)) recordingView.fresh.add(String(meeting.id));
}

/** Main has saved the recording without this page. History is read first, so that the line can open it. */
async function showRecordingSavedByMain({ audioPath, duration, savedTag = null, endedEarly = false, endReason = '' }) {
  const epoch = startRecordingEpoch;
  const tag = takeRecordingTag();
  savedByMainEpoch = epoch;
  recordingOutcomeTold = true;
  const readHistory = async () => {
    await loadMeetingHistory({ scan: true });
    // A newer request can have taken the place of that one.
    if (audioPath && !findMeetingByAudioFile(audioPath)) await loadMeetingHistory();
    markRecordingSavedByMainAsNew(audioPath);
  };
  const historyRead = readHistory();
  // A page that was loaded again does not know the choice, so none here takes no tag away.
  if (tag && tag !== savedTag) void tagRecordingSavedByMain(tag, savedTag, audioPath, historyRead);
  try {
    await Promise.race([historyRead, new Promise((resolve) => { setTimeout(resolve, SAVED_RECORDING_LOOKUP_MS); })]);
  } catch (error) {
    console.warn('Could not refresh history after a recording that main saved:', error);
  }
  const meeting = findMeetingByAudioFile(audioPath);
  showSavedRecording(meeting, {
    endedEarly, endReason, durationSeconds: duration, transcript: window.recordingOutcomeHelpers.resolveTranscriptOutcome({ meeting }),
  }, epoch);
}

/**
 * A recording ended by itself and is saved. The line says so, but not on another screen, and it may
 * not know the reason: then the user also gets the message.
 */
function alertRecordingEndedEarly(message, { reasonShown }) {
  if (!isRecordScreenShown() || !reasonShown) showRecordingAlert(message, 'warning');
}

function isRecordScreenShown() {
  return Boolean(document.getElementById('record-tab')?.classList.contains('active'));
}

/**
 * A recording ended with an error. `words` hold no raw text, which is in `details`: for the log and for
 * "Details". The line says it, and a message too when the line is not in sight or belongs to a newer recording.
 */
function reportFailedRecording(words, details = '', epoch = startRecordingEpoch) {
  addLog(details ? `${words} ${details}` : words, 'error');
  showRecordingOutcome({ title: words, failed: true }, epoch);
  if (!isRecordScreenShown() || epoch !== startRecordingEpoch) showRecordingFailure(words, details);
}

/**
 * The scan for a recording of the start `epoch` failed. Another scan may have added it. `audioKept` is false
 * when this window does not know whether its audio is a finished file. The line belongs to the newest start,
 * so an older recording only gets the message.
 */
function reportFailedLookForRecording(epoch, { audioKept = true } = {}) {
  if (savedByMainEpoch === epoch) return; // Main has said meanwhile that it is saved.
  const known = audioKept
    ? 'The recording may not be in Library yet. The audio is kept on this device.'
    : 'Recording ended. If the audio was saved, it may not be in Library yet.';
  // A scan is refused while something is being recorded, so Refresh would fail too.
  const open = recordingState === 'idle' ? 'Open' : 'After this recording, open';
  const message = `${known} ${open} Library and select Refresh to look for it.`;
  showRecordingOutcome({ title: message }, epoch);
  if (!isRecordScreenShown() || epoch !== startRecordingEpoch) showRecordingAlert(message, 'warning');
}

/**
 * Looks for a recording of the start `epoch` that History may not have, and tells what became of it. `whenAdded` runs
 * between the look and the news. A recording counts as found only when it is the one that is new since before the look.
 */
async function lookForRecording(epoch, { audioKept = true, whenAdded = async () => {} } = {}) {
  const known = new Set(meetings.map((meeting) => String(meeting.id)));
  const audioPath = currentAudioFile;
  const outcome = await loadMeetingHistory({ scan: true });
  if (outcome?.scanFailed) reportFailedLookForRecording(epoch, { audioKept });
  await whenAdded();
  if (!outcome?.added || epoch !== startRecordingEpoch || savedByMainEpoch === epoch) return;
  const added = meetings.filter((meeting) => !known.has(String(meeting.id)));
  const byFile = audioPath ? findMeetingByAudioFile(audioPath) : null;
  // A file that is in no recording was not found. One that was there before belongs to an older recording.
  const isOtherFile = audioPath && !byFile;
  const meeting = added.includes(byFile) ? byFile : !isOtherFile && outcome.added === 1 && added.length === 1 && added[0];
  const said = ensureRecordCardLines().result.querySelector('.record-result-text')?.textContent;
  // Anything else that stands there says what went wrong, and that stays.
  if (!meeting || (said && said !== ENDED_UNSEEN)) return;
  const { describeSavedRecording, resolveTranscriptOutcome } = window.recordingOutcomeHelpers;
  const transcript = resolveTranscriptOutcome({ meeting });
  showRecordingOutcome({ ...describeSavedRecording(), transcript, duration: String(meeting.duration || ''), meetingId: meeting.id }, epoch);
}

/** The reason that main gave for the recording of the current start, or ''. */
function getRecordingEndReason() {
  return recordingEndReason.epoch === startRecordingEpoch ? recordingEndReason.code : '';
}

/**
 * Whether Settings has a way to set up the chosen engine. Record reads a Qwen3-ASR model that this build
 * leaves out, or that needs more memory than this computer has, as not installed.
 */
function canSetUpChosenEngine(status) {
  if (status?.engine !== ENGINE_QWEN3_ASR) return true;
  const modelId = normalizeQwenModelId(transcriptionEnginePreferences?.qwen3Asr?.modelId);
  return !getQwen3AsrSettingsView().models.find((model) => model.id === modelId)?.hardBlocked;
}

/**
 * Warns when the next recording gets no transcript, or when the processor stands in for a broken NVIDIA version. Runs after every recording state, and after every engine status and choice in Settings.
 * It is left out while the setup banner above says the same.
 */
function renderNextStopHint() {
  const isReady = recordingState === 'idle' && recordingHydrated;
  const status = isReady ? getParakeetRecordStatus() : null;
  const canSetUp = canSetUpChosenEngine(status);
  const banner = canSetUp && selectRecordSetupBanner({ parakeetStatus: status, platform: getRendererPlatform(), arch: homePromptContext?.arch });
  const hint = window.recordingOutcomeHelpers.describeNextStop(status, { canSetUp })
    || window.recordBannerHelpers.describeProcessorStandIn(status, transcriptionEnginePreferences);
  setRecordCardLine('nextStop', banner?.saysNextStop ? '' : hint);
}

onRecordingStateChange((state, previousState) => {
  if (activeRecordingSessionId != null) newestRecording = { epoch: startRecordingEpoch, sessionId: activeRecordingSessionId };
  if (['starting', 'countdown', 'recording'].includes(state)) {
    if (state !== previousState) clearRecordingOutcome();
    recordingOutcomeTold = false;
  } else if (state !== 'idle') {
    if (previousState === 'idle') recordingOutcomeTold = false;
  } else if (previousState === 'stopping' && runningStopEpoch !== startRecordingEpoch && !recordingOutcomeTold) {
    // A stop that this window did not see through: it was loaded again meanwhile, or the stop took too long.
    showRecordingOutcome({ title: ENDED_UNSEEN });
  }
});

onRecordingStateChange(renderNextStopHint);
