'use strict';

/** Record with choices of languages: what is shown, what a start asks for, and what is missing. */

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadRendererPage, plain, settle } = require('./renderer-page-helpers');

const SMALL = 'qwen3-asr-0.6b';
const tiny = (states = {}) => ({
  status: Object.values(states).includes(true) ? 'ready' : 'not-installed', supported: true,
  models: ['tinyasr-fa', 'tinyasr-pl-cs-sk', 'tinyasr-ja'].map((id) => ({
    id, displayName: id === 'tinyasr-fa' ? 'TinyASR Persian' : id, ready: states[id] === true, needsRepair: states[id] === 'repair',
    downloadFacts: { totalBytes: 40e6, parts: [] }, requiredFreeBytes: 9e7,
  })),
});

/** The page after its start, with settings as they are stored. `starts` holds what main was asked to record. */
async function open({ settings = {}, parakeet = { status: 'ready' }, qwen = { status: 'not-installed', supported: true, models: [] }, tinyAsr = tiny(), isStoreBuild = false, systemLanguages = ['en-US'], session = new Map(), electronAPI = {} } = {}) {
  const starts = [];
  const finalized = [];
  const setups = [];
  const questions = [];
  const current = { tinyAsr };
  const loaded = loadRendererPage({
    globals: {
      alert() {}, confirm: (text) => { questions.push(text); return true; },
      // It outlives a reload of the window, and not the app.
      sessionStorage: { getItem: (key) => session.get(key) ?? null, setItem: (key, value) => { session.set(key, value); }, removeItem: (key) => { session.delete(key); } },
    },
    electronAPI: {
      getDistributionMode: async () => ({ isStoreBuild }),
      getSystemInfo: async () => ({ systemLanguages }),
      listMeetings: async () => [],
      getTranscriptionEngineStatus: async ({ engine }) => ({ parakeet, tinyasr: current.tinyAsr }[engine] || qwen),
      setupTranscriptionEngine: (options) => new Promise((resolve) => { setups.push({ options: plain(options), resolve }); }),
      startRecording: async (request) => { starts.push(plain(request.transcriptionSelection)); return { success: true, sessionId: `s${starts.length}`, startedAt: 1 }; },
      finalizeRecordingTranscription: async (request) => {
        finalized.push(plain(request.transcriptionSelection));
        return { success: true, enqueued: true, meeting: { id: String(finalized.length), audioPath: 'a.opus', transcriptionStatus: 'pending', transcriptionRequest: request.transcriptionSelection } };
      },
      ...electronAPI,
    },
  });
  const { page, byId, run, set } = loaded;
  page.setTimeout = () => 0;
  page.setInterval = () => 0;
  page.addLog = () => {};
  for (const name of ['updateButtonUI', 'startTimer', 'stopTimer', 'syncSourceMuteControlsUI', 'renderActivityList', 'startRecordingPresencePoll']) page[name] = () => {};
  page.runRecordingPreflightChecks = async () => true;
  page.saveSettings({ recordingReminderSeen: true, onboardingCompleted: true, hasRecordedBefore: true, ...settings });
  await page.getCachedDistributionMode();
  page.loadTranscriptionPreferences();
  page.setupDeviceSelectListeners();
  page.setupHomeAiAddonCTA();
  set({ parakeetEngineStatus: parakeet, qwenEngineStatus: qwen, tinyAsrEngineStatus: tinyAsr, homePromptContext: { platform: 'linux', arch: 'x64' }, audioVisualizer: { start() {}, stop() {} } });
  run('micSelect').value = 'mic';
  byId('parakeet-pre-record-modal').classList.add('hidden');
  const select = run('languageSelect');
  const banner = () => {
    page.updateHomeAiAddonCTA(null);
    return byId('parakeet-setup-banner').style.display === 'flex'
      ? ['title', 'message', 'btn'].map((part) => byId(`parakeet-setup-banner-${part}`).textContent) : null;
  };
  return {
    ...loaded, starts, finalized, setups, questions, select, banner, current,
    choose: (language) => { select.value = language; select.fire('change'); },
    offered: () => select.children.flatMap((child) => (child.children.length && !child.value ? child.children : [child])).map(({ value }) => value),
    /** Presses Start; `answer` is the button of the question about a missing model, when it is asked. */
    async start(answer = '') {
      const pressed = page.startRecording('mic-only');
      await settle();
      const asked = byId('parakeet-pre-record-modal').classList.contains('hidden') ? null
        : ['title', 'description', 'setup-btn'].map((part) => byId(`parakeet-pre-record-${part}`).textContent);
      if (answer) byId(`parakeet-pre-record-${answer}-btn`).fire('click');
      await settle();
      if (!asked || answer) await pressed;
      return asked;
    },
    end: () => page.setRecordingState('idle'),
  };
}
const CHOSEN = { recordingLanguages: ['en', 'fa'], usualLanguage: 'fa', languageModels: {} };

