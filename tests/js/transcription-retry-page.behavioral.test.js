'use strict';

/** Every Retry of the page: which engine it names, what it sends, and what a late status changes. */

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadRendererPage, plain, settle } = require('./renderer-page-helpers');

const SMALL = 'qwen3-asr-0.6b';
const QWEN_READY = { status: 'ready', supported: true, device: 'cpu', models: [{ id: SMALL, status: 'ready', ready: true, installed: true }] };
const QWEN_MISSING = { ...QWEN_READY, status: 'not-installed', models: [{ id: SMALL, status: 'not-installed' }] };
const SELECTION = { engine: 'qwen3-asr', modelId: SMALL };
const failed = (extra = {}) => ({ id: '7', title: 'Standup', transcriptionStatus: 'failed', transcriptionError: 'boom', language: 'en', ...extra });
const AUDIO_ONLY = { transcriptionError: 'AUDIO_ONLY_NOT_TRANSCRIBED' };

function open({ meeting = failed(), activeEngine = 'qwen3-asr', parakeet = { status: 'not-installed' }, qwen = QWEN_READY, probes = {} } = {}) {
  const retries = [];
  const asked = [];
  const stored = new Map([[meeting.id, meeting], ['8', failed({ id: '8', title: 'Other' })]]);
  const loaded = loadRendererPage({
    electronAPI: {
      getMeeting: async (id) => stored.get(String(id)),
      listMeetings: async () => [...stored.values()],
      scanRecordings: async () => ({ added: 0 }),
      retryTranscription: (options) => new Promise((resolve, reject) => { retries.push({ options: plain(options), resolve, reject }); }),
      getTranscriptionEngineStatus: (options) => new Promise((resolve, reject) => {
        const engine = options.engine || 'parakeet';
        asked.push(engine);
        if (probes[engine]) probes[engine].push({ resolve, reject }); else resolve(engine === 'parakeet' ? parakeet : qwen);
      }),
    },
    globals: { Event: class { constructor(type) { this.type = type; } } },
  });
  const { page, byId, run, set } = loaded;
  page.setMeetingAudioSource = () => {};
  page.document.dispatchEvent = () => {};
  const logs = [];
  page.addLog = (message) => { logs.push(message); };
  set({
    meetings: [...stored.values()],
    transcriptionEnginePreferences: { activeEngine, transcriptionLanguage: 'fr', qwen3Asr: { modelId: SMALL } },
    parakeetEngineStatus: parakeet, qwenEngineStatus: qwen,
  });
  const activity = () => {
    page.renderActivityList();
    return byId('activity-list').querySelectorAll('.activity-row').find((row) => row.dataset.meetingId === meeting.id);
  };
  return {
    ...loaded, logs, retries, asked, stored, activity, button: byId('retry-transcription-btn'),
    pane: () => byId('meeting-transcript').textContent,
    badge: () => { page.renderMeetingList(); return byId('meeting-list').textContent; },
    retryOptions: () => retries.map((entry) => entry.options),
    status: (parakeetStatus, qwenStatus) => {
      set({ parakeetEngineStatus: parakeetStatus, qwenEngineStatus: qwenStatus });
      page.updateHomeAiAddonCTA(run('aiAddonStatusSnapshot'));
    },
  };
}

test('with only Qwen3-ASR set up, failed, waiting and audio-only recordings all go to it and say so', async () => {
  for (const [meeting, label] of [
    [failed(), 'Retry with Qwen3-ASR 0.6B'],
    [failed({ transcriptionStatus: 'pending', transcriptionError: undefined }), 'Retry with Qwen3-ASR 0.6B'],
    [failed({ transcriptionRequest: { engine: 'parakeet', language: 'de', adapterId: 'parakeet-onnx-linux-cpu-v1' } }), 'Retry with Qwen3-ASR 0.6B'],
    [failed({ transcriptionRequest: { engine: 'whisper', language: 'fa' }, transcriptionError: 'WHISPER_RETIRED' }), 'Retry with Qwen3-ASR 0.6B'],
    [failed(AUDIO_ONLY), 'Transcribe'],
  ]) {
    const view = open({ meeting });
    await view.page.selectMeeting('7');
    assert.deepEqual([view.button.textContent, view.button.disabled], [label, false], JSON.stringify(meeting));
    assert.match(view.button.title, /Qwen3-ASR 0\.6B/);
    void view.page.retryMeetingTranscription();
    assert.deepEqual(view.retryOptions(), [{ meetingId: '7', transcriptionSelection: SELECTION }]);
    assert.match(view.logs.at(-1), /Standup with Qwen3-ASR 0\.6B…$/);
  }
});

