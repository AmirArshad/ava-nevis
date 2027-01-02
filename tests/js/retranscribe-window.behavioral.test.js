'use strict';

/** The Retranscribe window on the real page scripts: what it offers, its downloads, and what it sends to main. */

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadRendererPage, plain } = require('./renderer-page-helpers');

const settled = async () => { for (let i = 0; i < 40; i += 1) await new Promise((resolve) => { setImmediate(resolve); }); };

const SMALL = 'qwen3-asr-0.6b';
const LARGE = 'qwen3-asr-1.7b';
const V3 = 'parakeet-tdt-0.6b-v3';
const PARAKEET = { ok: true, status: 'ready', installed: true, device: 'cpu' };
const QWEN = {
  ok: true, status: 'ready', supported: true, device: 'cpu',
  models: [{ id: SMALL, installed: true, ready: true }, { id: LARGE, downloadFacts: { totalBytes: 1607e6, parts: [] } }],
};
const tiny = (ready = []) => ({
  ok: true, status: 'ready', supported: true,
  models: ['fa', 'el', 'zh', 'fr-de'].map((id) => ({
    id: `tinyasr-${id}`, displayName: `TinyASR ${id}`, ready: ready.includes(id), installed: ready.includes(id), requiredFreeBytes: 100e6, downloadFacts: { totalBytes: 38e6, parts: [] },
  })),
});
const done = (extra = {}) => ({
  id: '7', title: 'Lantern workshop', duration: '18:42', audioPath: '/a.opus', transcriptPath: '/a.md', transcriptionStatus: 'completed',
  transcriptionResult: { engine: 'parakeet', language: 'fr', attemptId: 'first' }, ...extra,
});

async function open(meeting = done(), { ready = [], parakeet = PARAKEET, qwen = QWEN, languages = ['fr', 'fa'], electronAPI = {}, wait = true } = {}) {
  const state = { ready, parakeet, qwen, setups: [], cancels: [], retries: [], toasts: [], stored: meeting };
  const loaded = loadRendererPage({
    globals: { Event: class { constructor(type) { this.type = type; } } },
    electronAPI: {
      getDistributionMode: async () => ({ isStoreBuild: false }),
      getMeeting: async () => state.stored,
      listMeetings: async () => [state.stored],
      scanRecordings: async () => ({ added: 0 }),
      getTranscriptionEngineStatus: async ({ engine }) => ({ tinyasr: tiny(state.ready), 'qwen3-asr': state.qwen }[engine] || state.parakeet),
      setupTranscriptionEngine: (options) => new Promise((resolve) => { state.setups.push({ options: plain(options), resolve }); }),
      cancelTranscriptionEngineSetup: async (options) => { state.cancels.push(plain(options)); return { canceled: true }; },
      getActiveDownloadsState: async () => ({ items: [] }),
      retryTranscription: (options) => new Promise((resolve, reject) => { state.retries.push({ options: plain(options), resolve, reject }); }),
      ...electronAPI,
    },
  });
  const { page, document, byId, run, set } = loaded;
  page.document.dispatchEvent = () => {};
  page.setMeetingAudioSource = () => {};
  page.showAppToast = (message, kind) => { state.toasts.push([message, kind]); };
  page.addLog = () => {};
  page.saveSettings({ recordingLanguages: languages, usualLanguage: languages[0], languageModels: {} });
  page.loadTranscriptionPreferences();
  set({ meetings: [meeting] });
  const settingsBefore = JSON.stringify(page.loadSettings());
  const trigger = document.createElement('button');
  document.body.append(trigger);
  trigger.focus();
  page.openRetranscribeWindow(meeting);
  if (wait) await settled();
  const overlay = () => document.body.children.find((el) => el.id === 'retranscribe-window');
  const part = (id) => overlay().querySelector(`#retranscribe-${id}`);
  const rows = () => overlay().querySelectorAll('.retranscribe-model').map((row) => {
    const [radio] = row.querySelectorAll('input');
    const [action] = row.querySelectorAll('.btn');
    const text = row.querySelector('.retranscribe-model-text');
    return {
      model: row.dataset.model, chosen: radio.checked, says: row.querySelector('.retranscribe-model-title').textContent,
      mark: row.querySelector('.retranscribe-mark').textContent, action: action.hidden ? '' : action.textContent,
      text: text.hidden ? '' : text.textContent,
      percent: row.querySelector('progress').hidden ? null : row.querySelector('progress').value, radio, button: action,
    };
  });
  let seq = 0;
  return {
    ...loaded, state, trigger, overlay, part, rows, settingsBefore,
    chosen: () => rows().find((row) => row.chosen),
    row: (model) => rows().find((row) => row.model === model),
    notes: () => overlay().querySelector('.retranscribe-notes').children.map((line) => line.textContent),
    refusal: () => (overlay().querySelector('.retranscribe-refusal').hidden ? '' : overlay().querySelector('.retranscribe-refusal').textContent),
    footer: () => ['close', 'stop', 'start'].map((id) => part(id)).filter((button) => !button.hidden).map((button) => button.textContent),
    choose: async (language) => { part('language').value = language; part('language').fire('change'); await settled(); },
    queue: async (status) => {
      seq += 1;
      page.applyTranscriptionQueueState({ seq, jobs: status ? [{ meetingId: '7', status, title: 'Lantern workshop' }] : [] });
      await settled();
    },
    question: () => document.body.children.find((el) => el.classList.contains('question-dialog')),
    answer: async (id) => {
      document.body.children.find((el) => el.classList.contains('question-dialog')).querySelectorAll('button').find((button) => button.dataset.answer === id).click();
      await settled();
    },
    escape: async () => { document.fire('keydown', { key: 'Escape' }); await settled(); },
    run,
    byId,
  };
}