test('a recording starts in the usual language with its model, and another language counts for one recording only', async () => {
  const view = await open({ settings: CHOSEN, tinyAsr: tiny({ 'tinyasr-fa': true }) });
  assert.equal(view.select.value, 'fa');
  assert.equal(view.offered().includes('auto'), false, 'Parakeet does not take Persian');
  assert.equal(view.offered().length, 71);
  assert.equal(view.select.title, 'Transcribed with TinyASR Persian.');
  assert.equal(view.banner(), null);
  assert.equal(await view.start(), null);
  assert.deepEqual(view.starts, [{ engine: 'tinyasr', modelId: 'tinyasr-fa', language: 'fa' }]);

  assert.equal(view.select.disabled, true);
  view.set({ currentAudioFile: '/rec/a.opus', currentRecordingDurationSeconds: 5 });
  await view.page.transcribeAudio();
  assert.deepEqual(view.finalized, [{ engine: 'tinyasr', modelId: 'tinyasr-fa', language: 'fa' }]);

  view.choose('de');
  assert.equal(view.select.title, 'Parakeet v3 detects the language automatically.');
  await view.start();
  assert.deepEqual(view.starts[1], { engine: 'parakeet', language: 'de' }, 'a language that is not among the chosen ones');
  assert.equal(view.select.value, 'de', 'the running recording shows its own language');
  await view.page.transcribeAudio();
  assert.equal(view.finalized[1].language, 'de');
  assert.equal(view.select.value, 'fa', 'the next one starts with the usual language again');
  await view.start();
  assert.equal(view.starts[2].language, 'fa');
  assert.equal(view.page.loadSettings().transcriptionLanguage, 'auto', 'a pick is no setting');
});

test('a missing model is named with its language before a recording, and only a press downloads it', async () => {
  const view = await open({ settings: CHOSEN });
  assert.deepEqual(view.banner(), ['TinyASR Persian isn’t set up', 'Download it to transcribe Persian. You can still record audio now.', 'Download']);
  view.page.renderNextStopHint();
  const asked = await view.start('audio-only');
  assert.deepEqual(asked, ['TinyASR Persian isn’t set up',
    'Download it to transcribe Persian. You can also record audio now and transcribe it later in Library. Nothing downloads automatically.', 'Download']);
  assert.deepEqual([view.starts, view.setups], [[{ engine: 'tinyasr', modelId: 'tinyasr-fa', language: 'fa' }], []], 'the recording keeps its language');
  view.end();

  // English needs Parakeet, which is there.
  view.choose('en');
  assert.equal(view.banner(), null);
  view.choose('fa');
  view.byId('parakeet-setup-banner-btn').fire('click');
  await settle();
  assert.match(view.questions[0], /^Download TinyASR Persian to this device\?/);
  assert.deepEqual(view.setups[0].options, { engine: 'tinyasr', modelId: 'tinyasr-fa', operation: 'install' });
  assert.deepEqual(view.banner().slice(0, 1), ['Setting up TinyASR Persian…']);
  view.current.tinyAsr = tiny({ 'tinyasr-fa': true });
  view.setups[0].resolve({ ok: true });
  await settle();
  assert.equal(view.banner(), null);
  assert.match(view.byId('app-toast').textContent, /TinyASR Persian is ready\. You can now transcribe Persian\./);
});