test('with only Parakeet ready, a recording saved for Qwen3-ASR goes to Parakeet, and the left-out vocabulary is named', async () => {
  const meeting = failed({ transcriptionRequest: { engine: 'qwen3-asr', modelId: SMALL, language: 'en', contextTerms: 'metformin' } });
  const view = open({ meeting, activeEngine: 'parakeet', parakeet: { status: 'ready' }, qwen: QWEN_MISSING });
  await view.page.selectMeeting('7');
  assert.equal(view.button.textContent, 'Retry with Parakeet v3');
  assert.equal(view.button.title, 'Uses Parakeet v3. The custom vocabulary saved with this recording is not used.');
  assert.match(view.activity().textContent, /Retry: Uses Parakeet v3\. The custom vocabulary/);
  void view.page.retryMeetingTranscription();
  assert.deepEqual(view.retryOptions(), [{ meetingId: '7', transcriptionSelection: { engine: 'parakeet' } }]);
  assert.match(view.logs.at(-1), /with Parakeet v3… The custom vocabulary saved with this recording is not used\.$/);
});

test('a click waits for a status that nobody has asked for, and then uses the answer', async () => {
  for (const [qwen, expected] of [
    [QWEN_READY, { meetingId: '7', transcriptionSelection: SELECTION }],
    [QWEN_MISSING, { meetingId: '7' }],
  ]) {
    for (const press of [
      (view) => view.page.retryActivityTranscription('7'),
      (view) => { view.set({ currentMeetingId: '7' }); return view.page.retryMeetingTranscription(); },
    ]) {
      const probes = { 'qwen3-asr': [] };
      const view = open({ parakeet: { status: 'ready' }, qwen: null, probes });
      void press(view);
      await settle();
      assert.deepEqual([view.asked, view.retryOptions()], [['qwen3-asr'], []]);
      probes['qwen3-asr'][0].resolve(qwen);
      await settle();
      assert.deepEqual(view.retryOptions(), [expected]);
    }
  }
});

test('a status that cannot be read leaves the saved engine, and never blocks Retry', async () => {
  const probes = { 'qwen3-asr': [], parakeet: [] };
  const view = open({ parakeet: null, qwen: null, probes });
  void view.page.retryActivityTranscription('7');
  await settle();
  probes['qwen3-asr'][0].reject(new Error('no answer'));
  probes.parakeet[0].reject(new Error('no answer'));
  await settle();
  assert.deepEqual(view.retryOptions(), [{ meetingId: '7' }]);
});

test('a Retry that waits for a status does not start after the user opened another recording', async () => {
  const probes = { 'qwen3-asr': [] };
  const view = open({ parakeet: { status: 'ready' }, qwen: null, probes });
  view.set({ currentMeetingId: '7' });
  void view.page.retryMeetingTranscription();
  assert.equal(view.button.disabled, true);
  await settle();
  const other = view.page.selectMeeting('8');
  probes['qwen3-asr'].forEach((probe) => probe.resolve(QWEN_READY));
  await other;
  await settle();
  assert.deepEqual(view.retryOptions(), []);
  assert.deepEqual([view.button.textContent, view.button.disabled], ['Retry with Qwen3-ASR 0.6B', false]);
});

test('opening a recording asks for the status that decides its Retry, and the button follows the answer', async () => {
  const probes = { 'qwen3-asr': [] };
  const view = open({ parakeet: { status: 'ready' }, qwen: null, probes });
  await view.page.selectMeeting('7');
  assert.equal(view.button.textContent, 'Retry transcription');
  probes['qwen3-asr'][0].resolve(QWEN_READY);
  await settle();
  assert.equal(view.button.textContent, 'Retry with Qwen3-ASR 0.6B');
  // Removed again, and another choice in Settings: the button follows, a running Retry keeps its own text.
  view.status({ status: 'ready' }, QWEN_MISSING);
  assert.equal(view.button.textContent, 'Retry transcription');
  void view.page.retryMeetingTranscription();
  assert.equal(view.button.textContent, 'Retrying…');
  view.status({ status: 'ready' }, QWEN_READY);
  assert.deepEqual([view.button.textContent, view.button.disabled], ['Retrying…', true]);
});

