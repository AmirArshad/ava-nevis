'use strict';

/** The messages about a recording that failed: how long they stay, and what a newer recording does to them. */

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadRendererPage } = require('./renderer-page-helpers');

/** The page while the Record screen is not open. `said` is the error and the other message on the screen. */
function open() {
  const loaded = loadRendererPage();
  const { page, document, byId, set } = loaded;
  const toast = byId('app-toast');
  for (const name of ['button-icon', 'button-text']) {
    const part = document.createElement('span');
    part.className = name;
    byId('record-btn').append(part);
  }
  set({ recordingHydrated: true, isInitializing: false, recordingState: 'idle' });
  document.hasFocus = () => true;
  const shown = [];
  const { showAppToast } = page;
  page.showAppToast = (message, ...rest) => { shown.push(message); return showAppToast(message, ...rest); };
  return {
    ...loaded, shown,
    said: () => ['alert', 'status'].map((role) => toast.querySelector(`[role="${role}"]`).textContent),
    leave: () => { document.hasFocus = () => false; },
    comeBack: () => {
      shown.length = 0;
      document.hasFocus = () => true;
      page.fire('focus');
      return shown.slice();
    },
    /** A start that gets as far as `states` says. */
    start: (...states) => {
      page.createStartAttempt();
      for (const state of states) page.setRecordingState(state);
    },
  };
}

const RECORDS = ['starting', 'countdown', 'recording'];
const FAILURES = {
  'a message about the stop': (page) => page.setTranscriptMessage('The recording could not be saved.', true),
  'a recording that ended with an error': (page) => page.reportFailedRecording('The recording could not be saved.', 'log'),
};

for (const [name, fail] of Object.entries(FAILURES)) {
  test(`the next recording closes the failure message of the one before it: ${name}`, () => {
    const view = open();
    fail(view.page);
    assert.deepEqual(view.said(), ['The recording could not be saved.', '']);
    view.start(...RECORDS);
    assert.deepEqual(view.said(), ['', '']);
  });
}

test('a start that records nothing, and a stop that failed, leave the failure message', () => {
  for (const states of [['starting', 'idle'], ['starting', 'countdown', 'idle']]) {
    const view = open();
    view.page.setTranscriptMessage('It failed.', true);
    view.start(...states);
    assert.deepEqual(view.said(), ['It failed.', ''], states.join(' '));
  }
  const view = open();
  view.start(...RECORDS);
  view.page.setRecordingState('stopping');
  view.page.setTranscriptMessage('It is still running.', true);
  view.page.setRecordingState('recording');
  assert.deepEqual(view.said(), ['It is still running.', '']);
});

test('a failure message that was missed is not shown after the next recording has begun', () => {
  const view = open();
  view.leave();
  view.page.setTranscriptMessage('It failed.', true);
  view.page.showAppToast('Another error.', 'error');
  view.start(...RECORDS);
  assert.deepEqual(view.comeBack(), []);
  assert.deepEqual(view.said(), ['Another error.', '']);
});

test('a failure message that was shown again after a return is closed too', () => {
  const view = open();
  view.leave();
  view.page.setTranscriptMessage('It failed.', true);
  view.page.showAppToast('Saved.', 'error');
  view.byId('app-toast').querySelectorAll('button').find((item) => item.getAttribute('aria-label') === 'Dismiss message').click();
  assert.deepEqual(view.comeBack(), ['It failed.']);
  view.start(...RECORDS);
  assert.deepEqual(view.said(), ['', '']);
});

test('an error that was missed keeps its details when another error is open at the return', () => {
  const view = open();
  view.leave();
  view.page.setTranscriptMessage('It failed.', true, 'raw text 1');
  view.page.showAppToast('Could not rename.', 'error', undefined, { details: 'raw text 2' });
  assert.deepEqual(view.comeBack(), ['It failed.']);
  assert.deepEqual(view.said(), ['Could not rename.', 'It failed.']);
  assert.deepEqual(view.byId('app-toast').querySelectorAll('pre').map((item) => item.textContent), ['raw text 2', 'raw text 1']);
  // The next recording closes the one that spoke of the last, and only that.
  view.start(...RECORDS);
  assert.deepEqual(view.said(), ['Could not rename.', '']);
});

test('the next recording leaves a warning, a storage notice and its own messages', () => {
  const warned = open();
  warned.page.showRecordingAlert('No microphone audio.', 'warning');
  warned.start(...RECORDS);
  assert.deepEqual(warned.said(), ['', 'No microphone audio.'], 'a lost source');

  // The words of the storage notice are a message of their own: their audio still waits.
  const full = open();
  full.page.showRecordingAlert('Recording not saved. Storage is full.');
  full.start(...RECORDS);
  assert.deepEqual(full.said(), ['Recording not saved. Storage is full.', '']);

  const own = open();
  own.page.setTranscriptMessage('The old one failed.', true);
  own.start(...RECORDS);
  own.page.setTranscriptMessage('This recording has only your microphone.', true);
  assert.deepEqual(own.said(), ['This recording has only your microphone.', '']);

  // Another error took its place, and closing the old one must not close that.
  const replaced = open();
  replaced.page.setTranscriptMessage('It failed.', true);
  replaced.page.showAppToast('Could not rename.', 'error');
  replaced.start(...RECORDS);
  assert.deepEqual(replaced.said(), ['Could not rename.', '']);
});
