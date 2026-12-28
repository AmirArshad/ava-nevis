'use strict';

/** What the Record card says and draws when the audio of a source does not arrive, from the recorder's line on. */

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadRendererPage, plain } = require('./renderer-page-helpers');
const { parseRecorderMessageLine } = require('../../src/main-process-helpers');

const MIC_LOST = 'No microphone audio is arriving. Desktop audio is still being recorded. Check the microphone.';
const ALL_LOST = 'No microphone audio is arriving. Nothing is being recorded. Check the microphone.';
const DESKTOP_LOST = 'Desktop audio is not being recorded. The microphone is still being recorded.';
const NO_AUDIO = 'No audio being recorded';
const LATE = { code: 'DESKTOP_AUDIO_FAILED', message: 'Lost.' };

function open() {
  const listeners = {};
  const listen = (name) => (handler) => { (listeners[name] ||= []).push(handler); return () => {}; };
  const names = ['onAudioLevels', 'onRecordingMuteStateChanged', 'onRecordingWarning', 'onRecordingFailed'];
  const loaded = loadRendererPage({ electronAPI: Object.fromEntries(names.map((name) => [name, listen(name)])) });
  const { page, run, set } = loaded;
  const drawn = { levels: null, lost: { mic: false, desktop: false } };
  let announced = 0;
  set({ audioVisualizer: {
    start: () => { drawn.lost = { mic: false, desktop: false }; }, stop() {}, setSourceMuted() {},
    setSourceLost: (id, lost) => { drawn.lost[id] = lost; },
    updateLevels: (levels) => { drawn.levels = plain(levels); },
  } });
  for (const name of ['button-icon', 'button-text']) {
    const part = page.document.createElement('span');
    part.className = name;
    loaded.byId('record-btn').append(part);
  }
  page.setupCaptureEvents();
  const line = run('ensureRecordCardLines().sourceLoss');
  const { replaceChildren } = line;
  line.replaceChildren = (...nodes) => { announced += 1; replaceChildren(...nodes); };
  const status = loaded.byId('status-text');
  const textContent = Object.getOwnPropertyDescriptor(status, 'textContent');
  let statusWrites = 0;
  Object.defineProperty(status, 'textContent', { configurable: true, get: () => textContent.get.call(status), set: (text) => { statusWrites += 1; textContent.set.call(status, text); } });
  const canvas = loaded.byId('mic-waveform');
  const { setAttribute } = canvas;
  let labelWrites = 0;
  canvas.setAttribute = (name, value) => { if (name === 'aria-label') labelWrites += 1; setAttribute(name, value); };
  const send = (name, payload) => listeners[name].forEach((handler) => handler(payload));
  let session = 0;
  return {
    ...loaded, drawn, send,
    /** Starts a recording as the answer of main does. `warnings` come before it. */
    record({ mode = 'mic-and-desktop', warnings = [], ...answer } = {}) {
      session += 1;
      page.setRecordingState('initializing');
      warnings.forEach((warning) => send('onRecordingWarning', { ...warning, sessionId: session }));
      set({ activeRecordingSessionId: session, activeCaptureMode: mode });
      page.showRecordingStarted({ startedAt: 1, ...answer }, mode);
    },
    /** One line of the recorder, through the parser of the main process. */
    levels: (fields = {}) => send('onAudioLevels', { ...parseRecorderMessageLine(JSON.stringify({ type: 'levels', mic: 0.5, desktop: 0.25, ...fields })).payload, sessionId: session }),
    warn: (warning) => send('onRecordingWarning', { ...warning, sessionId: session }),
    degrade: () => send('onRecordingMuteStateChanged', { sessionId: session, mutedSources: {}, desktopDegraded: true }),
    mute: (mutedSources) => page.applyAuthoritativeMuteState(mutedSources),
    text: () => line.textContent,
    announced: () => announced,
    status: () => status.textContent,
    /** The chip is amber while its dot has this class. */
    isAmber: () => loaded.byId('status-indicator').classList.contains('no-audio'),
    statusWrites: () => statusWrites,
    label: (source = 'mic') => loaded.byId(`${source}-waveform`).getAttribute('aria-label'),
    labelWrites: () => labelWrites,
  };
}

