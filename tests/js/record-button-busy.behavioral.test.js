'use strict';

/**
 * The icon of the Record button while the app is busy. The ring is drawn by the style of the
 * `processing` class into an icon that holds nothing, so it is never part of the button's name.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadRendererPage } = require('./renderer-page-helpers');

function open() {
  const { page, set, byId, document } = loadRendererPage();
  const button = byId('record-btn');
  const [icon, text] = ['button-icon', 'button-text'].map((name) => {
    const part = document.createElement('span');
    part.className = name;
    button.append(part);
    return part;
  });
  set({ recordingHydrated: true, isInitializing: false, activeRecordingSessionId: 4 });
  return {
    show(state, countdownValue = 0) { set({ countdownValue }); page.setRecordingState(state); },
    look: () => ({ icon: icon.textContent, text: text.textContent, className: button.className, disabled: button.disabled }),
    /** What a busy state could leave behind. */
    traces: () => [icon.children.length, icon.className, icon.hasAttribute('aria-hidden'), button.children.length],
  };
}

const IDLE = { icon: '▶', text: 'Start Recording', className: 'record-button idle', disabled: false };
const RECORDING = { icon: '■', text: 'Stop', className: 'record-button recording', disabled: false };
const BUSY = [
  ['initializing', 'Initializing…'],
  ['starting', 'Starting…'],
  ['countdown', 'Starting in 3...', 3],
  ['countdown', 'Still starting…'],
  ['stopping', 'Saving…'],
  ['cancelling', 'Discarding…'],
];

test('every busy state shows the ring and its label, and only the label is in the name of the button', () => {
  const button = open();
  for (const [state, text, countdown] of BUSY) {
    button.show(state, countdown);
    assert.deepEqual(button.look(), { icon: '', text, className: 'record-button processing', disabled: true }, state);
  }
});

test('ready and recording look as before, and a busy state leaves nothing behind', () => {
  const button = open();
  const before = button.traces();
  for (const [state, , countdown] of BUSY) {
    for (const [next, look] of [['idle', IDLE], ['recording', RECORDING]]) {
      button.show(state, countdown);
      button.show(next);
      assert.deepEqual(button.look(), look, `${state}, then ${next}`);
      assert.deepEqual(button.traces(), before, `${state}, then ${next}`);
    }
  }
});
