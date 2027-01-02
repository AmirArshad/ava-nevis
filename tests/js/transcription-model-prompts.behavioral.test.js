'use strict';

/** What Record, the Start prompt and Settings say and open when the chosen transcription model is not ready. */

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadRendererPage, plain, settle } = require('./renderer-page-helpers');
const { readRendererFile } = require('./renderer-source-helpers');
const { describeChosenEngineStatus } = require('../../src/renderer/transcription-retry-helpers');

const SMALL = 'qwen3-asr-0.6b';
const LARGE = 'qwen3-asr-1.7b';
const qwenStatus = (state, id = SMALL) => ({
  status: state, supported: state !== 'unsupported', models: [{ id, status: state, ready: state === 'ready', needsRepair: state === 'repair-required' }],
});
const NONE = { status: 'not-installed' };
const READY = { status: 'ready' };

function open({ activeEngine = 'parakeet', parakeet = NONE, qwen = null, values = {}, electronAPI = {} } = {}) {
  const loaded = loadRendererPage({ electronAPI });
  const { page, set, byId, run } = loaded;
  set({
    transcriptionEnginePreferences: { activeEngine, transcriptionLanguage: 'auto', qwen3Asr: { modelId: SMALL } },
    parakeetEngineStatus: parakeet, qwenEngineStatus: qwen,
    homePromptContext: { platform: 'linux', arch: 'x64', hasNvidiaGpu: true }, ...values,
  });
  page.addLog = () => {};
  page.saveSettings({ recordingReminderSeen: true });
  const banner = () => {
    page.updateHomeAiAddonCTA(run('aiAddonStatusSnapshot'));
    const shown = byId('parakeet-setup-banner').style.display === 'flex';
    return shown ? ['title', 'message', 'btn'].map((part) => byId(`parakeet-setup-banner-${part}`).textContent) : null;
  };
  return { ...loaded, banner };
}

test('with no engine installed no text names one, whatever is chosen and whatever the build offers', async () => {
  for (const activeEngine of ['parakeet', 'qwen3-asr']) {
    for (const qwen of [qwenStatus('not-installed'), qwenStatus('unsupported'), ...(activeEngine === 'parakeet' ? [null] : [])]) {
      const view = open({ activeEngine, qwen });
      // A Qwen3-ASR that this computer cannot run is set up nowhere here, so Record leads to Settings.
      const blocked = activeEngine === 'qwen3-asr' && qwen?.status === 'unsupported';
      assert.deepEqual(view.banner(), blocked
        ? ['Transcription isn’t set up', 'Set it up in Settings > Transcription. You can still record audio now.', 'Open Transcription settings']
        : ['Set up transcription', 'Download speech files to turn recordings into text. You can still record audio now.', 'Download']);
      const opened = [];
      view.page.openSettingsAtTranscription = (options) => { opened.push(plain(options)); };
      view.page.setupHomeAiAddonCTA();
      if (blocked) {
        view.byId('parakeet-setup-banner-btn').fire('click');
        assert.deepEqual(opened, [{ focusRepair: false, engine: '' }]);
      }
      const asked = view.page.promptParakeetBeforeRecording(view.page.getParakeetRecordStatus());
      const texts = ['title', 'description', 'setup-btn'].map((part) => view.byId(`parakeet-pre-record-${part}`).textContent);
      assert.deepEqual(texts, [
        'Transcription isn’t set up',
        'You can record audio now and transcribe it later in Library. Nothing downloads automatically.',
        blocked ? 'Open Transcription settings' : 'Set up transcription',
      ]);
      view.byId('parakeet-pre-record-setup-btn').fire('click');
      assert.deepEqual(plain(await asked), { decision: 'setup', focusRepair: false, engine: '', offers: !blocked });
      // No text offers a choice between engines, so a build with one engine needs no other text.
      assert.doesNotMatch([...view.banner(), ...texts].join(' '), /Parakeet|Qwen|choose/i);
    }
  }
  // The page before its first status.
  const html = readRendererFile('index.html');
  for (const id of ['parakeet-setup-banner', 'parakeet-pre-record-modal']) {
    const block = html.slice(html.indexOf(`id="${id}"`)).split(/<\/section>|<!--/)[0];
    assert.doesNotMatch(block.replace(/<[^>]*>/g, ' ').replace(/^[^>]*>/, ''), /Parakeet|Qwen/, id);
  }
});