test('a missing Qwen3-ASR is not replaced by Parakeet, and a model whose status is not known is read first', async () => {
  const chinese = { recordingLanguages: ['en', 'zh'], usualLanguage: 'zh', languageModels: {} };
  const view = await open({ settings: chinese });
  assert.deepEqual(view.banner(), ['Qwen3-ASR 0.6B isn’t set up', 'Set it up in Settings > Transcription to transcribe Chinese. You can still record audio now.', 'Open Transcription settings']);

  const unread = await open({ settings: CHOSEN });
  unread.set({ tinyAsrEngineStatus: null });
  assert.equal(unread.banner(), null, 'not known is not missing');
  assert.equal((await unread.start('cancel'))[0], 'TinyASR Persian isn’t set up', 'and it is not ready either');
  assert.deepEqual(unread.starts, []);
});

test('the Microsoft Store build uses TinyASR for Chinese, and has no Filipino', async () => {
  const view = await open({ settings: { recordingLanguages: ['zh', 'fil'], usualLanguage: 'fil', languageModels: {} }, isStoreBuild: true });
  assert.equal(view.select.value, 'zh');
  assert.equal(view.offered().includes('fil'), false);
  assert.equal(view.banner()[0], 'TinyASR Chinese isn’t set up');
  assert.deepEqual(plain(view.page.loadSettings().recordingLanguages), ['zh', 'fil'], 'what is stored stays');
});

test('an upgrade goes on as before, and the first change of the languages ends it', async () => {
  const before = {
    schemaVersion: 1, activeEngine: 'qwen3-asr', transcriptionLanguage: 'auto', whisper: { language: 'en', modelSize: 'small' },
    qwen3Asr: { modelId: SMALL, contextTerms: 'Ava' }, recordingLanguages: ['en', 'fa'],
  };
  const ready = { status: 'ready', supported: true, models: [{ id: SMALL, ready: true, installed: true }] };
  const view = await open({ settings: before, qwen: ready });
  const expected = { engine: 'qwen3-asr', modelId: SMALL, language: 'auto', contextTerms: 'Ava' };
  assert.deepEqual(plain(view.page.snapshotTranscriptionSelection()), expected);
  await view.page.fillRecordingLanguagesOnce();
  assert.deepEqual([view.select.value, view.banner(), view.setups], ['auto', null, []]);
  await view.start();
  assert.deepEqual(view.starts, [expected]);
  const stored = view.page.loadSettings();
  assert.deepEqual(plain([stored.keptAuto, stored.usualLanguage, stored.languageModels]), ['qwen3-asr', 'en', { en: SMALL, fa: SMALL }]);
  await view.page.fillRecordingLanguagesOnce();
  assert.deepEqual(plain(view.page.loadSettings()), plain(stored), 'a second start changes nothing');

  view.end();
  view.page.saveRecordingLanguages(['en', 'fa', 'ja']);
  assert.deepEqual([view.select.value, view.page.loadSettings().keptAuto, view.offered().includes('auto')], ['en', undefined, false]);
  assert.equal(plain(view.page.snapshotTranscriptionSelection()).modelId, SMALL, 'English keeps the model it had');
  view.choose('ja');
  assert.equal(view.banner()[0], 'TinyASR Japanese isn’t set up');
});