test('it opens on the language of the transcript with the recommended model, and is a window with a name', async () => {
  const w = await open();
  assert.equal(w.overlay().getAttribute('role'), 'dialog');
  assert.equal(w.part('title').textContent, 'Retranscribe');
  assert.match(w.part('recording').textContent, /^Lantern workshop · 18:42/);
  assert.equal(w.part('language').value, 'fr');
  assert.equal(w.document.activeElement, w.part('language'));
  assert.equal(w.trigger.inert, true, 'the page behind it is locked');
  assert.deepEqual(w.rows().map(({ model, chosen, says, mark, action }) => ({ model, chosen, says, mark, action })), [
    { model: V3, chosen: true, says: 'Parakeet v3 Recommended', mark: 'Installed', action: '' },
    { model: 'tinyasr-fr-de', chosen: false, says: w.row('tinyasr-fr-de').says, mark: '', action: 'Download · 38 MB' },
    { model: SMALL, chosen: false, says: 'Qwen3-ASR 0.6B', mark: 'Installed', action: '' },
    { model: LARGE, chosen: false, says: 'Qwen3-ASR 1.7B', mark: '', action: 'Download · 1.61 GB' },
  ]);
  assert.match(w.row(LARGE).button.getAttribute('aria-label'), /^Download Qwen3-ASR 1\.7B · /);
  assert.deepEqual(w.footer(), ['Cancel', 'Retranscribe']);
});

test('another language picks its recommended model again and says what is lost', async () => {
  const w = await open();
  w.row(SMALL).radio.fire('change');
  await settled();
  assert.equal(w.chosen().model, SMALL);
  assert.deepEqual(w.notes(), ['Qwen3-ASR doesn’t add speaker names.']);
  await w.choose('fa');
  assert.equal(w.chosen().model, 'tinyasr-fa');
  assert.deepEqual(w.rows().map((row) => row.model), ['tinyasr-fa', SMALL, LARGE]);
  assert.deepEqual(w.footer(), ['Cancel'], 'its model is missing');
  assert.deepEqual(w.notes(), []);
  await w.choose('zh');
  assert.equal(w.chosen().model, SMALL);
  assert.deepEqual(w.notes(), ['Qwen3-ASR doesn’t add speaker names. Choose TinyASR for speaker names.']);
  await w.choose('he');
  assert.equal(w.overlay().querySelector('#retranscribe-weak').hidden, false);
  await w.choose('fr');
  assert.equal(w.overlay().querySelector('#retranscribe-weak').hidden, true);
  assert.equal(w.chosen().model, V3);
});

test('Auto-detect can be chosen where the rules allow it, and only with Parakeet v3', async () => {
  const w = await open(done(), { languages: ['fr', 'de'] });
  await w.choose('auto');
  assert.deepEqual(w.rows().map((row) => row.model), [V3]);
  w.part('start').click();
  await settled();
  assert.deepEqual([w.state.retries[0].options.transcriptionSelection.engine, w.state.retries[0].options.transcriptionSelection.language], ['parakeet', 'auto']);
});