test('an audio-only recording names the chosen engine in every state and opens Settings when it is not ready', async () => {
  const view = open({ meeting: failed(AUDIO_ONLY), qwen: null, probes: { 'qwen3-asr': [] } });
  await view.page.selectMeeting('7');
  assert.deepEqual([view.button.textContent, view.button.disabled], ['Transcribe', true]);
  assert.match(view.pane(), /Checking whether transcription is ready/);
  const opened = [];
  view.page.openSettingsAtTranscription = (options) => { opened.push(plain(options)); };
  view.status({ status: 'not-installed' }, { ...QWEN_MISSING, models: [{ id: SMALL, status: 'repair-required', needsRepair: true }] });
  assert.equal(view.button.textContent, 'Repair Qwen3-ASR');
  await view.page.retryMeetingTranscription();
  assert.deepEqual(opened, [{ focusRepair: true, engine: 'qwen3-asr' }]);
  assert.deepEqual(view.retryOptions(), []);
  view.status({ status: 'ready' }, QWEN_MISSING);
  assert.equal(view.button.textContent, 'Transcribe');
  assert.match(view.pane(), /with Parakeet v3/);
});

test('a language that no usable engine can transcribe gives one reason in History, the list and Activity', async () => {
  const meeting = failed({ language: 'bg' });
  const view = open({ meeting });
  await view.page.selectMeeting('7');
  assert.equal(view.button.style.display, 'none');
  assert.match(view.pane(), /Transcription unavailable\. Qwen3-ASR can't transcribe Bulgarian/);
  assert.match(view.badge(), /Language not supported/);
  assert.match(view.activity().textContent, /Language not supported by Qwen3-ASR 0\.6B/);
  await view.page.retryMeetingTranscription();
  await view.page.retryActivityTranscription('7');
  assert.deepEqual(view.retryOptions(), []);
  // Parakeet becomes ready while the list is shown.
  view.status({ status: 'ready' }, QWEN_READY);
  assert.doesNotMatch(view.byId('meeting-list').textContent, /Language not supported/);
  assert.match(view.byId('activity-list').textContent, /Failed/);
  assert.equal(view.button.style.display, 'inline-flex');
  assert.match(view.pane(), /Transcription failed: boom/);
});

test('a waiting recording that only the chosen engine can take is offered with Retry instead of "Awaiting"', async () => {
  const meeting = failed({ transcriptionStatus: 'pending', transcriptionError: undefined, language: 'fa' });
  const view = open({ meeting });
  await view.page.selectMeeting('7');
  assert.doesNotMatch(view.pane(), /Awaiting transcription/);
  assert.equal(view.button.textContent, 'Retry with Qwen3-ASR 0.6B');
  const row = view.activity().textContent;
  assert.match(row, /Not transcribed.*Retry: Uses Qwen3-ASR 0\.6B\./);
  assert.doesNotMatch(row, /Queued|Cancel/);
  // Any other waiting recording is still taken by the resume at start-up.
  const waiting = open({ meeting: { ...meeting, language: 'en' } });
  await waiting.page.selectMeeting('7');
  assert.match(waiting.pane(), /Awaiting transcription/);
  assert.match(waiting.activity().textContent, /Queued/);
});

test('the export window transcribes again with the saved engine, and names another one when it has to', async () => {
  const meeting = failed({ transcriptionStatus: 'completed', transcriptionError: undefined, transcript: 'text', audioPath: 'a.wav', captionsStatus: 'missing' });
  const start = (options) => {
    const view = open({ meeting, ...options });
    view.page.openTranscriptExportDialog({ suggestedName: 'a', content: 'text', meeting });
    void view.page.retranscribeMeetingForCaptions('7');
    return view;
  };
  const saved = start({ parakeet: { status: 'ready' } });
  assert.deepEqual(saved.retryOptions(), [{ meetingId: '7' }]);
  const probes = { parakeet: [] };
  const other = start({ parakeet: null, probes });
  assert.equal(other.byId('transcript-export-retranscribe-btn').disabled, true);
  probes.parakeet[0].resolve({ status: 'not-installed' });
  await settle();
  assert.deepEqual(other.retryOptions(), [{ meetingId: '7', transcriptionSelection: SELECTION }]);
  assert.match(other.byId('transcript-export-notice-text').textContent, /Re-transcribe: Uses Qwen3-ASR 0\.6B\./);
  const refused = start({ meeting: { ...meeting, language: 'xx' } });
  assert.equal(refused.retries.length, 1);
});