test('"Use" on an engine card counts for the chosen languages, and a first start has no earlier engine', async () => {
  const view = await open({ settings: { ...CHOSEN, transcriptionLanguage: 'fa' } });
  const writes = [];
  const { saveSettings } = view.page;
  view.page.saveSettings = (change) => { writes.push(plain(change)); saveSettings(change); };
  view.page.useTranscriptionEngine('qwen3-asr', SMALL);
  assert.deepEqual([writes[0].activeEngine, writes[0].qwen3Asr, writes[0].transcriptionLanguage], ['qwen3-asr', { modelId: SMALL }, 'fa'], 'the first write has all of it');
  assert.deepEqual(plain(view.page.loadSettings().languageModels), { en: SMALL, fa: SMALL });
  assert.deepEqual(plain(view.page.snapshotTranscriptionSelection()), { engine: 'qwen3-asr', modelId: SMALL, language: 'fa' });

  const { page } = loadRendererPage();
  page.loadTranscriptionPreferences();
  page.saveSettings({ onboardingCompleted: true });
  page.saveRecordingLanguages(['cs']);
  assert.equal(plain(page.snapshotTranscriptionSelection()).modelId, 'tinyasr-pl-cs-sk');
});

test('models are set up one after the other: a failure or a cancel does not stop the rest', async () => {
  const { page } = loadRendererPage();
  const running = [];
  const seen = [];
  const cancelled = [];
  const runner = page.createModelSetupRunner({
    setUp: ({ modelId }) => new Promise((resolve, reject) => { running.push({ modelId, resolve, reject }); }),
    cancel: async ({ modelId }) => { cancelled.push(modelId); running.at(-1).resolve({ state: 'cancelled' }); },
    onChange: ({ modelId }, { state }) => { seen.push(`${modelId} ${state}`); },
  });
  const results = ['a', 'b', 'c', 'd'].map((modelId) => runner.add({ engine: 'tinyasr', modelId }));
  assert.equal(runner.add({ engine: 'tinyasr', modelId: 'a' }), results[0], 'the same model joins');
  await settle();
  assert.deepEqual(plain(runner.list().map(({ modelId, state }) => [modelId, state])), [['a', 'running'], ['b', 'waiting'], ['c', 'waiting'], ['d', 'waiting']]);
  running[0].reject(new Error('no space'));
  await settle();
  await runner.cancel('c');
  await runner.cancel('b');
  await settle();
  assert.deepEqual([running.map(({ modelId }) => modelId), cancelled], [['a', 'b', 'd'], ['b']]);
  running[2].resolve({ state: 'done' });
  assert.deepEqual((await Promise.all(results)).map(({ state }) => state), ['failed', 'cancelled', 'cancelled', 'done']);
  assert.deepEqual(plain(runner.list()), []);
  assert.equal(seen.at(-1), 'd done');
});

const TINY_READY = { settings: CHOSEN, tinyAsr: tiny({ 'tinyasr-fa': true }) };

test('a pick ends with a discarded recording, and stays when nothing was started', async () => {
  const outcomes = {
    'a start that failed': [{ startRecording: async () => ({ success: false, message: 'no mic' }) }, 'de'],
    'a busy recorder': [{ startRecording: async () => ({ success: false, code: 'RECORDER_BUSY' }) }, 'de'],
  };
  for (const [name, [electronAPI, expected]] of Object.entries(outcomes)) {
    const view = await open({ ...TINY_READY, electronAPI });
    view.page.waitForSecondAttempt = async () => true;
    view.page.reportStartFailure = () => {};
    view.choose('de');
    await view.start();
    assert.deepEqual([view.run('recordingState'), view.select.value], ['idle', expected], name);
  }
  const refused = await open(TINY_READY);
  refused.choose('de');
  refused.page.runRecordingPreflightChecks = async () => false;
  await refused.start();
  assert.equal(refused.select.value, 'de', 'the checks said no');
  refused.page.runRecordingPreflightChecks = async () => { refused.set({ discardRequestedForStart: true }); return true; };
  await refused.start();
  assert.equal(refused.select.value, 'fa', 'discarded while it started');

  const discarded = await open(TINY_READY);
  discarded.choose('de');
  await discarded.start();
  discarded.page.setRecordingState('cancelling');
  assert.equal(discarded.select.value, 'de');
  discarded.end();
  assert.equal(discarded.select.value, 'fa');
});