test('a missing model is downloaded in place, with progress, and then waits for Retranscribe', async () => {
  const w = await open();
  await w.choose('fa');
  w.chosen().button.focus();
  w.chosen().button.click();
  await settled();
  assert.deepEqual(w.state.setups.map((setup) => setup.options), [{ engine: 'tinyasr', modelId: 'tinyasr-fa', operation: 'install' }]);
  assert.equal(w.chosen().text, 'Downloading TinyASR…');
  assert.deepEqual(w.footer(), ['Close', 'Stop download']);
  assert.equal(w.document.activeElement, w.part('stop'), 'the focus is not lost with its button');
  w.page.upsertGlobalDownloadEntry({ id: 'tinyasr:tinyasr-fa', label: 'TinyASR Persian', status: 'active', operation: 'install', percent: 43 });
  await settled();
  assert.deepEqual([w.chosen().text, w.chosen().percent], ['Downloading TinyASR · 43%', 43]);
  assert.match(w.overlay().querySelectorAll('.sr-only').at(-1).textContent, /^Downloading TinyASR .*You can close this window while it downloads\.$/, 'a step is not read out');
  w.state.ready = ['fa'];
  w.page.removeGlobalDownloadEntry('tinyasr:tinyasr-fa');
  w.state.setups[0].resolve({ ok: true, status: 'ready' });
  await settled();
  assert.deepEqual([w.chosen().model, w.chosen().mark, w.chosen().text], ['tinyasr-fa', 'Installed', '']);
  assert.deepEqual(w.footer(), ['Cancel', 'Retranscribe']);
  assert.equal(w.document.activeElement, w.part('start'));
  assert.deepEqual([w.state.retries, w.state.toasts], [[], []], 'nothing starts by itself');
});

test('a download can be stopped, and can fail for the network or for space, and be tried again', async () => {
  for (const [answer, text, footer] of [
    [{ ok: false, code: 'INSUFFICIENT_DISK_SPACE', message: 'No space.', requiredBytes: 100e6, availableBytes: 8e6 }, /^Not enough free space on this computer\. .* needed · 8 MB free\.$/, 'Keep current transcript'],
    [{ ok: false, code: 'X', message: 'No network.' }, /./, 'Keep current transcript'],
    [{ ok: false, code: 'AI_ADDON_SETUP_CANCELLED', message: 'Stopped.' }, null, 'Cancel'],
  ]) {
    const w = await open();
    await w.choose('fa');
    w.chosen().button.click();
    await settled();
    w.part('stop').click();
    await settled();
    assert.deepEqual(w.state.cancels, [{ engine: 'tinyasr' }]);
    w.state.setups[0].resolve(answer);
    await settled();
    const row = w.chosen();
    if (text) {
      assert.match(row.text, text);
      assert.equal(row.action, 'Try again');
      row.button.click();
      await settled();
      assert.equal(w.state.setups.length, 2);
      assert.equal(w.chosen().text, 'Downloading TinyASR…');
    } else {
      assert.deepEqual([row.text, row.action, w.footer()], ['', 'Download · 38 MB', [footer]]);
    }
  }
});

test('closing during a download stops nothing, and the end is told where the person is', async () => {
  for (const [answer, toast] of [
    [{ ok: true, status: 'ready' }, [/^TinyASR .*is ready\.$/, 'success']], [{ ok: false, code: 'X', message: 'No network.' }, [/./, 'error']],
  ]) {
    const w = await open();
    await w.choose('fa');
    w.chosen().button.click();
    await settled();
    w.part('close').click();
    await settled();
    assert.equal(w.overlay(), undefined);
    assert.equal(w.document.activeElement, w.trigger);
    assert.deepEqual(w.state.cancels, []);
    assert.equal(w.run('modelSetupRunner').list().length, 1);
    w.state.setups[0].resolve(answer);
    await settled();
    assert.equal(w.state.toasts.length, 1);
    assert.match(w.state.toasts[0][0], toast[0]);
    assert.equal(w.state.toasts[0][1], toast[1]);
    assert.deepEqual(w.state.retries, []);
  }
});

test('opened again during a download, the window shows it', async () => {
  const w = await open();
  await w.choose('fa');
  w.chosen().button.click();
  await settled();
  await w.escape();
  w.page.openRetranscribeWindow(done());
  await settled();
  await w.choose('fa');
  assert.equal(w.chosen().text, 'Downloading TinyASR…');
});

