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
async function open({ settings = {}, parakeet = { status: 'ready' }, qwen = { status: 'not-installed', supported: true, models: [] }, tinyAsr = tiny(), isStoreBuild = false, systemLanguages = ['en-US'], electronAPI = {} } = {}) {
  const starts = [];
  const finalized = [];
  const setups = [];
  const questions = [];
  const current = { tinyAsr };
  const loaded = loadRendererPage({
    globals: { alert() {}, confirm: (text) => { questions.push(text); return true; } },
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

test('a recording starts in the usual language with its model, and the language can be changed for this one and the next', async () => {
  const view = await open({ settings: CHOSEN, tinyAsr: tiny({ 'tinyasr-fa': true }) });
  assert.equal(view.select.value, 'fa');
  assert.equal(view.offered().includes('auto'), false, 'Parakeet does not take Persian');
  assert.equal(view.offered().length, 71);
  assert.equal(view.select.title, 'Transcribed with TinyASR Persian.');
  assert.equal(view.banner(), null);
  assert.equal(await view.start(), null);
  assert.deepEqual(view.starts, [{ engine: 'tinyasr', modelId: 'tinyasr-fa', language: 'fa' }]);

  // Changed while it runs: this recording keeps what it started with.
  view.choose('de');
  view.set({ currentAudioFile: '/rec/a.opus', currentRecordingDurationSeconds: 5 });
  await view.page.transcribeAudio();
  assert.deepEqual(view.finalized, [{ engine: 'tinyasr', modelId: 'tinyasr-fa', language: 'fa' }]);
  await view.start();
  assert.deepEqual(view.starts[1], { engine: 'parakeet', language: 'de' }, 'a language that is not among the chosen ones');
  assert.deepEqual([view.page.loadSettings().transcriptionLanguage, view.page.loadSettings().usualLanguage], ['de', 'fa']);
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
