'use strict';

/** The line of the Record card that says, before a start, that the next recording gets no transcript. */

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadRendererPage, settle } = require('./renderer-page-helpers');

const NO_TRANSCRIPT = 'After you stop, the recording is saved without a transcript.';
const CHECK_PARAKEET = `${NO_TRANSCRIPT} Check Settings > Transcription to transcribe it.`;
const BUSY = { status: 'device-unavailable' };
const QWEN = { activeEngine: 'qwen3-asr', qwen3Asr: { modelId: 'qwen3-asr-0.6b' } };
const qwenModel = (fields) => ({ status: 'ready', supported: true, models: [{ id: 'qwen3-asr-0.6b', ...fields }] });

/** The Record screen while it is Ready. */
function open(values = {}) {
  const loaded = loadRendererPage();
  for (const name of ['button-icon', 'button-text']) {
    const part = loaded.document.createElement('span');
    part.className = name;
    loaded.byId('record-btn').append(part);
  }
  loaded.set({ recordingHydrated: true, isInitializing: false, recordingState: 'idle', parakeetEngineStatus: BUSY, ...values });
  const line = () => loaded.page.ensureRecordCardLines().nextStop;
  return {
    ...loaded, line, text: () => line().textContent,
    /** What the page calls after every engine status and every choice in Settings. */
    engineChanged: (changed = {}) => { loaded.set(changed); loaded.page.updateHomeAiAddonCTA(null); },
  };
}

test('the line follows the engine that Start checks, in every state', () => {
  const page = open();
  page.engineChanged();
  assert.equal(page.text(), CHECK_PARAKEET);
  for (const [changed, expected] of [
    // A recording that will be transcribed needs no line.
    [{ parakeetEngineStatus: { status: 'ready' } }, ''],
    // The setup banner says the same for these, so the line does not.
    [{ parakeetEngineStatus: { status: 'repair-required' } }, ''],
    [{ parakeetEngineStatus: { status: 'not-installed' } }, ''],
    [{ parakeetEngineOperation: 'install' }, ''],
    [{ parakeetEngineOperation: null, parakeetEngineStatus: { status: 'unsupported' } }, 'Saves audio on this computer without a transcript.'],
    [{ parakeetEngineStatus: { status: 'ready' }, transcriptionEnginePreferences: QWEN, qwenEngineStatus: qwenModel({ ready: true }) },
      ''],
    [{ qwenEngineStatus: qwenModel({ ready: false }) }, ''],
    // This build leaves Qwen3-ASR out, so nobody can set it up.
    [{ qwenEngineStatus: { status: 'unsupported', supported: false, models: [] } }, `${NO_TRANSCRIPT} Choose another option in Settings > Transcription to transcribe it.`],
    [{ parakeetEngineStatus: { status: 'not-installed' } }, `${NO_TRANSCRIPT} Choose another option in Settings > Transcription to transcribe it.`],
  ]) {
    page.engineChanged(changed);
    assert.equal(page.text(), expected);
  }
});

test('the line offers to set up a model only when Settings has a button for it', () => {
  const blocked = { status: 'not-installed', supported: true, models: [{ id: 'qwen3-asr-1.7b', ready: false, fit: { status: 'needs_more_memory', hardBlocked: true } }, { id: 'qwen3-asr-0.6b', ready: false }] };
  const page = open({ transcriptionEnginePreferences: { activeEngine: 'qwen3-asr', qwen3Asr: { modelId: 'qwen3-asr-1.7b' } }, parakeetEngineStatus: { status: 'ready' }, qwenEngineStatus: blocked });
  page.engineChanged();
  assert.equal(page.text(), `${NO_TRANSCRIPT} Choose another option in Settings > Transcription to transcribe it.`);
  page.engineChanged({ parakeetEngineStatus: { status: 'not-installed' } });
  assert.equal(page.text(), `${NO_TRANSCRIPT} Choose another option in Settings > Transcription to transcribe it.`);
  // The smaller model fits, so it can be set up, and the banner says that.
  page.engineChanged({ transcriptionEnginePreferences: QWEN });
  assert.equal(page.text(), '');
});

test('while the status is not known, the line is empty, also when it was known before', () => {
  const page = open();
  for (const parakeetEngineStatus of [null, { status: 'unknown' }, { status: 'checking' }]) {
    page.engineChanged({ parakeetEngineStatus: BUSY });
    assert.equal(page.text(), CHECK_PARAKEET);
    page.engineChanged({ parakeetEngineStatus });
    assert.equal(page.line().childNodes.length, 0, JSON.stringify(parakeetEngineStatus));
  }
  // The status of Qwen3-ASR has not been read yet: the one of Parakeet does not answer for it.
  page.engineChanged({ parakeetEngineStatus: BUSY, transcriptionEnginePreferences: QWEN, qwenEngineStatus: null });
  assert.equal(page.text(), '');
});

test('the line is there only while the screen is Ready', () => {
  const page = open();
  page.engineChanged();
  for (const state of ['starting', 'countdown', 'recording', 'stopping', 'cancelling', 'initializing']) {
    page.page.setRecordingState('idle');
    assert.equal(page.text(), CHECK_PARAKEET);
    page.page.setRecordingState(state);
    page.engineChanged();
    assert.equal(page.text(), '', state);
  }
  // It could not be confirmed whether something is being recorded, so Start is not offered.
  page.set({ recordingHydrated: false });
  page.page.setRecordingState('idle');
  assert.equal(page.text(), '');
});

