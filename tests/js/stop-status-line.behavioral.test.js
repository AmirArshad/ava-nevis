'use strict';

/** No line that a recorder printed reaches the status line: it shows the stages of saving and plain sentences. */

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadRendererPage } = require('./renderer-page-helpers');

function open(recordingState) {
  const listeners = {};
  const log = [];
  const listen = (name) => (callback) => { listeners[name] = callback; return () => {}; };
  const { page, byId, set } = loadRendererPage({
    electronAPI: Object.fromEntries(['onRecordingProgress', 'onRecordingInitProgress', 'onAudioLevels', 'onRecordingWarning', 'onRecordingFailed']
      .map((name) => [name, listen(name)])),
  });
  page.addLog = (message) => { log.push(message); };
  page.setupRecordingProgressEvents();
  page.setupCaptureEvents();
  set({ recordingState });
  return { listeners, log, status: () => byId('status-text').textContent };
}

test('while the recording is saved, a line of the recorder is only written to the log', () => {
  const page = open('stopping');
  page.listeners.onRecordingProgress('Mixing audio…');
  const raw = 'ALSA lib pcm.c:2664:(snd_pcm_open_noupdate) Unknown PCM /home/robin/.asoundrc';
  page.listeners.onRecordingProgress({ message: raw, logOnly: true });
  assert.equal(page.status(), 'Mixing audio…');
  assert.deepEqual(page.log, ['Mixing audio…', raw]);
});

test('a warning before the recording starts says what is lost, without the text of an exception', () => {
  const page = open('countdown');
  const message = 'Desktop audio recording failed: [Errno -9999] Unanticipated host error';
  page.listeners.onRecordingWarning({ code: 'DESKTOP_RECORDING_FAILED', message, level: 'warning' });
  assert.equal(page.status(), 'Desktop audio is no longer recorded.');
  assert.ok(page.log.some((line) => line.includes(message)));
});
