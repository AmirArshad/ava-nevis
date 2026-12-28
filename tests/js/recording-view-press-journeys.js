'use strict';

/*
 * Journeys that need real keys, real presses and another window size: `input` hands them to Chromium itself.
 * They run in the page beside those of recording-view-journeys.js, with the same tools.
 */

const tools = {
  input: function input(method, params) { return window.__recordingView.input(method, params); },
  realKey: async function realKey(key, modifiers = 0) {
    const windowsVirtualKeyCode = { Tab: 9, Enter: 13, Escape: 27 }[key];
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
    await input('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
    await until(() => window.innerWidth === width, `a window of ${width}`);
    await pause(60);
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
    await realKey('Enter');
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

module.exports = {
  typingOnAfterARedraw, typingAsANewTranscriptComes, speakersFromTheMenuByKeyboard, narrowingWithThePanelOpen,
};
Object.defineProperty(module.exports, 'tools', { value: tools, enumerable: false });