test('a chosen engine that needs repair, is being set up or is not the ready one is said in plain words', () => {
  const setup = { qwenEngineOperation: 'install', qwenEngineOperationModelId: SMALL };
  for (const [name, options, [title, button, engine], [heading, action]] of [
    ['Parakeet repair', { parakeet: { status: 'repair-required' } }, ['Repair transcription', 'Repair', 'parakeet'], ['Transcription needs repair', 'Repair transcription']],
    ['Qwen repair', { activeEngine: 'qwen3-asr', qwen: qwenStatus('repair-required') }, ['Repair transcription', 'Repair', 'qwen3-asr'], ['Transcription needs repair', 'Repair transcription']],
    ['Qwen repair, Parakeet ready', { activeEngine: 'qwen3-asr', parakeet: READY, qwen: qwenStatus('repair-required') }, ['Repair transcription', 'Repair', 'qwen3-asr'], ['Transcription needs repair', 'Repair transcription']],
    ['Qwen set-up', { activeEngine: 'qwen3-asr', qwen: qwenStatus('not-installed'), values: setup }, ['Setting up transcription…', 'View progress', 'qwen3-asr'], ['Transcription is still setting up', 'View progress']],
    ['device', { parakeet: { status: 'device-unavailable' } }, ['Graphics card (GPU) isn’t available', 'Open Transcription settings', 'parakeet'], ['Graphics card (GPU) isn’t available', 'Open Transcription settings']],
    ['only Parakeet ready', { activeEngine: 'qwen3-asr', parakeet: READY, qwen: qwenStatus('not-installed') }, ['Set up transcription', 'Download', ''], ['Transcription isn’t set up yet', 'Set up transcription']],
    ['only Qwen ready', { qwen: qwenStatus('ready') }, ['Set up transcription', 'Download', ''], ['Transcription isn’t set up yet', 'Set up transcription']],
    ['another model ready', { activeEngine: 'qwen3-asr', qwen: qwenStatus('ready', LARGE) }, ['Set up transcription', 'Download', ''], ['Transcription isn’t set up yet', 'Set up transcription']],
  ]) {
    const view = open(options);
    const shown = view.banner();
    assert.deepEqual([shown?.[0], shown?.[2], view.byId('parakeet-setup-banner').dataset.engine], [title, button, engine], name);
    void view.page.promptParakeetBeforeRecording(view.page.getParakeetRecordStatus());
    assert.deepEqual(['title', 'setup-btn'].map((part) => view.byId(`parakeet-pre-record-${part}`).textContent), [heading, action], name);
  }
  assert.match(open({ qwen: qwenStatus('ready') }).banner()[1], /^Download speech files to turn recordings into text|or choose another option in Settings/);
});

test('with only Qwen3-ASR ready the set-up banner is gone and the banners behind it can show', () => {
  const view = open({ activeEngine: 'qwen3-asr', qwen: qwenStatus('ready') });
  view.set({ aiAddonStatusSnapshot: { features: {
    diarization: { status: 'notConfigured', availability: { supported: true } }, summary: { status: 'notConfigured' },
  } }, lastGpuCheckInfo: { hasGPU: true, computeCapability: '8.9' } });
  assert.equal(view.banner(), null);
  assert.equal(view.byId('diarization-setup-prompt').style.display, 'flex');
  view.set({ qwenEngineStatus: null });
  assert.equal(view.banner(), null);
  assert.equal(view.byId('diarization-setup-prompt').style.display, 'none', 'not before the status is known');
});