test('a microphone that stops is told once, drawn as lost, and is back with its first audio', () => {
  const p = open();
  p.record();
  p.levels({ micOverdueMs: 0 });
  assert.deepEqual([p.text(), p.drawn.levels.mic, p.drawn.lost], ['', 0.5, { mic: false, desktop: false }]);
  p.levels({ micOverdueMs: 59 });
  assert.deepEqual([p.text(), 'mic' in p.drawn.levels, p.drawn.levels.desktop], ['', false, 0.25]);
  p.levels({ micOverdueMs: 4999 });
  assert.equal(p.text(), '');
  const before = p.announced();
  for (const micOverdueMs of [5000, 5200, 5400, 90000]) p.levels({ micOverdueMs });
  assert.deepEqual([p.text(), p.drawn.lost, 'mic' in p.drawn.levels], [MIC_LOST, { mic: true, desktop: false }, false]);
  assert.equal(p.announced() - before, 1, 'a screen reader hears it once');
  p.levels({ micOverdueMs: 0 });
  assert.deepEqual([p.text(), p.drawn.lost.mic, p.drawn.levels.mic], ['', false, 0.5]);
});

test('mute hides a loss, and a source that is still lost shows it at once when it is unmuted', () => {
  const p = open();
  p.record();
  p.levels({ micOverdueMs: 6000 });
  p.mute({ mic: true });
  assert.deepEqual([p.text(), p.drawn.lost.mic], ['', false]);
  assert.equal(p.byId('mic-mute-btn').getAttribute('aria-pressed'), 'true');
  p.levels({ mic: 0, micOverdueMs: 6200 });
  assert.equal(p.text(), '');
  assert.equal(p.byId('mic-mute-btn').getAttribute('aria-pressed'), 'true', 'a loss does not unmute');
  p.mute({});
  assert.deepEqual([p.text(), p.drawn.lost.mic], [MIC_LOST, true]);
  p.mute({ desktop: true });
  assert.equal(p.text(), ALL_LOST);
  p.mute({ mic: true });
  p.levels({ micOverdueMs: 0 });
  p.mute({});
  assert.equal(p.text(), '', 'it came back while it was muted');
});

test('the status text names no source while the microphone is shown as lost, and says when nothing is recorded', () => {
  const p = open();
  p.record();
  p.levels({ micOverdueMs: 4999 });
  assert.equal(p.status(), 'Recording mic + desktop audio…', 'not lost yet');
  p.levels({ micOverdueMs: 5000 });
  assert.deepEqual([p.text(), p.status()], [MIC_LOST, 'Recording…']);
  const before = p.statusWrites();
  for (const micOverdueMs of [5200, 5400, 90000]) p.levels({ micOverdueMs });
  assert.equal(p.statusWrites(), before, 'a message that changes nothing writes nothing');
  p.levels({ micOverdueMs: 0 });
  assert.deepEqual([p.text(), p.status()], ['', 'Recording mic + desktop audio…']);

  p.levels({ micOverdueMs: 6000 });
  p.mute({ mic: true });
  assert.equal(p.status(), 'Recording desktop audio (mic muted)…');
  p.mute({ desktop: true });
  assert.deepEqual([p.text(), p.status(), p.isAmber()], [ALL_LOST, NO_AUDIO, true]);
  p.mute({});
  assert.deepEqual([p.text(), p.status(), p.isAmber()], [MIC_LOST, 'Recording…', false]);
  p.degrade();
  p.warn(LATE);
  assert.deepEqual([p.text(), p.status(), p.isAmber()], [ALL_LOST, NO_AUDIO, true]);
  p.levels({ micOverdueMs: 0 });
  assert.deepEqual([p.text(), p.status(), p.isAmber()], [DESKTOP_LOST, 'Recording mic only…', false]);
});

