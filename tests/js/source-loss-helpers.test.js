'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { MIC_LOST_MS, getMicAudioState, getSourceLossView, withoutLostLevels } = require('../../src/renderer/source-loss-helpers');

const view = (options) => getSourceLossView({ captureMode: 'mic-and-desktop', micState: 'arriving', ...options });
const NONE = { mic: false, desktop: false, text: '' };

test('one message tells whether microphone audio arrives, stands still or is lost', () => {
  const cases = [[undefined, 'arriving'], [0, 'arriving'], [1, 'still'], [MIC_LOST_MS - 1, 'still'], [MIC_LOST_MS, 'lost'], [600000, 'lost']];
  for (const [micOverdueMs, state] of cases) assert.equal(getMicAudioState({ mic: 0.5, desktop: 0.5, micOverdueMs }), state, String(micOverdueMs));
  assert.equal(getMicAudioState({ mic: 0, desktop: 0 }), 'arriving', 'a recorder that does not know the field');
  assert.equal(getMicAudioState(null), 'arriving');
});

test('a lost microphone is told with what is really still recorded', () => {
  const still = 'No audio detected from your microphone. Desktop audio is still being recorded. Check the microphone.';
  const nothing = 'No audio detected from your microphone. Nothing is being recorded. Check the microphone.';
  const lost = (options) => view({ micState: 'lost', ...options });
  assert.deepEqual(lost(), { mic: true, desktop: false, text: still });
  assert.deepEqual(lost({ captureMode: 'mic-only' }), { mic: true, desktop: false, text: nothing });
  assert.deepEqual(lost({ mutedSources: { desktop: true } }), { mic: true, desktop: false, text: nothing });
  assert.deepEqual(lost({ desktopDegraded: true }), { mic: true, desktop: false, text: nothing }, 'recorded without desktop audio by choice');
  assert.deepEqual(lost({ desktopDegraded: true, desktopFailed: true }), { mic: true, desktop: true, text: nothing });
  assert.deepEqual(view({ micState: 'still' }), NONE);
});

test('a muted microphone shows neither the sentence nor a lost trace', () => {
  assert.deepEqual(view({ micState: 'lost', mutedSources: { mic: true } }), NONE);
  assert.deepEqual(view({ micState: 'lost', captureMode: 'mic-only', mutedSources: { mic: true } }), NONE);
});

test('failed desktop audio is told, desktop audio that was left out by choice is not', () => {
  const failed = { desktopDegraded: true, desktopFailed: true };
  assert.deepEqual(view(failed), { mic: false, desktop: true, text: 'Desktop audio is not being recorded. The microphone is still being recorded.' });
  assert.deepEqual(view({ ...failed, mutedSources: { mic: true } }), { mic: false, desktop: true, text: 'Desktop audio is not being recorded. The microphone is muted. Nothing is being recorded.' });
  assert.deepEqual(view({ ...failed, micState: 'lost', mutedSources: { mic: true } }).text, 'Desktop audio is not being recorded. The microphone is muted. Nothing is being recorded.');
  assert.deepEqual(view({ desktopDegraded: true }), NONE);
  assert.deepEqual(view({ desktopFailed: true }), NONE, 'a warning alone does not end a source');
  assert.deepEqual(view({ ...failed, captureMode: 'mic-only' }), NONE);
  assert.deepEqual(view({ ...failed, captureMode: 'desktop-only' }).text, '', 'such a recording ends by itself');
});

test('a source whose audio does not arrive has no level to draw', () => {
  const levels = { mic: 0.5, desktop: 0.25, sessionId: 1 };
  assert.equal(withoutLostLevels(levels, 'arriving', NONE), levels, 'nothing is changed or copied');
  assert.deepEqual(withoutLostLevels(levels, 'still', NONE), { desktop: 0.25, sessionId: 1 });
  assert.deepEqual(withoutLostLevels(levels, 'lost', { mic: true, desktop: true }), { sessionId: 1 });
  assert.deepEqual(withoutLostLevels(levels, 'arriving', { desktop: true }), { mic: 0.5, sessionId: 1 });
  assert.equal(withoutLostLevels(null, 'arriving', NONE), null);
});