test('a running repair of a working model changes nothing, and an unknown status stays unknown', () => {
  const describe = (qwen, operation, parakeet = null) => describeChosenEngineStatus({
    preferences: { activeEngine: 'qwen3-asr', qwen3Asr: { modelId: SMALL } }, qwenStatus: qwen, qwenOperation: operation, qwenOperationModelId: SMALL,
  }, parakeet).status;
  for (const [qwen, operation, expected] of [
    [qwenStatus('ready'), 'repair', 'ready'], [qwenStatus('repair-required'), 'repair', 'downloading'], [null, 'repair', 'unknown'],
    [null, 'install', 'downloading'], [null, null, 'unknown'], [{ status: 'unknown', supported: true, models: [] }, null, 'unknown'],
    [qwenStatus('repair-required'), 'remove', 'not-installed'], [qwenStatus('unsupported'), null, 'not-installed'],
  ]) {
    assert.equal(describe(qwen, operation), expected, JSON.stringify([qwen, operation]));
  }
  // An unknown Parakeet status is passed on as it is.
  assert.equal(describeChosenEngineStatus({ preferences: { activeEngine: 'parakeet' } }, null), null);
});

test('Start asks for the status of the chosen engine only', async () => {
  for (const [activeEngine, answer, prompt] of [
    ['qwen3-asr', qwenStatus('not-installed'), 'Transcription isn’t set up'],
    ['qwen3-asr', qwenStatus('ready'), null],
    ['parakeet', NONE, 'Transcription isn’t set up'],
  ]) {
    const asked = [];
    const view = open({ activeEngine, parakeet: activeEngine === 'parakeet' ? null : NONE, electronAPI: {
      getTranscriptionEngineStatus: async (options) => { asked.push(options.engine); return answer; },
    } });
    view.run('micSelect').value = 'mic';
    const states = [];
    Object.assign(view.page, { setRecordingState: (state) => { states.push(state); }, runRecordingPreflightChecks: async () => false, stopMicPreflight: async () => {} });
    void view.page.startRecording('mic-only');
    for (let turn = 0; turn < 4; turn += 1) await settle();
    assert.deepEqual(asked, [activeEngine]);
    assert.equal(view.run('parakeetPreRecordModalOpen'), Boolean(prompt));
    if (prompt) assert.equal(view.byId('parakeet-pre-record-title').textContent, prompt);
    assert.equal(states[0], prompt ? undefined : 'starting');
  }
});

test('start-up reads the status of TinyASR, and that of Qwen3-ASR when a text can depend on it, and starts nothing', async () => {
  for (const [activeEngine, parakeet, expected] of [
    ['parakeet', READY, []], ['parakeet', NONE, ['qwen3-asr']], ['parakeet', null, ['qwen3-asr']], ['qwen3-asr', READY, ['qwen3-asr']],
  ]) {
    const calls = [];
    const view = open({ activeEngine, parakeet, electronAPI: {
      getTranscriptionEngineStatus: async (options) => { calls.push(options.engine); return qwenStatus('not-installed'); },
      setupTranscriptionEngine: async () => { calls.push('set-up'); },
    } });
    view.page.readQwenStatusForPrompts();
    await settle();
    assert.deepEqual(calls, [...expected, 'tinyasr'], JSON.stringify([activeEngine, parakeet]));
  }
});

test('pre-record prompt handles Escape and repeated Enter on document unless inert, and removes its listener on close', async () => {
  const view = open({ parakeet: NONE });
  const modal = view.byId('parakeet-pre-record-modal');
  const listenersBefore = view.document.listeners.filter((entry) => entry.type === 'keydown').length;
  const asked = view.page.promptParakeetBeforeRecording(view.page.getParakeetRecordStatus());
  view.document.activeElement = view.document.body;

  modal.inert = true;
  assert.equal(view.document.fire('keydown', { key: 'Enter', repeat: true }).defaultPrevented, false);
  assert.equal(view.document.fire('keydown', { key: 'Escape' }).defaultPrevented, false);
  assert.equal(view.run('parakeetPreRecordModalOpen'), true);

  modal.inert = false;
  assert.equal(view.document.fire('keydown', { key: 'Enter', repeat: true }).defaultPrevented, true);
  assert.equal(view.run('parakeetPreRecordModalOpen'), true);

  const escape = view.document.fire('keydown', { key: 'Escape' });
  assert.equal(escape.defaultPrevented, true);
  assert.equal((await asked).decision, 'cancel');
  assert.equal(modal.classList.contains('hidden'), true);
  assert.equal(view.document.listeners.filter((entry) => entry.type === 'keydown').length, listenersBefore);
});