test('a pick that is made while a recording is saved belongs to the next one', async () => {
  const view = await open(TINY_READY);
  await view.start();
  view.page.setRecordingState('stopping');
  view.choose('de');
  view.set({ currentAudioFile: '/rec/a.opus' });
  await view.page.transcribeAudio();
  assert.deepEqual([view.finalized[0].language, view.select.value], ['fa', 'de']);
  await view.start();
  assert.equal(view.starts[1].language, 'de');
});

test('a pick survives a reload, a running recording keeps showing its language, and a pick that was used does not come back', async () => {
  const session = new Map();
  const first = await open({ ...TINY_READY, session });
  first.choose('de');
  const reloaded = await open({ ...TINY_READY, session });
  assert.equal(reloaded.select.value, 'de');
  await reloaded.start();

  const during = await open({ ...TINY_READY, session });
  during.page.setRecordingState('initializing');
  during.page.setRecordingState('idle');
  assert.equal(during.select.value, 'de', 'main has not said yet whether a recording runs');
  during.page.setRecordingState('recording');
  assert.equal(during.select.value, 'de');
  during.set({ currentAudioFile: '/rec/a.opus' });
  await during.page.transcribeAudio();
  assert.deepEqual([during.finalized[0].language, during.select.value], ['de', 'fa']);

  // It ended while no window was there.
  const other = new Map();
  const before = await open({ ...TINY_READY, session: other });
  before.choose('de');
  await before.start();
  const after = await open({ ...TINY_READY, session: other, electronAPI: { getRecordingState: async () => ({ state: 'idle' }) } });
  after.page.setupEventListeners = () => {};
  after.page.setupRecordingRecoveryUi = () => {};
  after.page.queryRecordingRecoveryState = async () => {};
  await after.page.ensureRecordingHydration();
  assert.equal(after.select.value, 'fa');
  assert.equal((await open(TINY_READY)).select.value, 'fa', 'a new start of the app begins with the start choice');
  session.set('avanevis-record-language', '{"language":5}');
  assert.equal((await open({ ...TINY_READY, session })).select.value, 'fa', 'a damaged pick is none');
});

test('the language can be changed until Stop, also to one whose model is missing, and a change that fails goes back', async () => {
  const asked = [];
  const view = await open({
    ...TINY_READY,
    electronAPI: {
      setRecordingTranscriptionSelection: (request) => new Promise((resolve) => { asked.push({ request: plain(request), resolve }); }),
    },
  });
  const toasts = [];
  view.page.showAppToast = (text) => { toasts.push(text); };
  await view.start();
  view.set({ activeRecordingSessionId: 7, recordingHydrated: true, isInitializing: false });
  view.page.setRecordingState('recording');
  view.page.updateControlsState();
  assert.equal(view.select.disabled, false);

  view.choose('ja');
  assert.deepEqual(asked[0].request, { sessionId: 7, transcriptionSelection: { engine: 'tinyasr', modelId: 'tinyasr-ja', language: 'ja' } });
  assert.equal(view.run('getRunningRecordLanguage()'), 'fa', 'main has not got it yet');
  asked[0].resolve({ success: true, transcriptionSelection: { ...asked[0].request.transcriptionSelection, attemptId: 'x' } });
  await settle();
  assert.deepEqual([view.select.value, view.run('activeRecordingTranscriptionSelection.attemptId')], ['ja', 'x']);
  assert.match(view.banner()[0], /isn’t set up/, 'the missing model is offered while the recording runs');

  view.choose('de');
  asked[1].resolve({ success: false, message: 'no' });
  await settle();
  assert.equal(view.select.value, 'ja');
  assert.deepEqual(toasts, ['The language could not be changed. This recording is still in Japanese.']);

  // Stop comes before the answer: the result of the recording names the language, and not the page.
  view.choose('de');
  view.page.setRecordingState('stopping');
  view.page.updateControlsState();
  assert.equal(view.select.disabled, true);
  asked[2].resolve({ success: true, transcriptionSelection: { language: 'de' } });
  await settle();
  assert.equal(view.run('activeRecordingTranscriptionSelection.language'), 'ja');
  view.set({ currentAudioFile: '/rec/a.opus' });
  await view.page.transcribeAudio({ transcriptionSelection: { engine: 'parakeet', language: 'de' } });
  assert.deepEqual([view.finalized[0].language, view.select.value], ['de', 'fa'], 'the next recording starts as before');
});