test('the line stands below the result, and dismissing the result leaves it', () => {
  const page = open();
  page.page.setRecordingState('idle');
  page.page.showRecordingOutcome({ title: 'Recording discarded. Nothing was saved.' });
  const { result, nextStop } = page.page.ensureRecordCardLines();
  const lines = result.parentElement.children;
  assert.ok(lines.indexOf(result) < lines.indexOf(nextStop));
  result.querySelectorAll('button').at(-1).click();
  assert.deepEqual([result.childNodes.length, page.text()], [0, CHECK_PARAKEET]);
});

test('the line is not announced, because it can change by itself', () => {
  assert.equal(open().line().getAttribute('role'), null);
});

/**
 * The app from its start. The audio system warms up until warm(), and the look for new recordings ends with
 * scanned(). `main` answers what is recorded.
 */
function launch({ main = { state: 'idle' }, status = BUSY } = {}) {
  let warm;
  let scanned;
  const answers = {
    warmUpAudioSystem: () => new Promise((resolve) => { warm = resolve; }),
    scanRecordings: () => new Promise((resolve) => { scanned = () => resolve({ added: 0 }); }),
    getAudioDevices: async () => ({ inputs: [{ id: 1, name: 'Mic' }], loopbacks: [], outputs: [], defaults: {} }),
    getRecordingState: async () => { if (main instanceof Error) throw main; return main; },
    getRecordingRecoveryState: async () => ({ status: 'idle' }), getTranscriptionEngineStatus: async () => status,
    listMeetings: async () => [], getPlatform: async () => 'win32', getArch: async () => 'x64',
    getDistributionMode: async () => ({ distributionMode: 'direct', isStoreBuild: false }),
  };
  const electronAPI = new Proxy(answers, { get: (known, name) => known[name] || (String(name).startsWith('on') ? () => () => {} : async () => ({})) });
  const loaded = loadRendererPage({ electronAPI });
  for (const name of ['button-icon', 'button-text']) {
    const part = loaded.document.createElement('span');
    part.className = name;
    loaded.byId('record-btn').append(part);
  }
  const pause = async () => { for (let i = 0; i < 10; i += 1) await settle(); }; // eslint-disable-line no-await-in-loop
  void loaded.page.init();
  return {
    ...loaded,
    text: () => loaded.page.ensureRecordCardLines().nextStop.textContent,
    canStart: () => !loaded.byId('record-btn').disabled,
    openSettings: async () => { void loaded.page.initSettingsTab(); await pause(); },
    warm: async () => { warm(); await pause(); },
    scanned: async () => { scanned(); await pause(); },
  };
}

test('at launch the line comes with Start when the engine is known by then', async () => {
  const page = launch();
  // Settings reads the engine. It can be opened while the audio system still warms up.
  await page.openSettings();
  assert.deepEqual([page.run('parakeetEngineStatus?.status'), page.canStart(), page.text()], ['device-unavailable', false, '']);
  await page.warm();
  assert.deepEqual([page.canStart(), page.text()], [true, CHECK_PARAKEET]);
});

test('at launch the line is empty until the engine is known, and then it comes by itself', async () => {
  const page = launch();
  await page.warm();
  assert.deepEqual([page.run('parakeetEngineStatus'), page.canStart(), page.text()], [null, true, '']);
  await page.scanned();
  assert.deepEqual([page.canStart(), page.text()], [true, CHECK_PARAKEET]);
});

test('at launch the line stays empty when a recording runs, and when that or the engine is not known', async () => {
  for (const [name, options] of [
    ['a recording runs', { main: { state: 'recording', sessionId: 4, startedAt: 5000 } }],
    ['main does not say', { main: new Error('gone') }],
    ['the engine is not known', { status: { status: 'unknown' } }],
  ]) {
    const page = launch(options);
    // eslint-disable-next-line no-await-in-loop
    for (const step of [page.openSettings, page.warm, page.scanned]) await step();
    assert.equal(page.text(), '', name);
  }
});

test('the line is left out only while the setup banner says the same', () => {
  const page = open();
  const banner = () => [page.byId('parakeet-setup-banner').style.display, page.byId('parakeet-setup-banner-message').textContent];
  for (const parakeetEngineStatus of [{ status: 'not-installed' }, { status: 'repair-required' }, { status: 'corrupt' }, { status: 'downloading' }]) {
    page.engineChanged({ parakeetEngineStatus });
    assert.equal(page.text(), '', parakeetEngineStatus.status);
    assert.notEqual(banner()[0], 'none', parakeetEngineStatus.status);
    assert.match(banner()[1], /record audio/, parakeetEngineStatus.status);
  }
  // These banners speak of the device or of the failed setup, not of what Stop leads to.
  for (const [status, expected] of [
    ['device-unavailable', `${NO_TRANSCRIPT} Check Settings > Transcription to transcribe it.`],
    ['error', `${NO_TRANSCRIPT} Check Settings > Transcription to transcribe it.`],
  ]) {
    page.engineChanged({ parakeetEngineStatus: { status, message: 'The device is busy.' } });
    assert.equal(page.text(), expected, status);
  }
});