test('a download always says how large it is', async () => {
  const w = await open(done(), { parakeet: { ok: true, status: 'not-installed', downloadFacts: { totalBytes: 669e6, parts: [] } } });
  assert.equal(w.chosen().action, 'Download · 669 MB');
  const unknown = await open(done(), { parakeet: { ok: true, status: 'not-installed' } });
  assert.equal(unknown.chosen().action, 'Download · size unknown');
});

test('a damaged model is repaired, and one that cannot run is not chosen', async () => {
  const w = await open(done(), { parakeet: { ok: true, status: 'repair-required', installed: true } });
  assert.equal(w.chosen().action, 'Repair');
  w.chosen().button.click();
  await settled();
  assert.equal(w.state.setups[0].options.operation, 'repair');
  const without = await open(done(), { parakeet: { ok: true, status: 'unsupported', supported: false }, ready: ['fr-de'] });
  assert.equal(without.row(V3).radio.disabled, true);
  assert.equal(without.chosen().model, 'tinyasr-fr-de');
});

test('an engine that could not be read has a check of its own', async () => {
  const w = await open(done(), { parakeet: { ok: true, status: 'unknown' } });
  assert.equal(w.chosen().action, 'Re-check');
  assert.deepEqual(w.footer(), ['Cancel']);
  w.state.parakeet = PARAKEET;
  w.chosen().button.click();
  await settled();
  assert.deepEqual(w.footer(), ['Cancel', 'Retranscribe']);
});

test('main gets the choice and the transcript that was shown; the window closes when the job is in the queue', async () => {
  const w = await open(done(), { ready: ['fa'] });
  await w.choose('fa');
  w.part('start').click();
  w.part('start').click();
  await settled();
  assert.equal(w.state.retries.length, 1);
  const { transcriptionSelection, ...options } = w.state.retries[0].options;
  assert.deepEqual(options, { meetingId: '7', shownAttemptId: 'first', isNewChoice: true });
  assert.deepEqual([transcriptionSelection.engine, transcriptionSelection.language], ['tinyasr', 'fa']);
  assert.equal(w.part('start').textContent, 'Starting…');
  await w.escape();
  assert.ok(w.overlay(), 'nobody could tell whether it was started');
  await w.queue('queued');
  assert.equal(w.overlay(), undefined);
  assert.equal(w.trigger.inert, false);
  assert.equal(JSON.stringify(w.page.loadSettings()), w.settingsBefore, 'the choice changes no setting');
  w.state.retries[0].reject(new Error('boom'));
  await settled();
  assert.equal(w.state.toasts.at(-1)[1], 'error', 'a later failure is told outside');
});

test('a "no" to the question about edits and names goes back to the window; a yes starts', async () => {
  const w = await open(done(), { ready: ['fa'] });
  await w.choose('fa');
  const ask = { success: false, code: 'REPLACEMENT_NOT_CONFIRMED', replacement: { stamp: 's1', textEdited: true, speakerNameCount: 2 } };
  w.part('start').focus();
  w.part('start').click();
  await settled();
  w.state.retries[0].resolve(ask);
  await settled();
  assert.match(w.question().textContent, /2 speaker names and your text edits will be lost\./);
  await w.escape();
  assert.equal(w.question(), undefined);
  assert.ok(w.overlay());
  assert.deepEqual([w.part('language').value, w.chosen().model, w.footer()], ['fa', 'tinyasr-fa', ['Cancel', 'Retranscribe']]);
  assert.equal(w.document.activeElement, w.part('start'));
  assert.equal(w.state.retries.length, 1);

  w.part('start').click();
  await settled();
  w.state.retries[1].resolve(ask);
  await settled();
  await w.answer('replace');
  assert.deepEqual([w.state.retries[2].options.replacementStamp, w.state.retries[2].options.isNewChoice], ['s1', true]);
  await w.queue('active');
  assert.equal(w.overlay(), undefined);
});

test('"Save a copy first" closes the window, because the one for the copy stands behind it', async () => {
  const w = await open();
  const copies = [];
  w.page.openTranscriptExportForMeeting = (id) => { copies.push([id, Boolean(w.overlay())]); };
  w.part('start').click();
  await settled();
  w.state.retries[0].resolve({ success: false, code: 'REPLACEMENT_NOT_CONFIRMED', replacement: { stamp: 's1', textEdited: true } });
  await settled();
  await w.answer('save-copy');
  assert.deepEqual(copies, [['7', false]]);
  assert.equal(w.state.retries.length, 1);
});