test('the chip of a microphone recording says that no audio is recorded, while Stop and the recording go on', () => {
  const p = open();
  p.set({ recordingHydrated: true });
  p.record({ mode: 'mic-only' });
  p.levels({ micOverdueMs: 4999 });
  assert.deepEqual([p.status(), p.isAmber()], ['Recording mic only…', false]);
  const before = [p.statusWrites(), p.announced()];
  for (const micOverdueMs of [5000, 5200, 90000]) p.levels({ micOverdueMs });
  assert.deepEqual([p.text(), p.status(), p.isAmber()], [ALL_LOST, NO_AUDIO, true]);
  assert.deepEqual([p.statusWrites() - before[0], p.announced() - before[1]], [1, 1], 'each is written once');
  const { className, disabled, textContent } = p.byId('record-btn');
  assert.deepEqual([className, disabled, textContent], ['record-button recording', false, '■Stop']);
  assert.deepEqual([p.run('recordingState'), p.run('recordingStartTime')], ['recording', 1]);

  p.mute({ mic: true });
  assert.deepEqual([p.text(), p.status(), p.isAmber()], ['', 'Recording muted (silence)…', false]);
  p.mute({});
  assert.deepEqual([p.status(), p.isAmber()], [NO_AUDIO, true]);
  p.levels({ micOverdueMs: 59 });
  assert.deepEqual([p.text(), p.status(), p.isAmber()], ['', 'Recording mic only…', false], 'it goes with the line');
});

test('the label of the top bar, the only sign on other pages, follows the audio at once and is written once', () => {
  const p = open();
  const label = p.byId('recording-presence-label');
  const pill = p.byId('recording-presence');
  const textContent = Object.getOwnPropertyDescriptor(label, 'textContent');
  let writes = 0;
  Object.defineProperty(label, 'textContent', { configurable: true, get: () => textContent.get.call(label), set: (text) => { writes += 1; textContent.set.call(label, text); } });
  const shown = () => [label.textContent, pill.classList.contains('no-audio'), pill.classList.contains('recording')];
  p.record({ mode: 'mic-only' });
  p.levels({ micOverdueMs: 0 });
  assert.deepEqual(shown(), ['Recording', false, true]);
  const before = writes;
  for (const micOverdueMs of [5000, 5200, 90000]) { p.levels({ micOverdueMs }); p.page.updateRecordingPresenceUI(); }
  assert.deepEqual(shown(), [NO_AUDIO, true, false]);
  assert.equal(writes - before, 1, 'a screen reader hears it once');
  p.mute({ mic: true });
  assert.deepEqual(shown(), ['Recording · Muted', false, false]);
  p.mute({});
  assert.deepEqual(shown(), [NO_AUDIO, true, false]);
  p.levels({ micOverdueMs: 0 });
  assert.deepEqual(shown(), ['Recording', false, true], 'back with the first audio');

  p.record();
  p.levels({ micOverdueMs: 6000 });
  assert.deepEqual(shown(), ['Recording', false, true], 'desktop audio is still recorded');
  p.degrade();
  assert.deepEqual(shown(), [NO_AUDIO, true, false]);
  p.page.setRecordingState('stopping');
  assert.deepEqual(shown(), ['Finishing recording…', false, false]);
});

test('a muted microphone beside failed desktop audio says that nothing is recorded, on every page', () => {
  const p = open();
  p.record();
  p.degrade();
  p.warn(LATE);
  p.mute({ mic: true });
  p.levels({ mic: 0, micOverdueMs: 9000 });
  assert.match(p.text(), /The microphone is muted\. Nothing is being recorded\.$/);
  const presence = () => p.byId('recording-presence-label').textContent;
  assert.deepEqual([p.status(), p.isAmber(), presence()], [NO_AUDIO, true, NO_AUDIO]);
  p.levels({ micOverdueMs: 0 });
  p.mute({});
  assert.deepEqual([p.status(), p.isAmber(), presence()], ['Recording mic only…', false, 'Recording']);

  // The failure can also come after the mute, and its warning after its state.
  const later = open();
  later.record();
  later.mute({ mic: true });
  later.send('onRecordingMuteStateChanged', { sessionId: 1, mutedSources: { mic: true }, desktopDegraded: true });
  assert.equal(later.status(), 'Recording muted (silence)…');
  later.warn(LATE);
  assert.deepEqual([later.status(), later.isAmber(), later.byId('recording-presence-label').textContent], [NO_AUDIO, true, NO_AUDIO]);

  // Desktop audio that was left out by choice is no failure: the mute says it all.
  const chosen = open();
  chosen.record({ desktopDegraded: true });
  chosen.mute({ mic: true });
  assert.deepEqual([chosen.status(), chosen.isAmber()], ['Recording muted (silence)…', false]);
});