test('the language that main has is shown again after a stop that failed and after a reload, and an old answer moves nothing back', async () => {
  const asked = [];
  const options = { ...TINY_READY, electronAPI: { setRecordingTranscriptionSelection: (request) => new Promise((resolve) => { asked.push({ request: plain(request), resolve }); }) } };
  const japanese = { engine: 'tinyasr', modelId: 'tinyasr-ja', language: 'ja' };
  const inMain = { state: 'recording', sessionId: 7, startedAt: 1, captureMode: 'mic-only', mutedSources: {}, transcriptionSelection: japanese };
  const view = await open(options);
  await view.start();
  view.set({ activeRecordingSessionId: 7, recordingHydrated: true, isInitializing: false });
  view.page.setRecordingState('recording');
  view.choose('ja');
  view.page.setRecordingState('stopping');
  asked[0].resolve({ success: true, transcriptionSelection: japanese });
  await settle();
  view.page.showRecordingFromMain(inMain);
  assert.deepEqual([view.select.value, view.run('getRunningRecordLanguage()')], ['ja', 'ja']);

  const reloaded = await open({ ...TINY_READY, session: new Map() });
  reloaded.page.showRecordingFromMain(inMain);
  assert.equal(reloaded.select.value, 'ja');
  reloaded.page.showRecordingFromMain({ ...inMain, transcriptionSelection: null });
  assert.equal(reloaded.select.value, 'ja', 'nothing is known, so nothing changes');

  view.choose('de');
  view.choose('fa');
  asked[1].resolve({ success: true, transcriptionSelection: { engine: 'parakeet', language: 'de' } });
  await settle();
  assert.equal(view.select.value, 'fa', 'the newer change is on its way');
  asked[2].resolve({ success: true, transcriptionSelection: { engine: 'tinyasr', modelId: 'tinyasr-fa', language: 'fa' } });
  await settle();
  assert.equal(view.run('getRunningRecordLanguage()'), 'fa');
});

test('a fixed language of an earlier version is the start until the languages change, and Settings sets the start', async () => {
  const before = {
    schemaVersion: 1, activeEngine: 'parakeet', transcriptionLanguage: 'de', whisper: { language: 'en', modelSize: 'small' }, recordingLanguages: ['de', 'en'],
  };
  const view = await open({ settings: before });
  await view.page.fillRecordingLanguagesOnce();
  assert.equal(view.select.value, 'de', 'the rule would give Auto-detect');
  view.choose('en');
  await view.start();
  view.end();
  assert.equal(view.select.value, 'de');
  view.choose('it');
  view.page.saveRecordingLanguages(['de', 'en', 'fr']);
  assert.equal(view.select.value, 'auto', 'the change ends the fixed language and a pick that was not used');

  view.page.setupRecordingAndExportSettings();
  const start = view.byId('settings-default-language');
  start.value = 'fr';
  start.fire('change');
  assert.deepEqual([view.select.value, view.page.loadSettings().transcriptionLanguage], ['fr', 'fr']);
  await view.start();
  start.value = 'en';
  start.fire('change');
  assert.equal(view.select.value, 'fr', 'the running recording');
  view.end();
  assert.equal(view.select.value, 'en');
});