test('the window stays when main refuses, says why, and lets the person choose again', async () => {
  const w = await open();
  w.part('start').click();
  await settled();
  w.state.retries[0].reject(Object.assign(new Error('Parakeet v3 is not set up.'), { code: 'TRANSCRIPTION_SETUP_REQUIRED' }));
  await settled();
  assert.match(w.refusal(), /^Couldn’t start transcription\. ./);
  assert.deepEqual([w.footer(), w.state.toasts], [['Cancel', 'Retranscribe'], []]);
  await w.choose('de');
  assert.equal(w.refusal(), '');
});

test('a transcript that came meanwhile is shown instead', async () => {
  const w = await open();
  w.part('start').click();
  await settled();
  w.state.stored = done({ transcriptionResult: { engine: 'parakeet', language: 'fr', attemptId: 'second' } });
  w.state.retries[0].resolve({ success: false, code: 'TRANSCRIPT_IS_NEWER', error: 'This recording got a new transcript meanwhile.' });
  await settled();
  assert.equal(w.overlay(), undefined);
  assert.deepEqual(w.state.toasts, [['This recording got a new transcript meanwhile.', 'warning']]);
});

test('a recording that is already queued cannot be put in twice', async () => {
  const w = await open();
  await w.queue('queued');
  assert.equal(w.refusal(), 'This recording is already being transcribed. Wait until that has finished.');
  assert.deepEqual(w.footer(), ['Cancel']);
  await w.queue('');
  assert.deepEqual(w.footer(), ['Cancel', 'Retranscribe']);
});

test('a damaged recording: the window says that words will be missing, and only then main may miss them', async () => {
  const damaged = done({ transcriptionStatus: 'failed', transcriptionError: 'RECORDING_PARTLY_READABLE: Only a part of this recording can be read' });
  const w = await open(damaged);
  assert.match(w.notes()[0], /The new transcript will miss words/);
  w.part('start').click();
  await settled();
  assert.equal(w.state.retries[0].options.isPartAccepted, true);
});

test('a recording that never had a transcript is transcribed, not transcribed again', async () => {
  const w = await open(done({ transcriptionStatus: 'failed', transcriptionError: 'boom', transcriptionResult: null, transcriptionRequest: { engine: 'tinyasr', language: 'el' } }));
  assert.equal(w.part('title').textContent, 'Transcribe');
  assert.equal(w.part('language').value, 'el');
  assert.deepEqual(w.rows().map((row) => row.model), ['tinyasr-el', V3, SMALL, LARGE]);
});

test('the open recording offers Retranscribe once it has its transcript, and not while one runs', async () => {
  const w = await open();
  await w.escape();
  w.set({ currentMeetingId: '7' });
  w.byId('recording-menu').append(w.byId('recording-menu-history'));
  w.page.setupRetranscribeButtons();
  const { tab, menu } = w.run('retranscribeButtons');
  const shown = (meeting) => { w.page.drawRetranscribeButtons(meeting); return [!tab.hidden, !menu.hidden]; };
  assert.deepEqual([tab.textContent, menu.textContent], ['Retranscribe', 'Retranscribe']);
  assert.deepEqual(shown(null), [false, false]);
  assert.deepEqual(shown(done()), [true, true]);
  assert.deepEqual(shown(done({ transcriptionStatus: 'failed' })), [false, false], 'the box over the transcript has its own');
  await w.queue('active');
  assert.deepEqual(shown(done()), [false, false]);
  await w.queue('');
  w.page.drawRetranscribeButtons(done());
  tab.focus();
  tab.click();
  await settled();
  assert.equal(w.part('title').textContent, 'Retranscribe');
  await w.escape();
  assert.equal(w.document.activeElement, tab);
});

test('the menu of a finished row offers it, and that of a waiting or running one does not', async () => {
  const w = await open();
  await w.escape();
  const entry = (row, meeting = done()) => w.set({ meetings: [meeting] }) || w.page.getRowRetranscribeEntry({ meetingId: '7', actions: [], ...row });
  assert.equal(entry({ status: 'active', actions: ['cancel'] }), null);
  assert.equal(entry({ status: 'waits_for_user', actions: ['retry'] }, { id: '7', transcriptionStatus: 'pending', transcriptionRequest: {} }), null);
  assert.equal(entry({ status: 'failed', actions: ['retry'] }, FAILED_GREEK).label, 'Choose another model');
  const finished = entry({ status: 'completed' });
  assert.equal(finished.label, 'Retranscribe');
  finished.run();
  await settled();
  assert.ok(w.overlay());
});

