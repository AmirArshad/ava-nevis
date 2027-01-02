'use strict';

/*
 * Journeys that need real keys, real presses and another window size: `input` hands them to Chromium itself.
 * They run in the page beside those of recording-view-journeys.js, with the same tools.
 */

const tools = {
  input: function input(method, params) { return window.__recordingView.input(method, params); },
  realKey: async function realKey(key, modifiers = 0) {
    const windowsVirtualKeyCode = { Tab: 9, Enter: 13, Escape: 27, PageDown: 34, End: 35, Home: 36, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40 }[key];
    const event = { key, code: key, windowsVirtualKeyCode, modifiers };
    await input('Input.dispatchKeyEvent', { type: 'keyDown', ...event, ...(key === 'Enter' ? { text: '\r' } : {}) });
    await input('Input.dispatchKeyEvent', { type: 'keyUp', ...event });
    await pause(30);
  },
  middleOf: function middleOf(element) {
    const { left, top, width, height } = element.getBoundingClientRect();
    return { x: left + width / 2, y: top + height / 2 };
  },
  mouse: function mouse(type, at) {
    return input('Input.dispatchMouseEvent', { type, ...at, button: type === 'mouseMoved' ? 'none' : 'left', buttons: type === 'mousePressed' ? 1 : 0, clickCount: 1 });
  },
  resize: async function resize(width, height = 900) {
    // The new width can be read before the page hears of it.
    let heard = window.innerWidth === width && window.innerHeight === height;
    window.addEventListener('resize', () => { heard = true; }, { once: true });
    await input('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
    await until(() => heard && window.innerWidth === width, `a window of ${width}`);
    // The new size can also make the page scroll, and that is told one picture later.
    await nextPictures();
  },
  /** As on a touch screen, where "⋯" stands in each row. */
  touchScreen: async function touchScreen() {
    await input('Emulation.setTouchEmulationEnabled', { enabled: true });
    await input('Emulation.setEmulatedMedia', { features: [{ name: 'any-pointer', value: 'coarse' }, { name: 'hover', value: 'none' }] });
    await until(() => rowOf('r5').querySelector('.recording-row-more').checkVisibility(), '"⋯" in the rows');
  },
  rowOf: function rowOf(id) { return document.querySelector(`.tab-pane.active :is(.activity-row[data-meeting-id="${id}"], .meeting-item[data-id="${id}"])`); },
  speakerField: function speakerField() { return document.getElementById('history-speaker-name-Speaker-1'); },
  isPanelOpen: function isPanelOpen() { return document.getElementById('history-speaker-bar').matches(':popover-open'); },
  /** A main process that takes its time to store a name, and refuses one for a transcript that is not there any more. */
  storeNamesSlowly: function storeNamesSlowly() {
    const usual = answerWith({
      updateMeeting: async (id, change) => {
        await pause(250);
        if (change.expectedTranscriptionAttemptId !== window.__recordingView.library.get(id).transcriptionResult.attemptId) throw new Error('TRANSCRIPT_CHANGED');
        return usual.updateMeeting(id, change);
      },
    });
  },
  openNameField: function openNameField() {
    document.getElementById('history-speaker-toggle').click();
    const field = speakerField();
    field.focus();
    return field;
  },
};

/** The same transcript is drawn again while a name is typed, and the person types on, in the middle of the word. */
async function typingOnAfterARedraw() {
  await openOnHome('r2');
  storeNamesSlowly();
  const field = openNameField();
  document.execCommand('insertText', false, 'Jon ');
  field.setSelectionRange(2, 2);
  await refreshMeetingDetails('r2');
  const now = speakerField();
  const redrawn = [now !== field, now.value, now.selectionStart, now.selectionEnd, document.activeElement === now];
  document.execCommand('insertText', false, 'h');
  now.setSelectionRange(5, 5);
  document.execCommand('insertText', false, 'Smith');
  await pause(400);
  const typed = now.value;
  await realKey('Enter');
  const stored = () => window.__recordingView.library.get('r2').ai.diarization.speakerNames['Speaker 1'];
  await until(() => stored() === typed, 'the whole name in the library');
  await until(() => document.querySelector('#meeting-transcript [data-speaker-key="Speaker 1"]').textContent === typed, 'the whole name in the text');
  return { redrawn, typed, stored: stored(), field: speakerField().value };
}

/** Another transcript takes the place of the one whose speaker is being named. Its "Speaker 1" can be somebody else. */
async function typingAsANewTranscriptComes() {
  await openOnHome('r2');
  storeNamesSlowly();
  openNameField();
  document.execCommand('insertText', false, 'John');
  const recording = window.__recordingView.library.get('r2');
  recording.transcriptionResult = { ...recording.transcriptionResult, attemptId: 'attempt-new' };
  recording.transcript = recording.transcript.replace('Line 1 ', 'Another line 1 ');
  invalidateMeetingDetailCache('r2');
  await refreshMeetingDetails('r2');
  // Whoever types on without looking up types into nothing.
  document.execCommand('insertText', false, ' Smith');
  const focus = document.activeElement.id;
  const message = await until(() => document.getElementById('app-toast')?.textContent, 'the message about the name');
  await realKey('Escape');
  await pause(400);
  return {
    focus, field: speakerField().value, told: message.includes('Could not save the name “John” for Speaker 1 in “Recording 2”'),
    stored: recording.ai.diarization.speakerNames, open: [isPanelOpen(), currentMeetingId],
  };
}

/** Without a hand on the mouse: the focus goes into the panel, Tab to its fields, and Escape closes only the panel. */
async function speakersFromTheMenuByKeyboard() {
  await openOnHome('r2');
  const on = () => document.activeElement.id;
  const open = async () => {
    menuButton().focus();
    await realKey('Enter');
    await until(() => document.getElementById('recording-menu').contains(document.activeElement), 'the focus in the menu');
    await realKey('Enter');
    await until(() => isPanelOpen() && document.getElementById('history-speaker-bar').contains(document.activeElement), 'the focus in the panel');
  };
  await open();
  const opened = [isPanelOpen(), document.getElementById('history-speaker-bar').contains(document.activeElement)];
  // A redraw keeps the focus inside, so Escape still belongs to the panel.
  await refreshMeetingDetails('r2');
  const redrawn = [isPanelOpen(), document.getElementById('history-speaker-bar').contains(document.activeElement)];
  await realKey('Escape');
  const closed = [isPanelOpen(), on(), currentMeetingId];
  await open();
  await realKey('Tab');
  const tabbed = [isPanelOpen(), on()];
  await realKey('Escape');
  return { opened, redrawn, closed, tabbed, closedAgain: [isPanelOpen(), on(), currentMeetingId] };
}
speakersFromTheMenuByKeyboard.size = [820, 900];

/** The button of the panel goes into the menu when the window gets narrow. */
async function narrowingWithThePanelOpen() {
  await openOnHome('r2');
  openNameField();
  document.execCommand('insertText', false, 'Maya');
  await resize(1240);
  const { bottom } = document.getElementById('history-speaker-toggle').getBoundingClientRect();
  const stays = [isPanelOpen(), Math.round(document.getElementById('history-speaker-bar').getBoundingClientRect().top - bottom)];
  await resize(820);
  await until(() => window.__recordingView.library.get('r2').ai.diarization.speakerNames['Speaker 1'] === 'Maya', 'the typed name');
  return { stays, open: isPanelOpen(), focus: document.activeElement.id, recording: currentMeetingId };
}

/** The menu of a row hangs at its button, or it is closed. */
async function rowMenuAsThePageChanges() {
  await touchScreen();
  const errors = [];
  window.addEventListener('error', (event) => errors.push(event.message));
  const menu = document.getElementById('recording-row-menu');
  const open = (id) => {
    const button = rowOf(id).querySelector('.recording-row-more');
    button.focus();
    button.click();
    return menu.matches(':popover-open');
  };
  const now = () => [menu.matches(':popover-open'), document.activeElement.closest('.recording-row')?.dataset.meetingId, document.activeElement.classList.contains('recording-row-more')];
  const seenThen = { opened: open('r5') };
  await resize(1100);
  seenThen.resized = now();
  // A step of another row leaves it alone.
  queue([{ meetingId: 'r2', title: 'Recording 2', status: 'active', phase: 'transcribing', percent: 5 }]);
  await pause(30);
  open('r5');
  queue([{ meetingId: 'r2', title: 'Recording 2', status: 'active', phase: 'transcribing', percent: 6 }]);
  await pause(30);
  seenThen.stepOfAnother = menu.matches(':popover-open');
  // A new recording comes on top, and the row moves down.
  const { library } = window.__recordingView;
  const older = [...library];
  library.clear();
  // Main lists the newest first.
  library.set('new', { ...structuredClone(older[1][1]), id: 'new', title: 'New', date: '2026-12-27T10:15:00' });
  older.forEach(([id, meeting]) => library.set(id, meeting));
  await loadMeetingHistory();
  await pause(30);
  seenThen.pushedDown = now();
  // Its own row gets something else to do.
  open('r6');
  queue([{ meetingId: 'r6', title: 'Recording 6', status: 'active', phase: 'transcribing', percent: 5 }]);
  await pause(30);
  seenThen.changed = now();
  return { ...seenThen, errors };
}

/** Rename in a row whose recording takes long to read. */
async function renamingWhileItIsRead() {
  let read;
  const usual = answerWith({ getMeeting: async (id) => { await new Promise((resolve) => { read = resolve; }); return usual.getMeeting(id); } });
  rowOf('r5').querySelector('.recording-row-rename').click();
  const input = document.getElementById('meeting-title-input');
  await until(() => document.activeElement === input, 'the title field before the text is there');
  const early = document.querySelectorAll('.history-transcript-segment').length;
  document.execCommand('insertText', false, 'Typed early');
  await until(() => read, 'the read');
  read();
  await until(() => document.querySelectorAll('.history-transcript-segment').length > 0, 'the text');
  await pause(80);
  return { early, value: input.value, focus: document.activeElement === input };
}

/** The percentage goes on between the press and the release, on the row and on its Cancel, in both lists. */
async function pressingARunningRow() {
  const step = (percent, status = 'active') => queue([{ meetingId: 'r5', title: 'Recording 5', status, phase: 'transcribing', percent }]);
  const press = async (selector, whilePressed) => {
    const element = rowOf('r5').querySelector(selector);
    await mouse('mouseMoved', middleOf(element));
    await mouse('mousePressed', middleOf(element));
    whilePressed();
    await mouse('mouseReleased', middleOf(element));
    await pause(120);
  };
  const results = {};
  for (const tab of ['record', 'history']) {
    await goTo(tab);
    step(5);
    await press('.recording-row-open', () => step(6));
    const row = rowOf('r5');
    results[tab] = [
      currentMeetingId, row.querySelector('.recording-row-state').textContent, row.querySelector('.recording-row-open').getAttribute('aria-label').includes('6%'),
      row.querySelector('.recording-row-progress').style.getPropertyValue('--done'),
    ];
    window.__recordingView.calls.length = 0;
    await press('.recording-row-actions button', () => step(7));
    results[tab].push(callsOf('cancelPendingTranscription').map(([, { meetingId }]) => meetingId));
    await closeRecording();
  }
  // The step that has no percentage takes the line away.
  step(null);
  results.line = Boolean(rowOf('r5').querySelector('.recording-row-progress'));
  return results;
}

/** Main ended the capture and saved it. Its transcript is the first one, as after Stop. */
async function newRecordingThatMainSaved() {
  const { library, listeners } = window.__recordingView;
  const stored = library.get('r3');
  const { transcript } = library.get('r2');
  Object.assign(stored, { transcriptionStatus: 'pending', transcriptionError: undefined });
  await loadMeetingHistory();
  await goTo('record');
  setRecordingState('recording');
  listeners.onRecordingSavedDuringQuit({ audioPath: stored.audioPath, duration: 60, message: 'Saved.', alert: true });
  await until(() => recordingState === 'idle' && document.querySelector('.record-result-text'), 'the news of the save');
  await pause(60);
  queue([{ meetingId: 'r3', title: 'Recording 3', status: 'active' }]);
  Object.assign(stored, { transcriptionStatus: 'completed', transcript });
  queue([{ meetingId: 'r3', title: 'Recording 3', status: 'ready' }]);
  await pause(300);
  return { open: currentMeetingId, shown: isRecordingViewShown() && document.querySelectorAll('.history-transcript-segment').length > 0 };
}

/** A message on Home opens its place far down in Settings. Only the page inside scrolls, never the window around it. */
async function openingAPlaceInSettings() {
  const results = {};
  for (const [name, open] of Object.entries({
    speakers: openSettingsAtDiarizationAddon, summary: openSettingsAtSummaryAddon, transcription: openSettingsAtTranscription,
  })) {
    await goTo('record');
    open();
    await pause(700);
    results[name] = [document.querySelector('.container').scrollTop, Math.round(document.querySelector('.rail-logo').getBoundingClientRect().top)];
  }
  return results;
}

/** A time in a summary plays its moment, by the keyboard and by the mouse, and nothing but the sound moves. */
async function playingFromTheSummary() {
  const point = (time) => `- Point. (Timestamp: ${time})`;
  const text = ['## Decisions', ...Array.from({ length: 40 }, () => point('05:00')), '- Two. (Timestamps: 00:20, 00:40, 05:00)', '- כתבו. (Timestamp: 00:30)'].join('\n');
  await change('r1', { summary: text });
  await openRecording('r1');
  await soundLoaded();
  document.getElementById('history-summary-tab-btn').click();
  const box = document.getElementById('meeting-summary');
  const audio = document.getElementById('audio-player');
  const times = [...box.querySelectorAll('.summary-time')];
  times[0].focus();
  await nextPictures();
  const transcript = document.getElementById('meeting-transcript');
  const places = () => [box.scrollTop, transcript.scrollTop, document.scrollingElement.scrollTop, activeHistoryDetailTab].join();
  const before = places();
  const results = { names: times.map((time) => time.getAttribute('aria-label')), scrolled: box.scrollTop > 0, heard: [] };
  const look = async (from) => {
    await until(() => !audio.paused && audio.currentTime >= from && audio.currentTime < from + 5, `the sound at ${from}`);
    results.heard.push([from, document.activeElement?.textContent, places() === before]);
  };
  await realKey('Enter');
  await look(20);
  await realKey('Tab');
  await realKey('Enter');
  await look(40);
  const middle = middleOf(times[2]);
  await mouse('mousePressed', middle);
  await mouse('mouseReleased', middle);
  await look(30);
  audio.pause();
  const range = document.createRange();
  range.selectNodeContents(times[0].closest('li'));
  getSelection().removeAllRanges();
  getSelection().addRange(range);
  results.selected = getSelection().toString();
  return results;
}

module.exports = {
  playingFromTheSummary,
  openingAPlaceInSettings,
  typingOnAfterARedraw, typingAsANewTranscriptComes, speakersFromTheMenuByKeyboard, narrowingWithThePanelOpen,
  rowMenuAsThePageChanges, renamingWhileItIsRead, pressingARunningRow, newRecordingThatMainSaved,
};
Object.defineProperty(module.exports, 'tools', { value: tools, enumerable: false });
