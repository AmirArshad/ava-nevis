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
const TINY_READY = { status: 'ready', supported: true, models: [{ id: 'tinyasr-fa', ready: true }] };
const TINY_MISSING = {
  status: 'not-installed', supported: true,
  models: [{ id: 'tinyasr-fa', displayName: 'TinyASR Persian', ready: false, requiredFreeBytes: 100e6, downloadFacts: { totalBytes: 40e6, parts: [] } }],
};
const AUDIO_ONLY = { transcriptionError: 'AUDIO_ONLY_NOT_TRANSCRIBED' };

function open({ meeting = failed(), activeEngine = 'qwen3-asr', parakeet = { status: 'not-installed' }, qwen = QWEN_READY, tiny = TINY_MISSING, probes = {}, electronAPI = {}, settings = {} } = {}) {
  const retries = [];
  const asked = [];
  const stored = new Map([[meeting.id, meeting], ['8', failed({ id: '8', title: 'Other' })]]);
  const loaded = loadRendererPage({
    electronAPI: {
      getMeeting: async (id) => stored.get(String(id)),
      listMeetings: async () => [...stored.values()],
      scanRecordings: async () => ({ added: 0 }),
      // The transcript that the page showed goes with every Retry. Its own test below reads it.
      retryTranscription: ({ shownAttemptId, ...options }) => new Promise((resolve, reject) => { retries.push({ options: plain(options), shownAttemptId, resolve, reject }); }),
      getTranscriptionEngineStatus: (options) => new Promise((resolve, reject) => {
        const engine = options.engine || 'parakeet';
        asked.push(engine);
        if (probes[engine]) probes[engine].push({ resolve, reject }); else resolve({ parakeet, tinyasr: tiny }[engine] ?? qwen);
      }),
      ...electronAPI,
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
    parakeetEngineStatus: parakeet, qwenEngineStatus: qwen, tinyAsrEngineStatus: tiny,
  });
  page.saveSettings(settings);
  const activity = () => {
    page.renderActivityList();
    return byId('activity-list').querySelectorAll('.activity-row').find((row) => row.dataset.meetingId === meeting.id);
  };
  return {
    ...loaded, logs, retries, asked, stored, activity, button: byId('retry-transcription-btn'),
    // The sentence in the place of the transcript, or above it, and the line under it.
    pane: () => byId('meeting-transcript').textContent,
    line: () => (byId('retry-engine-note').hidden ? '' : byId('retry-engine-note').textContent),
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
    [failed(), 'Retry transcription'],
    [failed({ transcriptionStatus: 'pending', transcriptionError: undefined }), 'Transcribe'],
    [failed({ transcriptionRequest: { engine: 'parakeet', language: 'de', adapterId: 'parakeet-onnx-linux-cpu-v1' } }), 'Retry transcription'],
    [failed({ transcriptionRequest: { engine: 'whisper', language: 'fa' }, transcriptionError: 'WHISPER_RETIRED' }), 'Retry transcription'],
    [failed(AUDIO_ONLY), 'Transcribe'],
  ]) {
    const view = open({ meeting });
    await view.page.selectMeeting('7');
    assert.deepEqual([view.button.textContent, view.button.disabled], [label, false], JSON.stringify(meeting));
    assert.match(view.button.title, /Qwen3-ASR 0\.6B/);
    void view.page.retryMeetingTranscription();
    assert.deepEqual(view.retryOptions(), [{ meetingId: '7', transcriptionSelection: SELECTION }]);
    assert.match(view.logs.at(-1), /^Transcribing Standup (again )?with Qwen3-ASR 0\.6B( in [^…]+)?…$/);
  }
});

/** What the row on Home says, with the hint that it shows before anything is pressed. */
const said = (view) => `${view.activity().textContent}\n${view.activity().dataset.hint || ''}`;

test('with only Parakeet ready, a recording saved for Qwen3-ASR goes to Parakeet, and the left-out vocabulary is named', async () => {
  const meeting = failed({ transcriptionRequest: { engine: 'qwen3-asr', modelId: SMALL, language: 'en', contextTerms: 'metformin' } });
  const view = open({ meeting, activeEngine: 'parakeet', parakeet: { status: 'ready' }, qwen: QWEN_MISSING });
  await view.page.selectMeeting('7');
  assert.equal(view.button.textContent, 'Retry transcription');
  assert.equal(view.button.title, 'Uses Parakeet v3. Custom vocabulary saved with this recording won’t be used.');
  assert.match(said(view), /Uses Parakeet v3\. Custom vocabulary/);
  void view.page.retryMeetingTranscription();
  assert.deepEqual(view.retryOptions(), [{ meetingId: '7', transcriptionSelection: { engine: 'parakeet' } }]);
  assert.match(view.logs.at(-1), /with Parakeet v3… Custom vocabulary saved with this recording won’t be used\.$/);
});