const FAILED_GREEK = { id: '7', title: 'Greek', duration: '1:00', transcriptionStatus: 'failed', transcriptionError: 'boom', transcriptionRequest: { engine: 'tinyasr', modelId: 'tinyasr-el', language: 'el' } };

async function openAfterFailure(meeting) {
  const w = await open(meeting);
  await w.escape();
  w.set({ currentMeetingId: '7' });
  w.byId('recording-menu').append(w.byId('recording-menu-history'));
  w.page.setupRetranscribeButtons();
  const retry = w.byId('retry-transcription-btn');
  w.page.applyHistoryRetryButtonState(retry, meeting);
  const { failed } = w.run('retranscribeButtons');
  return { ...w, retry, other: failed };
}

test('after a failure there is a way to another model beside Retry: Greek can go to Parakeet v3, Persian to Qwen3-ASR', async () => {
  const persian = { ...FAILED_GREEK, transcriptionRequest: { engine: 'tinyasr', modelId: 'tinyasr-fa', language: 'fa' } };
  for (const [meeting, models] of [[FAILED_GREEK, ['tinyasr-el', V3, SMALL, LARGE]], [persian, ['tinyasr-fa', SMALL, LARGE]]]) {
    const w = await openAfterFailure(meeting);
    assert.deepEqual([w.other.hidden, w.other.textContent, w.retry.style.display], [false, 'Choose another model', 'inline-flex']);
    w.other.click();
    await settled();
    assert.deepEqual(w.rows().map((row) => row.model), models);
    assert.equal(w.part('language').value, meeting.transcriptionRequest.language);
  }
});

test('a recording that waits for its first transcription has only Transcribe, unless nobody knows its request', async () => {
  const waiting = { id: '7', title: 'New', transcriptionStatus: 'pending', language: 'fr' };
  assert.equal((await openAfterFailure({ ...waiting, transcriptionRequest: { engine: 'parakeet', language: 'fr' } })).other.hidden, true);
  // Found again without its request: main can refuse it with a message that names the other button.
  assert.equal((await openAfterFailure(waiting)).other.hidden, false);
  assert.equal((await openAfterFailure({ ...waiting, transcriptionStatus: 'failed', transcriptionError: 'AUDIO_ONLY_NOT_TRANSCRIBED' })).other.hidden, true);
});

test('over a damaged recording "Transcribe anyway" stands in place of a Retry that would be refused again', async () => {
  const w = await openAfterFailure(done({ transcriptionStatus: 'failed', transcriptionError: 'RECORDING_PARTLY_READABLE: Only a part' }));
  assert.deepEqual([w.other.hidden, w.other.textContent, w.retry.style.display], [false, 'Transcribe anyway', 'none']);
  w.other.click();
  await settled();
  assert.match(w.notes()[0], /will miss words/);
  w.part('start').click();
  await settled();
  assert.equal(w.state.retries[0].options.isPartAccepted, true);
});

test('an old recording that has only its transcript, and no saved result, gets the same way on', async () => {
  const old = done({ transcriptionStatus: 'failed', transcriptionError: 'RECORDING_PARTLY_READABLE: Only a part', transcriptionResult: null });
  const w = await openAfterFailure(old);
  assert.deepEqual([w.other.hidden, w.other.textContent, w.retry.style.display], [false, 'Transcribe anyway', 'none']);
  w.other.click();
  await settled();
  assert.equal(w.part('title').textContent, 'Retranscribe');
  assert.match(w.notes()[0], /will miss words/);
  w.part('start').click();
  await settled();
  assert.equal(w.state.retries[0].options.isPartAccepted, true);

  const stuck = await open(old);
  await stuck.choose('fa');
  stuck.chosen().button.click();
  await settled();
  stuck.state.setups[0].resolve({ ok: false, code: 'X', message: 'No network.' });
  await settled();
  assert.deepEqual(stuck.footer(), ['Keep current transcript']);
});

test('main is told the transcript that the page showed, not the one that the list has got since', async () => {
  const newer = done({ transcriptionResult: { engine: 'parakeet', language: 'fr', attemptId: 'second' } });
  const w = await open(newer);
  await w.escape();
  w.page.openRetranscribeWindow(done());
  await settled();
  w.part('start').click();
  await settled();
  assert.equal(w.state.retries.at(-1).options.shownAttemptId, 'first', 'opened from a text that was there before');

  const opened = await open(done());
  opened.set({ meetings: [newer] });
  opened.part('start').click();
  await settled();
  assert.equal(opened.state.retries.at(-1).options.shownAttemptId, 'first', 'it came while the window was open');
});