test('the level display of the microphone is not called live while the line names the microphone', () => {
  const LIVE = 'Live microphone input level';
  const LOST = 'Microphone input level: no audio arriving';
  const p = open();
  p.record();
  p.levels({ micOverdueMs: 4999 });
  assert.equal(p.label(), LIVE, 'not lost yet');
  let before = p.labelWrites();
  for (const micOverdueMs of [5000, 5200, 90000]) p.levels({ micOverdueMs });
  assert.deepEqual([p.text(), p.label(), p.labelWrites() - before], [MIC_LOST, LOST, 1]);
  p.page.syncSourceMuteControlsUI();
  assert.equal(p.labelWrites() - before, 1, 'the same label is not written again');

  p.mute({ mic: true });
  assert.equal(p.label(), 'Microphone muted');
  p.levels({ mic: 0, micOverdueMs: 91000 });
  assert.equal(p.label(), 'Microphone muted');
  p.mute({});
  assert.equal(p.label(), LOST, 'it is still lost');
  before = p.labelWrites();
  p.levels({ micOverdueMs: 0 });
  p.levels({ micOverdueMs: 0 });
  assert.deepEqual([p.label(), p.labelWrites() - before], [LIVE, 1]);

  p.degrade();
  p.warn(LATE);
  p.levels({ micOverdueMs: 6000 });
  assert.deepEqual([p.label(), p.label('desktop')], [LOST, 'Desktop audio input unavailable']);
  p.page.setRecordingState('stopping');
  assert.equal(p.label(), LIVE, 'the end takes the loss back with the line');
});

test('other words in the status text win over the lost microphone as they win today', () => {
  const p = open();
  p.record({ mode: 'mic-only' });
  p.levels({ micOverdueMs: 6000 });
  assert.equal(p.status(), NO_AUDIO);
  p.warn({ type: 'heartbeat_lost', message: 'Quiet.' });
  assert.deepEqual([p.status(), p.isAmber()], ['Warning: Recording may be paused', false]);
  p.levels({ micOverdueMs: 9000 });
  assert.deepEqual([p.status(), p.isAmber()], [NO_AUDIO, true]);
  p.warn({ type: 'heartbeat_lost', message: 'Quiet.' });
  p.levels({ micOverdueMs: 0 });
  assert.equal(p.status(), 'Recording mic only…');
  for (const [state, text] of [['stopping', 'Saving recording…'], ['cancelling', 'Discarding recording…']]) {
    p.levels({ micOverdueMs: 9000 });
    p.page.setRecordingState(state);
    assert.deepEqual([p.status(), p.isAmber()], [text, false]);
    p.levels({ micOverdueMs: 9200 });
    assert.deepEqual([p.status(), p.isAmber()], [text, false], 'a message that comes late');
    p.page.setRecordingState('idle');
    assert.equal(p.status(), 'Ready');
    p.record({ mode: 'mic-only' });
    assert.equal(p.status(), 'Recording mic only…', 'the next recording starts clean');
  }
});

test('silence from the recorder proves nothing: a hidden window waits for the first message', () => {
  const p = open();
  p.record();
  p.levels({ micOverdueMs: 0 });
  // Minutes without a message, then the first one after the return.
  p.page.syncSourceMuteControlsUI();
  assert.equal(p.text(), '');
  p.levels({ micOverdueMs: 200000 });
  assert.equal(p.text(), MIC_LOST);
  p.page.syncSourceMuteControlsUI();
  p.levels({ micOverdueMs: 0 });
  assert.equal(p.text(), '');
});