test('a click waits for a status that nobody has asked for, and then uses the answer', async () => {
  for (const [qwen, expected] of [
    [QWEN_READY, { meetingId: '7', transcriptionSelection: SELECTION }],
    [QWEN_MISSING, { meetingId: '7', transcriptionSelection: { engine: 'parakeet' } }],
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

test('after the wait for a status, the button shows the recording as it is by then', async () => {
  const saved = { transcriptionRequest: { engine: 'qwen3-asr', modelId: SMALL, language: 'en', device: 'cuda' } };
  const probes = { parakeet: [] };
  const view = open({ meeting: failed(saved), activeEngine: 'parakeet', parakeet: null, qwen: QWEN_MISSING, probes });
  view.set({ currentMeetingId: '7' });
  void view.page.retryMeetingTranscription();
  await settle();
  // Its transcript arrives while the status is read. The answer asks for a second press, so only the button is drawn.
  view.set({ meetings: [failed({ ...saved, transcriptionStatus: 'completed', transcriptionError: undefined })] });
  probes.parakeet.forEach((probe) => probe.resolve({ status: 'ready', device: 'cpu' }));
  await settle();
  assert.match(view.logs.at(-1), /^Not started yet\./);
  assert.deepEqual([view.button.style.display, view.retryOptions()], ['none', []]);
});

test('a recording that got its transcript during the check is not transcribed again without a question', async () => {
  const refusal = { success: false, code: 'TRANSCRIPT_IS_NEWER', error: 'This recording got a new transcript meanwhile, so nothing was started. Look at it first, then try again.' };
  for (const press of [
    (view) => view.page.retryActivityTranscription('7'),
    (view) => { view.set({ currentMeetingId: '7' }); return view.page.retryMeetingTranscription(); },
  ]) {
    const probes = { 'qwen3-asr': [] };
    const view = open({ parakeet: { status: 'ready' }, qwen: null, probes });
    const toasts = [];
    view.page.showAppToast = (message, kind) => { toasts.push([message, kind]); };
    const pressed = press(view);
    await settle();
    // The list has the new transcript before the check answers. Main must still learn what the press was made on.
    const finished = failed({ transcriptionStatus: 'completed', transcriptionError: null, transcript: '## Transcript\n\nNew.', transcriptionResult: { engine: 'parakeet', attemptId: 'new' } });
    view.stored.set('7', finished);
    view.set({ meetings: [finished] });
    probes['qwen3-asr'][0].resolve(QWEN_READY);
    await settle();
    assert.deepEqual(view.retries.map((entry) => entry.shownAttemptId), ['']);
    view.retries[0].resolve(refusal);
    await pressed;
    assert.deepEqual(toasts, [[refusal.error, 'warning']]);
    assert.equal(view.retries.length, 1);
    assert.ok(!view.logs.includes('Transcription completed.'));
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
  assert.deepEqual([view.button.textContent, view.button.disabled], ['Retry transcription', false]);
});

test('a check that ends for one recording leaves the button of another one waiting, and a second press starts nothing twice', async () => {
  const view = open({ parakeet: { status: 'ready' }, qwen: null, probes: { 'qwen3-asr': [] } });
  const checks = [];
  view.page.checkRetryEngines = () => new Promise((resolve) => { checks.push(resolve); });
  const press = (id) => { view.set({ currentMeetingId: id }); void view.page.retryMeetingTranscription(); };
  view.byId('meeting-transcript').dataset = {};
  press('7');
  press('8');
  assert.deepEqual([checks.length, view.button.disabled], [2, true]);
  checks[0]();
  await settle();
  view.page.refreshCurrentMeetingAudioOnlyUI();
  assert.equal(view.button.disabled, true, 'the check of 8 still runs');
  press('8');
  assert.equal(checks.length, 2);
  // Back to a recording whose check still runs.
  press('7');
  press('8');
  assert.equal(checks.length, 3);
  view.set({ qwenEngineStatus: QWEN_READY });
  checks[1]();
  await settle();
  assert.deepEqual(view.retryOptions().map(({ meetingId }) => meetingId), ['8']);
});

test('opening a recording asks for the status that decides its Retry, and the button follows the answer', async () => {
  const probes = { 'qwen3-asr': [] };
  const view = open({ parakeet: { status: 'ready' }, qwen: null, probes });
  await view.page.selectMeeting('7');
  assert.equal(view.button.textContent, 'Retry transcription');
  probes['qwen3-asr'][0].resolve(QWEN_READY);
  await settle();
  assert.equal(view.button.textContent, 'Retry transcription');
  // Removed again, and another choice in Settings: the button follows, a running Retry keeps its own text.
  view.status({ status: 'ready' }, QWEN_MISSING);
  assert.equal(view.button.textContent, 'Retry transcription');
  void view.page.retryMeetingTranscription();
  assert.equal(view.button.textContent, 'Transcribing…');
  view.status({ status: 'ready' }, QWEN_READY);
  assert.deepEqual([view.button.textContent, view.button.disabled], ['Transcribing…', true]);
});

/** Answers the small window before a download with `answer`, and keeps what it asked. */
function answerSetupWindow(view, answer = 'cancel') {
  const questions = [];
  view.page.window.electronAPI.getFreeDiskSpace = async () => ({ availableBytes: 5e9 });
  view.page.showQuestionDialog = async (question) => { questions.push(question); return answer; };
  return questions;
}

test('a missing or damaged model is offered in the small window, from the open recording and from its row', async () => {
  const parakeet = { status: 'not-installed', supported: true, device: 'cpu', downloadFacts: { totalBytes: 632e6, parts: [] } };
  const broken = { ...QWEN_MISSING, models: [{ id: SMALL, status: 'repair-required', needsRepair: true }] };
  const asGerman = { recordingLanguages: ['de'], usualLanguage: 'de', languageModels: {} };
  for (const [options, title, button] of [
    [{ activeEngine: 'parakeet', parakeet, qwen: QWEN_MISSING, settings: asGerman }, 'Set up German?', 'Download'],
    [{ activeEngine: 'parakeet', parakeet: { ...parakeet, status: 'repair-required', needsRepair: true }, qwen: QWEN_MISSING, settings: asGerman }, 'Repair German?', 'Repair'],
    [{ activeEngine: 'qwen3-asr', parakeet, qwen: broken }, 'Repair German?', 'Repair'],
  ]) {
    for (const extra of [AUDIO_ONLY, {}]) {
      for (const press of ['retryMeetingTranscription', 'retryActivityTranscription']) {
        const view = open({ meeting: failed({ ...extra, language: 'de' }), ...options });
        view.page.openSettingsAtTranscription = () => assert.fail('Settings stays closed');
        const questions = answerSetupWindow(view);
        await view.page.selectMeeting('7');
        await view.page[press]('7');
        await settle();
        assert.deepEqual(questions.map((question) => [question.title, question.actions.at(-1).label]), [[title, button]], press);
        assert.deepEqual(view.retryOptions(), [], 'nothing was started');
      }
    }
  }
});

test('a model that is being set up shows the downloads, and one that cannot be set up here leads to Settings', async () => {
  const view = open({ meeting: failed({ ...AUDIO_ONLY, language: 'de' }), activeEngine: 'parakeet', qwen: QWEN_MISSING });
  const opened = [];
  view.page.openDownloadsPopover = () => { opened.push('downloads'); };
  view.page.openSettingsAtTranscription = () => { opened.push('settings'); };
  await view.page.selectMeeting('7');
  view.set({ parakeetEngineOperation: 'install' });
  await view.page.retryMeetingTranscription();
  view.set({ parakeetEngineOperation: null, parakeetEngineStatus: { status: 'device-unavailable' } });
  await view.page.retryMeetingTranscription();
  assert.deepEqual(opened, ['downloads', 'settings']);
});

test('an audio-only recording says what the chosen engine needs in every state', async () => {
  const view = open({ meeting: failed(AUDIO_ONLY), qwen: null, probes: { 'qwen3-asr': [] } });
  await view.page.selectMeeting('7');
  assert.deepEqual([view.button.textContent, view.button.disabled], ['Transcribe', true]);
  assert.match(view.line(), /Checking if transcription is ready/);
  const questions = answerSetupWindow(view);
  view.status({ status: 'not-installed' }, { ...QWEN_MISSING, models: [{ id: SMALL, status: 'repair-required', needsRepair: true }] });
  assert.equal(view.button.textContent, 'Repair transcription');
  await view.page.retryMeetingTranscription();
  await settle();
  assert.deepEqual(questions.map(({ title }) => title), ['Repair English?']);
  assert.deepEqual(view.retryOptions(), []);
  view.status({ status: 'ready' }, QWEN_MISSING);
  assert.equal(view.button.textContent, 'Transcribe');
  assert.match(view.line(), /Parakeet v3/);
});

test('a language that no usable engine can transcribe gives one reason in History, the list and Activity', async () => {
  const meeting = failed({ language: 'xx' });
  const view = open({ meeting });
  await view.page.selectMeeting('7');
  assert.equal(view.button.style.display, 'none');
  assert.match(view.pane(), /Can’t transcribe this recording\. Qwen3-ASR doesn’t transcribe XX\./);
  assert.match(view.badge(), /Can’t transcribe/);
  assert.match(said(view), /Qwen3-ASR 0\.6B can’t transcribe this language/);
  await view.page.retryMeetingTranscription();
  await view.page.retryActivityTranscription('7');
  assert.deepEqual(view.retryOptions(), []);
});

test('a waiting recording that only the chosen engine can take is offered with Transcribe instead of "Awaiting"', async () => {
  const meeting = failed({ transcriptionStatus: 'pending', transcriptionError: undefined, language: 'fa' });
  const view = open({ meeting });
  await view.page.selectMeeting('7');
  assert.equal(view.pane(), 'Not transcribed yet.');
  assert.equal(view.button.textContent, 'Transcribe');
  const row = said(view);
  assert.match(row, /Not transcribed[^]*Uses Qwen3-ASR 0\.6B in Persian\./);
  assert.doesNotMatch(row, /Queued|Cancel/);
  // A waiting recording that Parakeet v3 can take is still taken by the resume at start-up.
  const resumed = open({ meeting: { ...meeting, language: 'en' }, parakeet: { status: 'ready' } });
  await resumed.page.selectMeeting('7');
  assert.equal(resumed.pane(), 'Waiting to transcribe.', 'as its row says');
  assert.equal(resumed.button.disabled, false, 'and it can be started at once');
  assert.match(resumed.activity().textContent, /Waiting/);
  resumed.page.applyTranscriptionQueueState(queued());
  assert.match(resumed.pane(), /^Your transcript will appear here/);
});

test('the export window transcribes again with the saved engine, and names another one when it has to', async () => {
  const meeting = failed({ transcriptionStatus: 'completed', transcriptionError: undefined, transcript: 'text', audioPath: 'a.wav', captionsStatus: 'missing', transcriptionRequest: { engine: 'parakeet', language: 'en' } });
  const start = (options) => {
    const view = open({ meeting, ...options });
    view.page.openTranscriptExportDialog({ suggestedName: 'a', content: 'text', meeting: options.meeting || meeting });
    void view.page.retranscribeMeetingForCaptions('7');
    return view;
  };
  const saved = start({ parakeet: { status: 'ready' } });
  assert.deepEqual(saved.retryOptions(), [{ meetingId: '7' }]);
  assert.match(saved.byId('transcript-export-notice-text').textContent, / Retranscribe: Uses Parakeet v3\.$/);
  const probes = { parakeet: [] };
  const other = start({ parakeet: null, probes });
  assert.equal(other.byId('transcript-export-retranscribe-btn').disabled, true);
  probes.parakeet[0].resolve({ status: 'not-installed' });
  await settle();
  assert.deepEqual(other.retryOptions(), [{ meetingId: '7', transcriptionSelection: SELECTION }]);
  assert.match(other.byId('transcript-export-notice-text').textContent, /Retranscribe: Uses Qwen3-ASR 0\.6B in English\./);
  const finished = { ...meeting, transcriptionResult: { engine: 'parakeet', language: 'en', attemptId: 'first' } };
  assert.equal(start({ meeting: finished, parakeet: { status: 'ready' } }).retries[0].shownAttemptId, 'first', 'main can tell that a newer one came');
  const refused = start({ meeting: { ...meeting, language: 'xx' } });
  assert.equal(refused.retries.length, 1);
});

test('a recording that only its saved engine can take keeps its Retry, and the page says what that engine needs', async () => {
  const request = (extra) => ({ engine: 'qwen3-asr', modelId: SMALL, language: 'en', device: 'cpu', ...extra });
  const broken = { ...QWEN_MISSING, status: 'repair-required', models: [{ id: SMALL, status: 'repair-required', needsRepair: true }] };
  const japanese = "The current speech setup can’t transcribe Japanese.";
  for (const [saved, qwen, text] of [
    [request({ language: 'ja' }), broken, `Uses Qwen3-ASR 0.6B. Repair it first. ${japanese}`],
    [request({ language: 'ja' }), QWEN_MISSING, `Uses Qwen3-ASR 0.6B. Set it up first. ${japanese}`],
  ]) {
    const view = open({ meeting: failed({ transcriptionRequest: saved }), activeEngine: 'parakeet', parakeet: { status: 'ready', device: 'cpu' }, qwen });
    await view.page.selectMeeting('7');
    assert.deepEqual([view.button.style.display, view.button.textContent, view.button.title], ['inline-flex', 'Retry transcription', text]);
    assert.equal(view.byId('retry-engine-note').textContent, text);
    assert.doesNotMatch(view.pane(), /Uses Qwen3-ASR/);
    assert.ok(said(view).includes(text), said(view));
    assert.doesNotMatch(view.badge(), /Can’t transcribe/);
    const questions = answerSetupWindow(view);
    await view.page.retryMeetingTranscription();
    await settle();
    assert.deepEqual([questions.length, view.retryOptions()], [1, []], 'it offers what is missing and starts nothing');
  }
});

test('a recording saved for the GPU can run with the chosen engine on the CPU, and the page says so before the click', async () => {
  const meeting = failed({ transcriptionRequest: { engine: 'qwen3-asr', modelId: SMALL, language: 'en', device: 'cuda' } });
  const view = open({ meeting, activeEngine: 'parakeet', parakeet: { status: 'ready', device: 'cpu' }, qwen: QWEN_MISSING });
  await view.page.selectMeeting('7');
  assert.equal(view.button.textContent, 'Retry transcription');
  for (const text of [view.button.title, said(view)]) assert.match(text, /Uses Parakeet v3\..*processor/);
  void view.page.retryMeetingTranscription();
  assert.deepEqual(view.retryOptions(), [{ meetingId: '7', transcriptionSelection: { engine: 'parakeet', allowCpu: true } }]);
  assert.match(view.logs.at(-1), /with Parakeet v3….*processor/);
});

test('a chosen engine that is not set up is asked for when the ready one cannot take the recording', async () => {
  const text = "Uses Qwen3-ASR 0.6B. Set it up first. The current speech setup can’t transcribe Persian.";
  const view = open({ meeting: failed({ language: 'fa' }), parakeet: { status: 'ready' }, qwen: QWEN_MISSING });
  await view.page.selectMeeting('7');
  assert.equal(view.button.title, text);
  assert.equal(view.byId('retry-engine-note').textContent, text);
  const audioOnly = open({ meeting: failed({ ...AUDIO_ONLY, language: 'fa' }), parakeet: { status: 'ready' }, qwen: QWEN_MISSING });
  await audioOnly.page.selectMeeting('7');
  assert.equal(audioOnly.button.textContent, 'Set up transcription');
  assert.doesNotMatch(audioOnly.pane(), /Parakeet|Uses/);
});

test('the language that Qwen3-ASR will be told is named when it takes over from Parakeet', async () => {
  const parakeet = (language) => ({ engine: 'parakeet', language, adapterId: 'parakeet-onnx-linux-cpu-v1' });
  for (const [extra, text] of [
    [{ transcriptionRequest: parakeet('en') }, 'Uses Qwen3-ASR 0.6B in English.'],
    [{ transcriptionRequest: parakeet('en'), detectedLanguage: 'de', languageSource: 'parakeet-v3-auto' }, 'Uses Qwen3-ASR 0.6B in German.'],
    [{ transcriptionRequest: parakeet('auto') }, 'Uses Qwen3-ASR 0.6B.'],
    [{ language: 'fr' }, 'Uses Qwen3-ASR 0.6B in French.'],
    [{ language: 'en', model: 'small', transcriptionStatus: 'pending' }, 'Uses Qwen3-ASR 0.6B in English.'],
    // The scan only guesses the language of a recording that it adds.
    [{ language: 'en', model: 'unknown', transcriptionStatus: 'pending' }, 'Uses Qwen3-ASR 0.6B.'],
  ]) {
    const view = open({ meeting: failed(extra) });
    await view.page.selectMeeting('7');
    assert.equal(view.button.title, text);
    void view.page.retryMeetingTranscription();
    assert.ok(view.logs.at(-1).endsWith(` with ${text.slice('Uses '.length, -1)}…`), view.logs.at(-1));
  }
  const audioOnly = open({ meeting: failed({ ...AUDIO_ONLY, language: 'fr' }) });
  await audioOnly.page.selectMeeting('7');
  assert.equal(audioOnly.button.title, 'Transcribe this recording with Qwen3-ASR 0.6B in French');
  assert.equal(audioOnly.line(), 'Uses Qwen3-ASR 0.6B in French.');
});

test('Parakeet is named when it runs although Qwen3-ASR is chosen and nothing usable is saved', async () => {
  const broken = { ...QWEN_MISSING, models: [{ id: SMALL, status: 'repair-required', needsRepair: true }] };
  const whisper = { transcriptionRequest: { engine: 'whisper', language: 'en' }, transcriptionError: 'WHISPER_RETIRED' };
  for (const extra of [{}, whisper]) {
    const view = open({ meeting: failed(extra), parakeet: { status: 'ready' }, qwen: broken });
    await view.page.selectMeeting('7');
    assert.deepEqual([view.button.textContent, view.button.title], ['Retry transcription', 'Uses Parakeet v3.']);
    assert.match(said(view), /Uses Parakeet v3\./);
    // Parakeet is what Settings says, so it is no surprise.
    const expected = open({ meeting: failed(extra), activeEngine: 'parakeet', parakeet: { status: 'ready' }, qwen: broken });
    await expected.page.selectMeeting('7');
    assert.equal(expected.button.textContent, 'Retry transcription');
  }
  for (const [options, engine] of [
    [{ parakeet: { status: 'ready' }, qwen: broken }, /Retry to transcribe with Parakeet v3\./],
    [{}, /Retry to transcribe with Qwen3-ASR 0\.6B in English\./],
  ]) {
    const view = open({ meeting: failed(whisper), ...options });
    await view.page.selectMeeting('7');
    assert.match(view.pane(), engine);
    assert.doesNotMatch(view.pane(), /current transcription model/);
  }
});

test('another Qwen3-ASR model chosen in Settings is used and named, except for new subtitle timings', async () => {
  const LARGE = 'qwen3-asr-1.7b';
  const both = { ...QWEN_READY, models: [...QWEN_READY.models, { id: LARGE, status: 'ready', ready: true, installed: true }] };
  const transcriptionRequest = { engine: 'qwen3-asr', modelId: SMALL, language: 'fa', device: 'cpu', contextTerms: 'metformin' };
  const selection = { engine: 'qwen3-asr', modelId: LARGE, contextTerms: 'metformin', device: 'cpu' };
  const choose = (view) => view.set({ transcriptionEnginePreferences: { activeEngine: 'qwen3-asr', qwen3Asr: { modelId: LARGE, contextTerms: 'other' } } });
  for (const transcriptionStatus of ['failed', 'pending']) {
    const view = open({ meeting: failed({ transcriptionRequest, transcriptionStatus }), qwen: both });
    choose(view);
    await view.page.selectMeeting('7');
    assert.deepEqual([view.button.textContent, view.button.title], [`${transcriptionStatus === 'pending' ? 'Transcribe' : 'Retry transcription'}`, 'Uses Qwen3-ASR 1.7B.']);
    void view.page.retryMeetingTranscription();
    assert.deepEqual(view.retryOptions(), [{ meetingId: '7', transcriptionSelection: selection }]);
  }
  const done = failed({ transcriptionRequest, transcriptionStatus: 'completed', transcriptionError: undefined, transcript: 'text', audioPath: 'a.wav', captionsStatus: 'missing' });
  const view = open({ meeting: done, qwen: both });
  choose(view);
  view.page.openTranscriptExportDialog({ suggestedName: 'a', content: 'text', meeting: done });
  void view.page.retranscribeMeetingForCaptions('7');
  assert.deepEqual(view.retryOptions(), [{ meetingId: '7' }]);
});

test('a language that needs a TinyASR model reads its status, then offers the download, and only a yes starts it', async () => {
  const probes = { tinyasr: [] };
  const setups = [];
  const view = open({
    meeting: failed({ ...AUDIO_ONLY, language: 'fa' }), activeEngine: 'parakeet', parakeet: { status: 'ready' }, tiny: null, probes,
    settings: { recordingLanguages: ['fa', 'en'], usualLanguage: 'fa', languageModels: {} },
    electronAPI: { setupTranscriptionEngine: (options) => new Promise((resolve) => { setups.push({ options: plain(options), resolve }); }) },
  });
  await view.page.selectMeeting('7');
  assert.equal(view.line(), 'Checking if transcription is ready…');
  probes.tinyasr[0].resolve(TINY_MISSING);
  await settle();
  assert.equal(view.line(), 'Download speech files to transcribe this recording.');
  assert.equal(view.button.textContent, 'Set up transcription');

  const questions = [];
  view.page.window.electronAPI.getFreeDiskSpace = async () => ({ availableBytes: 5e9 });
  view.page.showQuestionDialog = async (question) => { questions.push(question); return questions.length > 1 ? 'yes' : 'cancel'; };
  await view.page.retryMeetingTranscription();
  await settle();
  assert.deepEqual([setups.length, questions.length], [0, 1], 'no download without a yes');
  assert.equal(questions[0].title, 'Set up Persian?');
  assert.match(questions[0].message.join('\n'), /Download 40 MB[\s\S]*Disk space: .* needed · 5 GB free/);

  await view.page.retryMeetingTranscription();
  await settle();
  assert.deepEqual(setups[0].options, { engine: 'tinyasr', modelId: 'tinyasr-fa', operation: 'install' });
  assert.match(view.line(), /once setup finishes/);
  setups[0].resolve({ ok: true });
  await settle();
  probes.tinyasr.at(-1).resolve(TINY_READY);
  await settle();
  assert.equal(view.line(), 'Uses TinyASR in Persian.');
  assert.deepEqual(view.retryOptions(), [], 'the person transcribes it');
  void view.page.retryMeetingTranscription();
  await settle();
  assert.deepEqual(view.retryOptions(), [{ meetingId: '7', transcriptionSelection: { engine: 'tinyasr', modelId: 'tinyasr-fa', language: 'fa' } }]);
});

// The resume at start-up leaves this recording for the user: nothing usable is saved and only Qwen3-ASR is installed.
const waiting = (extra = {}) => failed({ transcriptionStatus: 'pending', transcriptionError: undefined, ...extra });
const queued = (seq = 1) => ({ jobs: [{ meetingId: '7', title: 'Standup', status: 'queued' }], waitingForUser: [], busyCount: 1, activeMeetingId: null, seq });
const { ACTIVITY_CHIP_LABELS } = require('../../src/renderer/transcription-activity-helpers');
const { TRANSCRIPT_GATES } = require('../../src/renderer/summary-ui-helpers');
const chip = (view) => view.activity().querySelector('.recording-row-state');

test('Activity says that a recording waits for the user, and offers Transcribe instead of Cancel', () => {
  for (const meeting of [waiting(), waiting({ transcriptionRequest: { engine: 'whisper', language: 'en' } })]) {
    const view = open({ meeting });
    assert.equal(chip(view).textContent, ACTIVITY_CHIP_LABELS.waits_for_user);
    const buttons = view.activity().querySelectorAll('button').map((button) => button.textContent);
    assert.ok(buttons.includes('Transcribe') && !buttons.includes('Cancel'), buttons.join());
    assert.equal(view.activity().classList.contains('is-failed'), false, 'nothing failed');
    void view.page.retryActivityTranscription('7');
    assert.deepEqual(view.retryOptions(), [{ meetingId: '7', transcriptionSelection: SELECTION }]);
  }
  // A recording that the resume does start is still queued.
  for (const options of [{ parakeet: { status: 'ready' } }, { meeting: waiting({ transcriptionRequest: { engine: 'parakeet', language: 'en' } }) }]) {
    assert.equal(chip(open({ meeting: waiting(), ...options })).textContent, ACTIVITY_CHIP_LABELS.queued);
  }
});

test('Activity says "Can’t transcribe" when no engine can take a waiting recording', () => {
  const view = open({ meeting: waiting({ language: 'xx' }) });
  assert.equal(chip(view).textContent, ACTIVITY_CHIP_LABELS.unavailable);
  assert.equal(view.activity().querySelectorAll('button').some((button) => button.textContent === 'Retry'), false);
});

test('the resume banner does not count a recording that waits for the user, also when the status comes late', () => {
  const banner = (view) => view.byId('resume-pending-banner').style.display;
  const view = open({ meeting: waiting() });
  view.page.renderActivityList();
  assert.equal(banner(view), 'none');

  const late = open({ meeting: waiting(), parakeet: null, qwen: null });
  late.page.renderActivityList();
  assert.equal(banner(late), 'flex');
  late.status({ status: 'not-installed' }, QWEN_READY);
  assert.equal(banner(late), 'none');
  // Parakeet was set up meanwhile, so the resume can start it.
  late.status({ status: 'ready' }, QWEN_READY);
  assert.equal(banner(late), 'flex');
});

test('History offers the engine from Settings for a recording that waits for the user, not "Awaiting transcription"', async () => {
  const view = open({ meeting: waiting() });
  await view.page.selectMeeting('7');
  assert.deepEqual([view.button.style.display, view.button.disabled, view.button.textContent], ['inline-flex', false, 'Transcribe']);
  assert.equal(view.pane(), 'Not transcribed yet.');
  void view.page.retryMeetingTranscription();
  assert.deepEqual(view.retryOptions(), [{ meetingId: '7', transcriptionSelection: SELECTION }]);
});

test('an open recording that waits never says that its transcript is coming, before or after a late status', async () => {
  const view = open({ meeting: waiting(), parakeet: null, qwen: null, probes: { 'qwen3-asr': [], parakeet: [] } });
  await view.page.selectMeeting('7');
  assert.equal(view.pane(), 'Not transcribed yet.');
  view.status({ status: 'not-installed' }, QWEN_READY);
  assert.equal(view.pane(), 'Not transcribed yet.');
  view.status({ status: 'not-installed' }, QWEN_READY);
  assert.equal(view.pane(), 'Not transcribed yet.', 'said once');
});

test('what a waiting recording needs stands above its kept transcript, whether the engines answer before or after it opens', async () => {
  const transcript = '**[00:10 - 00:20]** **Speaker 1:**\nEdited.\n';
  const statuses = [{ status: 'not-installed' }, QWEN_READY];
  const box = (view) => view.byId('transcript-retry').textContent;
  const late = open({ meeting: waiting({ transcript }), parakeet: null, qwen: null, probes: { 'qwen3-asr': [], parakeet: [] } });
  await late.page.selectMeeting('7');
  assert.match(box(late), /^The new transcription didn’t finish/);
  late.status(...statuses);
  const early = open({ meeting: waiting({ transcript }), parakeet: statuses[0], qwen: statuses[1] });
  await early.page.selectMeeting('7');
  assert.deepEqual([box(late), late.pane()], [box(early), early.pane()]);
  const note = (view) => view.byId('retry-engine-note').textContent;
  assert.equal(note(late), note(early));
  assert.match(note(late), /^Retry uses Qwen3-ASR 0\.6B/);
});

test('the recordings list does not say "Awaiting transcription" for a recording that waits for the user', () => {
  const badge = (options) => {
    const view = open(options);
    view.page.renderMeetingList();
    return view.byId('meeting-list').querySelectorAll('.meeting-item').find((row) => row.textContent.includes('Standup')).textContent;
  };
  assert.ok(badge({ meeting: waiting() }).includes(ACTIVITY_CHIP_LABELS.waits_for_user));
  assert.ok(badge({ meeting: waiting({ language: 'xx' }) }).includes(ACTIVITY_CHIP_LABELS.unavailable), 'no engine can take it');
  assert.ok(badge({ meeting: waiting({ language: 'fa' }), parakeet: { status: 'ready' } }).includes(ACTIVITY_CHIP_LABELS.waits_for_user), 'Parakeet cannot take it');
  assert.ok(badge({ meeting: waiting(), parakeet: { status: 'ready' } }).includes(ACTIVITY_CHIP_LABELS.queued));
  assert.ok(badge({ meeting: failed() }).includes(ACTIVITY_CHIP_LABELS.failed));
});

test('Summary, Chat, Copy and Export ask to transcribe a recording that waits for the user, also after a late status', async () => {
  const reasons = (view) => ['ask-meeting-in-chat-btn', 'copy-transcript-btn', 'save-meeting-transcript-btn']
    .map((id) => { const button = view.byId(id); return [button.disabled, button.title]; });
  const all = (state) => Array(3).fill([true, TRANSCRIPT_GATES[state].reason]);
  const gate = (view) => view.run('currentMeetingTranscriptGate');

  const view = open({ meeting: waiting() });
  await view.page.selectMeeting('7');
  assert.deepEqual([reasons(view), gate(view).summaryMessage], [all('transcribe'), TRANSCRIPT_GATES.transcribe.summaryMessage]);

  const late = open({ meeting: waiting(), parakeet: null, qwen: null, probes: { 'qwen3-asr': [], parakeet: [] } });
  await late.page.selectMeeting('7');
  assert.deepEqual(reasons(late), all('transcribe'), 'nothing is on its way before the queue has it');
  late.page.applyTranscriptionQueueState(queued());
  assert.deepEqual(reasons(late), all('pending'));
  late.page.applyTranscriptionQueueState({ jobs: [], waitingForUser: [], busyCount: 0, seq: 2 });
  late.status({ status: 'not-installed' }, QWEN_READY);
  assert.deepEqual(reasons(late), all('transcribe'));

  // Without a button that transcribes it, the user is not told to do so.
  const refused = open({ meeting: waiting({ language: 'xx' }) });
  await refused.page.selectMeeting('7');
  assert.deepEqual([refused.button.style.display, reasons(refused)], ['none', all('none')]);
});

test('a first transcription never says "again" or "Retry": not on the button, in the note, while it runs or in the log', async () => {
  for (const [meeting, first] of [[waiting(), true], [failed(), false]]) {
    const view = open({ meeting });
    const note = view.byId('retry-engine-note');
    await view.page.selectMeeting('7');
    assert.equal(note.hidden, false);
    assert.match(note.textContent, /^Uses Qwen3-ASR 0\.6B/);
    assert.equal(note.classList.contains('is-error'), false);
    void view.page.retryMeetingTranscription();
    assert.equal(view.button.textContent, 'Transcribing…');
    view.retries[0].reject(new Error('Disk full.'));
    await settle();
    const texts = [view.button.textContent, note.textContent, ...view.logs].join('\n');
    assert.doesNotMatch(texts, /re-transcri/i);
    assert.equal(/retry|again/i.test(texts), !first, texts);
    if (!first) assert.match(view.button.textContent, /^Retry transcription/);
    assert.match(view.logs.join('\n'), /^Transcription failed: Disk full\.$/m);
  }
});

test('a recording that no engine can take says why, without the red of a failure', async () => {
  const view = open({ meeting: waiting({ language: 'xx' }) });
  await view.page.selectMeeting('7');
  const notice = view.byId('meeting-transcript').querySelector('[data-retry-notice="true"]');
  assert.match(notice.textContent, /^Can’t transcribe this recording\. /);
  assert.equal(notice.classList.contains('error'), false);
  assert.equal(notice.style.color || '', '');
});

test('a processor note that only the check brings is shown first, and a second press starts', async () => {
  const saved = { transcriptionRequest: { engine: 'qwen3-asr', modelId: SMALL, language: 'en', device: 'cuda' } };
  const finished = { transcriptionStatus: 'completed', transcriptionError: undefined, transcript: 'text', audioPath: 'a.wav', captionsStatus: 'missing' };
  const pressHistory = (view) => view.page.retryMeetingTranscription();
  const historyNote = (view) => view.byId('retry-engine-note').textContent;
  for (const [name, extra, prepare, press, shownNote] of [
    ['Library', {}, (view) => view.set({ currentMeetingId: '7' }), pressHistory, historyNote],
    ['History, first transcription', { transcriptionStatus: 'pending', transcriptionError: undefined },
      (view) => view.set({ currentMeetingId: '7' }), pressHistory, historyNote],
    ['History, only audio', AUDIO_ONLY,
      (view) => view.set({ currentMeetingId: '7' }), pressHistory, historyNote],
    ['History, over a kept transcript', {}, (view) => {
      view.set({ currentMeetingId: '7' });
      view.byId('meeting-transcript').dataset.markdown = 'Kept.';
    }, pressHistory, historyNote],
    ['Activity', {}, (view) => view.page.renderActivityList(), (view) => view.page.retryActivityTranscription('7'),
      (view) => said(view)],
    ['the export window', finished,
      (view) => view.page.openTranscriptExportDialog({ suggestedName: 'a', content: 'text', meeting: view.stored.get('7') }),
      (view) => view.page.retranscribeMeetingForCaptions('7'),
      (view) => view.byId('transcript-export-notice-text').textContent],
  ]) {
    for (const device of ['cpu', 'cuda']) {
      const probes = { parakeet: [] };
      const view = open({ meeting: failed({ ...saved, ...extra }), activeEngine: 'parakeet', parakeet: null, qwen: QWEN_MISSING, probes });
      prepare(view);
      const label = `${name}, ${device}`;
      assert.doesNotMatch(shownNote(view), /processor/, label);
      void press(view);
      await settle();
      assert.deepEqual(view.retryOptions(), [], label);
      probes.parakeet.forEach((probe) => probe.resolve({ status: 'ready', device }));
      await settle();
      if (device === 'cuda') {
        assert.deepEqual(view.retryOptions(), [{ meetingId: '7', transcriptionSelection: { engine: 'parakeet' } }], label);
        continue;
      }
      assert.deepEqual(view.retryOptions(), [], label);
      assert.match(shownNote(view), /Runs on your processor instead of the graphics card \(GPU\)/, label);
      // Each names its own button.
      const button = { Activity: 'Retry', 'the export window': 'Retranscribe' }[name] || view.button.textContent.match(/^(?:Transcribe|Retry transcription|Retry)/)[0];
      assert.match(view.logs.at(-1), /^Not started yet\. Runs on your processor /, label);
      assert.ok(view.logs.at(-1).endsWith(` To start, select ${button}.`), `${label}: ${view.logs.at(-1)}`);
      if (name.startsWith('Library')) assert.equal(view.button.disabled, false, label);
      if (name === 'the export window') assert.equal(view.byId('transcript-export-retranscribe-btn').disabled, false, label);
      void press(view);
      await settle();
      assert.deepEqual(view.retryOptions(), [{ meetingId: '7', transcriptionSelection: { engine: 'parakeet', allowCpu: true } }], label);
    }
  }
});

test('a second press starts although Settings is busy and the saved engine stays unread', async () => {
  const finished = { transcriptionStatus: 'completed', transcriptionError: undefined, transcript: 'text', audioPath: 'a.wav', captionsStatus: 'missing' };
  const toParakeet = {
    transcriptionRequest: { engine: 'qwen3-asr', modelId: SMALL, language: 'en', device: 'cuda' },
    options: { activeEngine: 'parakeet', parakeet: { status: 'ready', device: 'cpu' }, qwen: null },
    busy: 'qwenEngineSettingsBusy',
    selection: { engine: 'parakeet', allowCpu: true },
  };
  const toQwen = {
    transcriptionRequest: { engine: 'parakeet', language: 'en', adapterId: 'parakeet-onnx-linux-cuda-v1' },
    options: { activeEngine: 'qwen3-asr', parakeet: null, qwen: QWEN_READY },
    busy: 'parakeetEngineSettingsBusy',
    selection: { ...SELECTION, allowCpu: true },
  };
  const exportWindow = {
    prepare: (view) => view.page.openTranscriptExportDialog({ suggestedName: 'a', content: 'text', meeting: view.stored.get('7') }),
    press: (view) => view.page.retranscribeMeetingForCaptions('7'),
    note: (view) => view.byId('transcript-export-notice-text').textContent,
  };
  // A re-transcription that was cancelled leaves a row with Retry for a finished recording.
  const activityRow = {
    prepare: (view) => {
      view.set({ transcriptionQueueState: { jobs: [{ meetingId: '7', title: 'Standup', status: 'cancelled' }], activeMeetingId: null, busyCount: 0, seq: 1 } });
      view.page.renderActivityList();
    },
    press: (view) => view.page.retryActivityTranscription('7'),
    note: (view) => said(view),
  };
  for (const { transcriptionRequest, options, busy, selection } of [toParakeet, toQwen]) {
    for (const { prepare, press, note } of [exportWindow, activityRow]) {
      const view = open({ meeting: failed({ ...finished, transcriptionRequest }), ...options });
      view.set({ [busy]: true });
      prepare(view);
      assert.doesNotMatch(note(view), /processor/, busy);
      void press(view);
      await settle();
      assert.deepEqual([view.asked, view.retryOptions()], [[], []], busy);
      assert.match(note(view), /Runs on your processor instead of the graphics card \(GPU\)/, busy);
      void press(view);
      await settle();
      assert.deepEqual(view.retryOptions(), [{ meetingId: '7', transcriptionSelection: selection }], busy);
      assert.equal(view.logs.filter((line) => line.startsWith('Not started yet')).length, 1, busy);
    }
  }
});

test('what a second press agrees to is also said when the export window was closed meanwhile', async () => {
  const finished = { transcriptionStatus: 'completed', transcriptionError: undefined, transcript: 'text', audioPath: 'a.wav', captionsStatus: 'missing' };
  for (const closes of [true, false]) {
    const probes = { parakeet: [] };
    const view = open({ meeting: failed({ ...finished, transcriptionRequest: { engine: 'qwen3-asr', modelId: SMALL, language: 'en', device: 'cuda' } }), activeEngine: 'parakeet', parakeet: null, qwen: QWEN_MISSING, probes });
    const toasts = [];
    view.page.showAppToast = (text, kind) => { toasts.push([text, kind]); };
    view.page.openTranscriptExportDialog({ suggestedName: 'a', content: 'text', meeting: view.stored.get('7') });
    void view.page.retranscribeMeetingForCaptions('7');
    await settle();
    if (closes) view.page.closeTranscriptExportDialog();
    probes.parakeet.forEach((probe) => probe.resolve({ status: 'ready', device: 'cpu' }));
    await settle();
    assert.deepEqual(view.retryOptions(), []);
    assert.equal(toasts.length, closes ? 1 : 0);
    if (closes) {
      assert.match(toasts[0][0], /^Not started yet\. Runs on your processor .* To start, select Retranscribe\.$/);
      assert.equal(toasts[0][1], 'warning');
    }
  }
});

test('agreeing to one move to the processor is no answer for another move or another recording', () => {
  const { getProcessorMoveKey, resolveTranscriptionRetryAvailability } = require('../../src/renderer/transcription-retry-helpers');
  const meeting = failed({ transcriptionStatus: 'completed', transcriptionRequest: { engine: 'parakeet', language: 'en', adapterId: 'parakeet-onnx-linux-cuda-v1' } });
  const context = { preferences: { activeEngine: 'qwen3-asr', qwen3Asr: { modelId: SMALL } }, parakeetStatus: null, qwenStatus: QWEN_READY };
  const key = getProcessorMoveKey(resolveTranscriptionRetryAvailability(meeting, context));
  for (const [id, asked, named] of [['7', key, true], ['8', key, false], ['7', key.replace(SMALL, 'qwen3-asr-1.7b'), false]]) {
    const retry = resolveTranscriptionRetryAvailability(meeting, { ...context, askedProcessorMoves: new Map([[id, asked]]) });
    assert.deepEqual([retry.selection.allowCpu, retry.engineChanged], [true, named], `${id} ${asked}`);
  }
});

const REFUSAL = {
  success: false, code: 'REPLACEMENT_NOT_CONFIRMED', replacement: { speakerNameCount: 3, textEdited: true, stamp: 'stamp-1' },
};
const NAMED = { transcript: '# Standup\n\n**Speaker 1**\n\nHello.', transcriptionResult: { transcriptHash: 'sha256:0' }, audioPath: 'a.wav' };

/** The question on the screen, or null. */
const question = (view) => {
  const dialog = view.page.document.body.children.find((element) => element.classList.contains('question-dialog'));
  if (!dialog) return null;
  const buttons = dialog.querySelectorAll('button');
  return {
    texts: dialog.querySelectorAll('p').map((line) => line.textContent),
    labels: buttons.map((button) => button.textContent),
    focused: view.page.document.activeElement?.textContent,
    press: async (label) => { buttons.find((button) => button.textContent === label).click(); await settle(); await settle(); },
  };
};
const windowOpen = (view) => !view.byId('transcript-export-modal').classList.contains('hidden');

const CALLERS = {
  History: async (view) => { await view.page.selectMeeting('7'); void view.page.retryMeetingTranscription(); },
  Activity: async (view) => { void view.page.retryActivityTranscription('7'); },
  'the export window': async (view) => {
    view.page.setupTranscriptExportDialog();
    view.page.openTranscriptExportDialog({ suggestedName: 'Standup', content: 'text', meeting: view.stored.get('7') });
    view.byId('transcript-export-retranscribe-btn').click();
  },
};

/** One caller up to the question that main's refusal brings. */
async function askedBy(caller, meeting = failed(NAMED)) {
  const view = open({ meeting });
  view.byId('transcript-export-modal').classList.add('hidden');
  await CALLERS[caller](view);
  await settle();
  assert.equal(question(view), null, 'nothing is asked before main says what would be lost');
  view.retries[0].resolve(REFUSAL);
  await settle();
  return view;
}

test('every Retry asks before it replaces names or edited text, and sends back what was shown', async () => {
  for (const caller of Object.keys(CALLERS)) {
    const view = await askedBy(caller);
    const asked = question(view);
    assert.deepEqual(asked.texts, ['Standup', '3 speaker names and your text edits will be lost.'], caller);
    assert.deepEqual(asked.labels, ['Cancel', 'Save a copy first', 'Replace transcript']);
    assert.equal(asked.focused, 'Cancel');

    // The names changed while the question was open, so main refuses once more and the user sees the new state.
    await asked.press('Replace transcript');
    assert.equal(view.retryOptions()[1].replacementStamp, 'stamp-1');
    view.retries[1].resolve({ ...REFUSAL, replacement: { speakerNameCount: 1, textEdited: false, stamp: 'stamp-2' } });
    await settle();
    assert.deepEqual(question(view).texts, ['Standup', '1 speaker name will be lost.']);
    await question(view).press('Replace transcript');
    assert.equal(view.retryOptions()[2].replacementStamp, 'stamp-2');
    assert.deepEqual({ ...view.retryOptions()[2], replacementStamp: undefined }, { ...view.retryOptions()[0], replacementStamp: undefined }, 'the engine of the Retry stays');
    view.retries[2].resolve({ meeting: { id: '7' } });
    await settle(); await settle();
    assert.equal(question(view), null);
    assert.ok(view.logs.some((line) => /completed\.$/.test(line)), caller);
  }
});

test('every Retry says that the transcript file is missing and offers no copy of it', async () => {
  for (const caller of Object.keys(CALLERS)) {
    const view = open({ meeting: failed(NAMED) });
    view.byId('transcript-export-modal').classList.add('hidden');
    await CALLERS[caller](view);
    await settle();
    view.retries[0].resolve({ ...REFUSAL, replacement: { speakerNameCount: 0, textEdited: false, textMissing: true, stamp: 'gone' } });
    await settle();
    assert.deepEqual(question(view).texts, ['Standup', 'The transcript file is missing. A new transcript will replace it.'], caller);
    assert.deepEqual(question(view).labels, ['Cancel', 'Replace transcript']);
    assert.equal(question(view).focused, 'Cancel');
    assert.equal(view.retries.length, 1, 'nothing goes on without a yes');
    await question(view).press('Replace transcript');
    assert.equal(view.retryOptions()[1].replacementStamp, 'gone', caller);
  }
});

test('Cancel keeps the transcript, starts nothing and gives the button back', async () => {
  for (const caller of Object.keys(CALLERS)) {
    const view = await askedBy(caller);
    await question(view).press('Cancel');
    assert.equal(view.retries.length, 1, caller);
    assert.equal(view.logs.some((line) => /completed|failed/i.test(line)), false, view.logs.join());
    assert.match(view.logs.at(-1), /wasn’t changed/);
    if (caller === 'Library') assert.deepEqual([view.button.disabled, view.button.textContent, view.button.getAttribute('aria-label')],
      [false, 'Retry', 'Retry transcription']);
    if (caller === 'the export window') {
      const again = view.byId('transcript-export-retranscribe-btn');
      assert.deepEqual([windowOpen(view), again.disabled, again.textContent], [true, false, 'Retranscribe']);
    }
  }
});

test('"Save a copy first" opens the export window of that recording, or returns to the open one', async () => {
  for (const caller of Object.keys(CALLERS)) {
    const view = await askedBy(caller);
    const before = view.run('activeTranscriptExportContext');
    await question(view).press('Save a copy first');
    assert.equal(view.retries.length, 1, 'nothing is replaced');
    assert.equal(windowOpen(view), true, caller);
    const context = view.run('activeTranscriptExportContext');
    assert.equal(context.meetingId, '7');
    if (caller === 'the export window') assert.equal(context, before, 'the same window');
    else assert.equal(context.content, NAMED.transcript);
  }
});

test('a transcript that cannot be read is named where the user is, and nothing counts as finished', async () => {
  for (const caller of Object.keys(CALLERS)) {
    const view = open({ meeting: failed(NAMED) });
    const toasts = [];
    view.page.showAppToast = (...args) => { toasts.push(args); };
    await CALLERS[caller](view);
    await settle();
    view.retries[0].resolve({ success: false, code: 'TRANSCRIPT_NOT_READABLE', error: 'It could not be read.' });
    await settle();
    assert.deepEqual(plain(toasts), [['It could not be read.', 'error']], caller);
    assert.equal(view.logs.some((line) => /completed/.test(line)), false);
  }
});

test('a question that is already open is not pushed away by one that comes late', async () => {
  const view = await askedBy('Activity');
  void view.page.retryActivityTranscription('8');
  await settle();
  view.retries[1].resolve(REFUSAL);
  await settle(); await settle();
  assert.equal(question(view).texts[0], 'Standup');
  assert.match(view.logs.at(-1), /The transcript for Other wasn’t changed/);
  await question(view).press('Replace transcript');
  assert.deepEqual(view.retryOptions().slice(2).map((options) => [options.meetingId, options.replacementStamp]), [['7', 'stamp-1']]);
});

test('a waiting recording that main left for the user says so everywhere, and Retry is offered', async () => {
  const held = waiting({ ...NAMED, transcriptionRequest: { engine: 'parakeet', language: 'en' } });
  const row = { ...held, transcript: undefined };
  const view = open({ meeting: held, parakeet: { status: 'ready' }, activeEngine: 'parakeet' });
  view.set({ meetings: [row] });
  const push = (waitingForUser, seq) => view.page.applyTranscriptionQueueState({ jobs: [], waitingForUser, busyCount: 0, seq });
  push([], 1);
  await view.page.selectMeeting('7');
  assert.equal(view.byId('resume-pending-banner').style.display, 'flex');

  view.page.applyTranscriptionQueueState(queued(2));
  assert.match(view.pane(), /^Transcribing…/);
  push(['7'], 3);
  assert.doesNotMatch(view.pane(), /Transcribing…/);
  assert.match(view.byId('transcript-retry').textContent, /The transcript from before is kept below/);
  assert.equal(view.byId('resume-pending-banner').style.display, 'none');
  assert.match(view.byId('meeting-list').textContent, /Needs confirmation/);
  assert.equal(chip(view).textContent, ACTIVITY_CHIP_LABELS.waits_for_answer);
  assert.ok(view.activity().querySelectorAll('button').some((button) => button.textContent === 'Retry'));
  assert.equal(view.button.textContent, 'Retry');

  push([], 4);
  assert.match(view.byId('meeting-list').textContent, /Waiting/);
});

test('the replacement question shows the recording as what it is about', async () => {
  const { page } = loadRendererPage();
  const asked = page.transcriptionRetryHelpers.describeReplacementQuestion({ speakerNameCount: 2, textEdited: true }, 'Standup');
  assert.deepEqual([asked.subject, asked.message], ['Standup', '2 speaker names and your text edits will be lost.']);
  const missing = page.transcriptionRetryHelpers.describeReplacementQuestion({ speakerNameCount: 2, textMissing: true }, 'Standup');
  assert.equal(missing.message, 'The transcript file is missing. A new transcript will replace it. 2 speaker names will be lost.');
  const untitled = page.transcriptionRetryHelpers.describeReplacementQuestion({ textEdited: true });
  assert.deepEqual([untitled.subject, untitled.message], ['', 'Your text edits will be lost.']);
});

test('the replacement question says so when nobody knows whether the text was edited', async () => {
  const { page } = loadRendererPage();
  const ask = (replacement) => page.transcriptionRetryHelpers.describeReplacementQuestion(replacement).message;
  assert.equal(ask({ textMayBeEdited: true }), 'Any text edits will be lost. AvaNevis can’t tell whether this transcript was edited.');
  assert.equal(ask({ speakerNameCount: 1, textMayBeEdited: true }),
    '1 speaker name and any text edits will be lost. AvaNevis can’t tell whether this transcript was edited.');
  assert.equal(ask({ speakerNameCount: 1, textMayBeEdited: false }), '1 speaker name will be lost.');
});

test('the export window gives the reason that main saved with the recording, because the error itself comes without a code', async () => {
  const request = { engine: 'parakeet', language: 'en', attemptId: 'before' };
  const meeting = failed({ transcriptionStatus: 'completed', transcriptionError: undefined, transcript: 'text', audioPath: 'a.wav', captionsStatus: 'missing', transcriptionRequest: request });
  const view = open({ meeting, parakeet: { status: 'ready' } });
  view.page.openTranscriptExportDialog({ suggestedName: 'a', content: 'text', meeting });
  void view.page.retranscribeMeetingForCaptions('7');
  view.stored.set('7', { ...meeting, transcriptionStatus: 'failed', transcriptionError: 'PARAKEET_OUT_OF_MEMORY', transcriptionRequest: { ...request, attemptId: 'now' } });
  view.retries[0].reject(new Error("Error invoking remote method 'retry-transcription': Error: std::bad_alloc"));
  await settle();
  await settle();
  assert.match(view.byId('transcript-export-error').textContent, /^Couldn’t transcribe this recording\. Ran out of memory\. /);
});

test('a Retry transcription that main refuses from Home, or after the export window was closed, says so in an error that stays', async () => {
  const finished = { transcriptionStatus: 'completed', transcriptionError: undefined, transcript: 'text', audioPath: 'a.wav', captionsStatus: 'missing' };
  const fromHome = { meeting: failed(), press: (view) => { view.page.retryActivityTranscription('7'); } };
  const fromExport = {
    meeting: failed(finished),
    press: (view) => {
      view.page.openTranscriptExportDialog({ suggestedName: 'a', content: 'text', meeting: view.stored.get('7') });
      view.page.retranscribeMeetingForCaptions('7');
      view.page.closeTranscriptExportDialog();
    },
  };
  for (const { meeting, press } of [fromHome, fromExport]) {
    for (const [text, expected] of [
      ['Audio file was not found.', /^Couldn’t transcribe "Standup"\. Audio file not found\. It may have been moved or deleted\. If you moved it, put it back /],
      ['Set up Parakeet v3 in Settings > Transcription first.', /^Couldn’t transcribe "Standup"\. Set up Parakeet v3 in Settings > Transcription first\.$/],
      ['Transcription request was not saved.', /^Couldn’t transcribe "Standup"\. The request to transcribe was not saved\. /],
      ['Cancelled by user', null],
      ['Meeting was deleted before transcription finished.', null],
    ]) {
      const view = open({ meeting, parakeet: { status: 'ready' } });
      // The recording can be the open one in History, which nobody sees from Home.
      view.set({ currentMeetingId: '7' });
      press(view);
      await settle();
      view.retries[0].reject(new Error(`Error invoking remote method 'retry-transcription': Error: ${text}`));
      await settle();
      await settle();
      const error = view.byId('app-toast').querySelector('[role="alert"]')?.textContent || '';
      if (expected) assert.match(error, expected); else assert.equal(error, '', text);
      assert.equal(view.logs.filter((line) => line === `Transcription failed: ${text}`).length, 1, 'the log has it once');
    }
  }
});

test('when the check of the engines ends a Retry transcription, Home and a closed export window say why', async () => {
  const reason = 'This recording was saved to use a graphics card (GPU), while Parakeet v3 runs on your processor (CPU).';
  const finished = { transcriptionStatus: 'completed', transcriptionError: undefined, transcript: 'text', audioPath: 'a.wav', captionsStatus: 'missing', transcriptionRequest: { ...SELECTION, language: 'en' } };
  const exportWindow = (view) => {
    view.page.openTranscriptExportDialog({ suggestedName: 'a', content: 'text', meeting: view.stored.get('7') });
    void view.page.retranscribeMeetingForCaptions('7');
  };
  const closed = `Can’t transcribe "Standup". ${reason}`;
  for (const [name, extra, activeEngine, press, inToast, inWindow] of [
    ['Home', {}, 'qwen3-asr', (view) => { void view.page.retryActivityTranscription('7'); }, closed, ''],
    ['the export window, closed', finished, 'parakeet', (view) => { exportWindow(view); view.page.closeTranscriptExportDialog(); }, closed, ''],
    ['the export window, open', finished, 'parakeet', exportWindow, '', reason],
  ]) {
    const probes = { parakeet: [] };
    const view = open({ meeting: failed(extra), activeEngine, parakeet: null, probes });
    // What the check says, whichever engines lead to it.
    view.page.getMeetingRetry = () => (view.run('parakeetEngineStatus') ? { available: false, reason, uncheckedEngines: [] }
      : { available: true, needsCheck: true, uncheckedEngines: ['parakeet'], selection: null });
    press(view);
    await settle();
    assert.equal(probes.parakeet.length, 1, name);
    probes.parakeet[0].resolve({ status: 'not-installed' });
    await settle();
    assert.deepEqual(view.retryOptions(), [], name);
    assert.equal(view.byId('app-toast').querySelector('[role="alert"]')?.textContent || '', inToast, name);
    assert.equal(view.byId('transcript-export-error').textContent, inWindow, name);
    if (inToast) assert.equal(view.logs.at(-1), inToast, name);
  }
});

test('an error in the export window is brought into view, because the window scrolls under its buttons', () => {
  const { page, byId } = loadRendererPage();
  const seen = [];
  byId('transcript-export-error').scrollIntoView = (options) => { seen.push(options.block); };
  page.showTranscriptExportError('Transcription failed.');
  page.showTranscriptExportError('');
  assert.deepEqual([seen, byId('transcript-export-error').hidden], [['nearest'], true]);
});

test('a transcription that failed because its TinyASR model is not there says which one to download', async () => {
  const request = { engine: 'tinyasr', modelId: 'tinyasr-fa', language: 'fa' };
  const meeting = failed({ language: 'fa', transcriptionError: 'TinyASR model files are missing or damaged.', transcriptionRequest: request });
  const missing = open({ meeting, activeEngine: 'parakeet' });
  await missing.page.selectMeeting('7');
  assert.match(missing.pane(), /^Couldn’t transcribe\. Download speech files to transcribe this recording\./);
  // The model is there, so its files are what was wrong.
  const damaged = open({ meeting, activeEngine: 'parakeet', tiny: TINY_READY });
  await damaged.page.selectMeeting('7');
  assert.match(damaged.pane(), /Speech files are missing or damaged/);
});