test('the first fill at a later start leaves every choice as it is, and only fills the list and the usual language', async () => {
  const german = async () => [1, 2].map((id) => ({ id: String(id), language: 'de', model: 'parakeet' }));
  const ready = { status: 'ready', supported: true, models: [{ id: SMALL, ready: true, installed: true }] };
  const first = { languageModels: {}, recordingLanguages: undefined };
  for (const [name, settings, pick, languages, usual] of [
    ['"Use" on Qwen3-ASR with Auto-detect', { ...first, activeEngine: 'qwen3-asr', qwen3Asr: { modelId: SMALL }, keptAuto: 'qwen3-asr' }, '', ['de'], 'de'],
    ['Chinese as the start in Settings', { ...first, transcriptionLanguage: 'zh' }, '', ['de', 'zh'], 'zh'],
    ['Persian picked on Record', first, 'fa', ['de'], 'de'],
    ['another model', { ...first, transcriptionLanguage: 'fa', languageModels: { fa: SMALL } }, '', ['de', 'fa'], 'fa'],
  ]) {
    const view = await open({ settings, qwen: ready, electronAPI: { listMeetings: german } });
    if (pick) view.choose(pick);
    const before = plain(view.page.snapshotTranscriptionSelection());
    const { keptAuto, languageModels } = view.page.loadSettings();
    await view.page.fillRecordingLanguagesOnce();
    const stored = view.page.loadSettings();
    assert.deepEqual([plain(stored.recordingLanguages), stored.usualLanguage], [languages, usual], name);
    assert.deepEqual([stored.keptAuto, plain(stored.languageModels)], [keptAuto, plain(languageModels)], name);
    // A model that was chosen for a language counts from now on, because the language is in the list.
    if (name !== 'another model') assert.deepEqual(plain(view.page.snapshotTranscriptionSelection()), before, name);
  }
});

test('nothing is converted before the kind of build is known, and a pick on Record outlives the conversion', async () => {
  const settings = {
    schemaVersion: 1, activeEngine: 'qwen3-asr', qwen3Asr: { modelId: SMALL }, transcriptionLanguage: 'fil', recordingLanguages: ['en', 'fil'], whisper: { language: 'en', modelSize: 'small' },
  };
  let answer;
  const view = await open({ settings });
  view.set({ cachedDistributionMode: null });
  view.page.electronAPI.getDistributionMode = () => new Promise((resolve) => { answer = resolve; });
  view.choose('de');
  const running = view.page.fillRecordingLanguagesOnce();
  await settle();
  assert.equal(view.page.loadSettings().usualLanguage, undefined);
  answer({ distributionMode: 'store', isStoreBuild: true });
  await running;
  assert.deepEqual([view.page.loadSettings().usualLanguage, view.select.value], ['en', 'de'], 'the Store build has no Filipino');

  const failed = await open({ settings });
  failed.set({ cachedDistributionMode: null });
  failed.page.electronAPI.getDistributionMode = async () => { throw new Error('no answer'); };
  await failed.page.fillRecordingLanguagesOnce();
  assert.equal(failed.page.loadSettings().usualLanguage, undefined, 'the next start tries again');
});

test('"Use" counts for the language on Record too, also when it was not one of the chosen ones', async () => {
  for (const [languages, start, pick, expected] of [
    [[], 'de', '', ['de']], [['en'], 'de', '', ['en', 'de']], [[], undefined, 'de', ['de']], [['en'], undefined, 'de', ['en', 'de']],
  ]) {
    const name = JSON.stringify([languages, start, pick]);
    const view = await open({ settings: { languageModels: {}, recordingLanguages: languages, usualLanguage: languages[0], transcriptionLanguage: start } });
    if (pick) view.choose(pick);
    view.page.useTranscriptionEngine('qwen3-asr', SMALL);
    assert.deepEqual(plain(view.page.snapshotTranscriptionSelection()), { engine: 'qwen3-asr', modelId: SMALL, language: 'de' }, name);
    assert.deepEqual([plain(view.page.loadSettings().recordingLanguages), view.page.loadSettings().usualLanguage], [expected, expected[0]], name);
  }
  // Parakeet has no Persian, so nothing says that it is used for it.
  const view = await open({ settings: { languageModels: {}, recordingLanguages: ['en'], usualLanguage: 'en' } });
  view.choose('fa');
  view.page.useTranscriptionEngine('parakeet');
  assert.deepEqual([plain(view.page.loadSettings().recordingLanguages), plain(view.page.snapshotTranscriptionSelection()).engine], [['en'], 'tinyasr']);
});