test('the end of a recording clears the line and the next one starts clean', () => {
  for (const state of ['stopping', 'cancelling', 'idle']) {
    const p = open();
    p.record();
    p.levels({ micOverdueMs: 7000 });
    p.page.setRecordingState(state);
    assert.deepEqual([p.text(), p.drawn.lost.mic], ['', false], state);
    p.levels({ micOverdueMs: 7200 });
    assert.equal(p.text(), '', 'a message that comes late');
    p.page.setRecordingState('idle');
    p.record();
    assert.deepEqual([p.text(), p.drawn.lost.mic], ['', false], state);
  }
});

test('desktop audio that fails while recording is told', () => {
  const p = open();
  p.record();
  p.levels({ micOverdueMs: 0 });
  p.degrade();
  p.warn(LATE);
  assert.deepEqual([p.text(), p.drawn.lost], [DESKTOP_LOST, { mic: false, desktop: true }]);
  p.levels({ micOverdueMs: 0 });
  assert.deepEqual([p.drawn.levels.mic, 'desktop' in p.drawn.levels], [0.5, false]);
  p.levels({ micOverdueMs: 5000 });
  assert.equal(p.text(), ALL_LOST);
  p.levels({ micOverdueMs: 0 });
  p.mute({ mic: true });
  assert.equal(p.text(), 'Desktop audio is not being recorded. The microphone is muted. Nothing is being recorded.');
  p.page.setRecordingState('stopping');
  p.page.setRecordingState('idle');
  p.record();
  assert.deepEqual([p.text(), p.drawn.lost.desktop], ['', false]);
});

test('desktop audio that could not start is told, and desktop audio left out by choice is not', () => {
  const failed = open();
  failed.record({ warnings: [{ code: 'DESKTOP_START_TIMEOUT', message: 'Slow.' }], desktopDegraded: true, desktopFailedToStart: true });
  assert.deepEqual([failed.text(), failed.drawn.lost.desktop], [DESKTOP_LOST, true]);
  failed.page.setRecordingState('idle');
  failed.record({ desktopDegraded: true });
  assert.deepEqual([failed.text(), failed.drawn.lost.desktop], ['', false], 'the problem of an older recording');

  const chosen = open();
  chosen.record({ warnings: [{ code: 'MIC_BOOST', message: 'Small.' }], desktopDegraded: true });
  chosen.levels({ desktop: 0, micOverdueMs: 0 });
  assert.deepEqual([chosen.text(), chosen.drawn.lost.desktop], ['', false]);
  chosen.levels({ desktop: 0, micOverdueMs: 5000 });
  assert.equal(chosen.text(), ALL_LOST);

  const working = open();
  working.record({ warnings: [{ code: 'DESKTOP_RETRY', message: 'Again.' }] });
  assert.equal(working.text(), '', 'a problem that did not cost the desktop audio');
});

test('a page that is loaded again is told of the failure by main', () => {
  const p = open();
  p.page.showRecordingFromMain({ sessionId: 9, startedAt: 1, captureMode: 'mic-and-desktop', mutedSources: {}, desktopDegraded: true, desktopFailed: true });
  assert.deepEqual([p.text(), p.drawn.lost.desktop], [DESKTOP_LOST, true]);
});

test('a window that did not see the failure does not guess', () => {
  const p = open();
  p.page.showRecordingFromMain({ sessionId: 9, startedAt: 1, captureMode: 'mic-and-desktop', mutedSources: {}, desktopDegraded: true });
  assert.equal(p.text(), '');
});

test('a recorder that does not know the field is shown as before', () => {
  const p = open();
  p.record();
  p.levels();
  assert.deepEqual([p.text(), p.drawn.levels.mic, p.drawn.levels.desktop], ['', 0.5, 0.25]);
  assert.equal('micOverdueMs' in p.drawn.levels, false);
});
