'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadRendererPage, plain, settle } = require('./renderer-page-helpers');
const { readRendererFile } = require('./renderer-source-helpers');

const SMALL = 'qwen3-asr-0.6b';
const LARGE = 'qwen3-asr-1.7b';
const MISSING = 'Transcription isn’t set up yet. Set it up below to transcribe this file.';
const REPAIR = 'Transcription files need repair before you can transcribe this file.';

/**
 * The import dialog after a file was chosen. `start` answers each import in order, `files` each choice of a
 * file, the last one again. `push` holds what main sends by itself, and `toasts` what the window said outside.
 */
async function open({ engine = 'parakeet', status = { status: 'ready' }, start = [], language = 'auto', values = {}, electronAPI = {}, files = [{ success: true, name: 'talk.mp3' }] } = {}) {
  const calls = [];
  const push = {};
  const toasts = [];
  const choices = [...files];
  const loaded = loadRendererPage({ electronAPI: {
    selectImportAudio: async () => {
      const answer = choices.length > 1 ? choices.shift() : choices[0];
      if (answer instanceof Error) throw answer;
      return answer;
    },
    onImportAudioProgress: (callback) => { push.progress = callback; return () => {}; },
    onTranscriptionQueueState: (callback) => { push.queue = callback; return () => {}; },
    startImportAudio: async (request) => {
      calls.push(['start', plain(request)]);
      const answer = start.shift();
      if (answer instanceof Error) throw answer;
      return answer;
    },
    cancelImportAudio: async () => { calls.push('cancel'); },
    ...electronAPI,
  } });
  const { page, set, byId } = loaded;
  page.loadMeetingHistory = async () => {};
  page.drawMeetingList = page.renderMeetingList;
  page.renderMeetingList = () => { calls.push('render list'); };
  page.showAppToast = (message, variant, _duration, options) => { toasts.push([message, variant, plain(options)]); };
  set({ transcriptionEnginePreferences: { activeEngine: engine, transcriptionLanguage: language, qwen3Asr: { modelId: SMALL } }, [engine === 'qwen3-asr' ? 'qwenEngineStatus' : 'parakeetEngineStatus']: status, ...values });
  page.setupAudioImport();
  const part = (id) => byId(`import-audio-${id}`);
  part('button').fire('click');
  await settle();
  const press = async (id) => { part(id).fire('click'); await settle(); };
  const amount = () => {
    const row = part('status-row');
    const bar = row.querySelector('[role="progressbar"]');
    const percent = row.querySelector('.import-audio-percent');
    return bar.hidden ? null : [percent.textContent, bar.getAttribute('aria-valuenow'), bar.querySelector('.import-audio-bar-fill').style.width];
  };
  return {
    ...loaded, calls, part, push, toasts, press, amount,
    announced: () => part('modal').querySelector('[aria-live="polite"]').textContent,
    details: () => part('status-row').querySelectorAll('.error-details'),
    line: () => (part('description').hidden ? null : part('description').textContent),
    shown: () => [part('status').textContent, part('status').className],
    submit: async () => { part('form').fire('submit'); await settle(); },
  };
}

const AUDIO_LINE = 'AvaNevis saves a copy in Library and transcribes it on this computer. Your original file stays untouched.';
const VIDEO_LINE = 'Only the audio is copied to Library and transcribed locally. Your original video won’t be changed.';
const GENERAL = 'Couldn’t import this file. Try again.';
const UNSUPPORTED = 'AvaNevis can’t read this file type. Choose an audio or video file.';
const VIDEO = { success: true, name: 'holiday.mp4', kind: 'video' };
const AUDIO = { success: true, name: 'talk.mp3', kind: 'audio' };
const PREPARING = 'Preparing audio…';

/** A reply of main that comes when the test says so. */
function later() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, answer: async (value) => { resolve(value); await settle(); } };
}

test('the import dialog says what is missing before an import can start', async () => {
  const models = [{ id: LARGE, ready: true }, null, { id: SMALL, ready: true }];
  const choose = () => 'Transcription isn’t set up. Close this window to set it up or choose another option in Settings > Transcription, then import again.';
  for (const [name, options, text, disabled] of [
    ['Parakeet is checked', { status: null }, 'Checking transcription setup…', true],
    ['Parakeet is not set up', { status: { status: 'notConfigured' } }, MISSING, true],
    ['Parakeet is not set up, Qwen is ready', { status: { status: 'not-installed' }, values: { qwenEngineStatus: { models } } }, MISSING, true],
    ['Parakeet needs repair', { status: { status: 'corrupt' } }, REPAIR, true],
    ['Parakeet is being set up', { status: { status: 'not-installed' }, values: { parakeetEngineOperation: 'install' } }, 'Transcription is being set up. You can import once it has finished.', true],
    ['the Parakeet device is gone', { status: { status: 'device-unavailable' } }, 'The device chosen for transcription isn’t available. Close this window, check Settings > Transcription, then import again.', true],
    ['Parakeet could not be checked', { status: { status: 'unknown' } }, 'Couldn’t check transcription. Close this window, check Settings > Transcription, then import again.', true],
    ['no engine runs here', { status: { status: 'unsupported' } }, 'Transcription isn’t available on this computer.', true],
    ['Parakeet is ready', {}, '', false],
    ['the language needs Qwen3-ASR', { language: 'zh', values: { qwenEngineStatus: { status: 'not-installed', models: [] } } }, 'Chinese isn’t set up yet. Set it up below to transcribe this file.', true],
    ['the language needs Qwen3-ASR, which nobody asked for yet', { language: 'zh' }, 'Checking transcription setup…', true],
    ['Qwen is checked', { engine: 'qwen3-asr', status: null }, 'Checking transcription setup…', true],
    ['Qwen has no models', { engine: 'qwen3-asr', status: {} }, MISSING, true],
    ['Qwen needs repair', { engine: 'qwen3-asr', status: { models: [{ id: SMALL, needsRepair: true }] } }, REPAIR, true],
    ['this build has no Qwen', { engine: 'qwen3-asr', status: { supported: false, status: 'unsupported' }, values: { parakeetEngineStatus: { status: 'ready' } } }, choose('Qwen3-ASR 0.6B', 'Parakeet v3'), true],
    ['another Qwen model is ready', { engine: 'qwen3-asr', status: { models: models.slice(0, 2) } }, MISSING, true],
    ['Qwen is ready', { engine: 'qwen3-asr', status: { models }, language: 'zh' }, '', false],
  ]) {
    const { part } = await open(options);
    part('language').value = options.language || 'auto';
    part('language').fire('change');
    assert.deepEqual([part('guidance').textContent, part('submit').disabled], [text, disabled], name);
  }
  const fallback = await open({ engine: 'qwen3-asr', status: { models: [{ id: 'qwen3-asr-0.6b', ready: true }] }, values: { transcriptionEnginePreferences: { activeEngine: 'qwen3-asr', transcriptionLanguage: 'auto' } } });
  assert.equal(fallback.part('submit').disabled, false, 'without a chosen model the smaller one counts');
});

test('with NVIDIA chosen and not set up, the import dialog says what main says', async () => {
  const said = 'Parakeet v3 is not ready on the NVIDIA graphics card. Check it in Settings > Transcription, or choose CPU (int8) there.';
  const guidance = async (parakeet, status, { engine = 'parakeet', ...values } = {}) => {
    const { part } = await open({ engine, status, values: {
      transcriptionEnginePreferences: { activeEngine: engine, transcriptionLanguage: 'auto', qwen3Asr: { modelId: SMALL }, ...(parakeet ? { parakeet } : {}) }, ...values,
    } });
    return [part('guidance').textContent, part('submit').disabled];
  };
  const missing = { status: 'not-installed', device: 'cuda' };
  for (const parakeet of [{ device: 'cuda' }, { adapterId: 'parakeet-onnx-win-cuda-v1' }]) {
    assert.deepEqual(await guidance(parakeet, missing), [said, true]);
    assert.deepEqual(await guidance(parakeet, missing, { qwenEngineStatus: { models: [{ id: LARGE, ready: true }] } }), [said, true], 'also while another engine is ready');
    // These say more than the general sentence, so they stay.
    assert.match((await guidance(parakeet, { ...missing, status: 'repair-required' }))[0], /^Transcription files need repair/);
    assert.match((await guidance(parakeet, { status: 'unknown' }))[0], /^Couldn’t check transcription\./);
    assert.deepEqual(await guidance(parakeet, null), ['Checking transcription setup…', true]);
    assert.deepEqual(await guidance(parakeet, { status: 'ready', device: 'cuda' }), ['', false]);
  }
  for (const parakeet of [null, { device: 'cpu', adapterId: 'parakeet-onnx-win-cpu-v1' }]) assert.deepEqual(await guidance(parakeet, missing), [MISSING, true]);
  assert.deepEqual(await guidance({ device: 'cuda' }, {}, { engine: 'qwen3-asr' }), [MISSING, true], 'another engine is chosen');
});

test('the import dialog says that Parakeet runs on the processor until NVIDIA is repaired, and still imports', async () => {
  const line = 'Using CPU transcription until you repair NVIDIA GPU transcription in Settings.';
  const status = { status: 'ready', device: 'cpu', nvidiaNeedsRepair: true };
  const guidance = ({ part }) => [part('guidance').textContent, part('submit').disabled];
  assert.deepEqual(guidance(await open({ status })), [line, false]);
  const otherLanguage = await open({ status, language: 'zh', values: { qwenEngineStatus: { status: 'ready', models: [{ id: SMALL, ready: true }] } } });
  otherLanguage.part('language').value = 'zh';
  otherLanguage.part('language').fire('change');
  assert.deepEqual(guidance(otherLanguage), ['', false], 'another model takes this language');
  assert.deepEqual(guidance(await open({ status: { ...status, nvidiaNeedsRepair: undefined } })), ['', false]);
  assert.deepEqual(guidance(await open({ status, values: { transcriptionEnginePreferences: { activeEngine: 'parakeet', transcriptionLanguage: 'auto', parakeet: { device: 'cpu' } } } })), ['', false]);
  assert.deepEqual(guidance(await open({ engine: 'qwen3-asr', status: { models: [{ id: SMALL, ready: true }] }, values: { parakeetEngineStatus: status } })), ['', false]);
});

test('the import dialog asks for the state of the active engine, also straight after a start', async () => {
  const asks = async (engine, answer, values) => {
    const asked = [];
    const { part, submit, calls } = await open({ engine, status: null, values, start: [{ success: true, meeting: { id: 5 } }], electronAPI: {
      getTranscriptionEngineStatus: async (options) => { asked.push(plain(options)); if (answer instanceof Error) throw answer; return answer; },
    } });
    const shown = [part('guidance').textContent, part('submit').disabled];
    await submit();
    return { asked, shown, started: calls.filter(([name]) => name === 'start').length };
  };
  const ready = { engine: 'qwen3-asr', status: 'ready', models: [{ id: SMALL, ready: true }] };
  const passive = [{ engine: 'qwen3-asr', includeStorage: false }];
  const unknown = 'Couldn’t check transcription. Close this window, check Settings > Transcription, then import again.';
  assert.deepEqual(await asks('qwen3-asr', ready), { asked: passive, shown: ['', false], started: 1 });
  assert.deepEqual(await asks('qwen3-asr', ready, { qwenEngineSettingsBusy: true }), { asked: passive, shown: ['', false], started: 1 }, 'also while another model is set up');
  assert.deepEqual(await asks('qwen3-asr', { ...ready, models: [{ id: SMALL, ready: false }] }), { asked: passive, shown: [MISSING, true], started: 0 });
  assert.deepEqual(await asks('qwen3-asr', new Error('gone')), { asked: passive, shown: [unknown, true], started: 0 });
  const parakeet = await asks('parakeet', { engine: 'parakeet', status: 'ready' });
  assert.deepEqual([parakeet.asked.map(({ engine }) => engine), parakeet.shown, parakeet.started], [['parakeet'], ['', false], 1]);
});

test('the import dialog lists every tag and starts without one', async () => {
  const { part, run } = await open();
  const options = part('tag').children.map((option) => [option.value, option.textContent]);
  assert.deepEqual(options, [['', 'None'], ...plain(run('RECORDING_TAGS')).map(({ slug, label }) => [slug, label])]);
  assert.ok(options.length > 2);
  assert.equal(part('tag').value, '');
});

test('a failed import says why and offers the step that can help', async () => {
  for (const [result, text, retry, chooses, hidden] of [
    [{ code: 'ENOSPC', error: 'x' }, 'Not enough free disk space to save this recording. Free up space, then try again.', 'Try again', 'false', false],
    [{ code: 'IMPORT_INVALID_AUDIO', error: 'x' }, 'AvaNevis couldn’t read the audio in this file. Choose another file.', 'Choose another file', 'true', false],
    [{ code: 'IMPORT_NO_AUDIO_TRACK', error: 'x' }, 'This file has no audio track. Choose another file.', 'Choose another file', 'true', false],
    [{ code: 'IMPORT_SOURCE_CHANGED', error: 'x' }, 'The file changed during import. Wait for recording or downloading to finish, then try again.', 'Try again', 'false', false],
    [{ code: 'IMPORT_SETUP_REQUIRED', error: 'Set up first.' }, 'Set up first.', 'Try again', 'false', true],
    [{ code: 'IMPORT_SETUP_REQUIRED' }, 'Check transcription setup in Settings > Transcription, then import again.', 'Try again', 'false', true],
    [{ code: 'IMPORT_DECODER_UNAVAILABLE', error: 'x' }, 'The audio reader couldn’t start. Get AvaNevis again from where you installed it. Do not uninstall it first, because that can delete your recordings. Then try again.', 'Try again', 'false', false],
    [{ code: 'IMPORT_SAMPLE_RATE', error: 'Rate.' }, 'Rate.', 'Choose another file', 'true', false],
    [{ code: 'IMPORT_TOO_LONG', error: 'Long.' }, 'Long.', 'Choose another file', 'true', false],
    [{ code: 'IMPORT_TOO_LARGE', error: 'Large.' }, 'Large.', 'Choose another file', 'true', false],
    [{ code: 'IMPORT_NO_SPACE', error: 'Needs 2 GB.' }, 'Needs 2 GB.', 'Try again', 'false', false],
    [{ code: 'IMPORT_STALLED', error: 'Stopped.' }, 'Stopped.', 'Try again', 'false', false],
    [{ error: 'Odd.' }, GENERAL, 'Try again', 'false', false],
    [{ code: 'IMPORT_SOMETHING_NEW', error: 'Odd.' }, GENERAL, 'Try again', 'false', false],
    [new Error('Gone.'), GENERAL, 'Try again', 'false', false],
    [undefined, GENERAL, 'Try again', 'false', false],
  ]) {
    const { part, submit, document } = await open({ start: [result] });
    await submit();
    assert.deepEqual([part('status').textContent, part('status').className, part('retry').textContent, part('retry').dataset.choose, part('retry').hidden], [text, 'is-error', retry, chooses, hidden], text);
    assert.equal(document.activeElement, part(hidden ? 'cancel' : 'retry'), text);
  }
});

test('an imported meeting opens at its transcript, also when a search hides it', async () => {
  const run = async (search = '') => {
    const loaded = await open({ start: [{ success: true, meeting: { id: 5 } }], values: { meetings: [], meetingSearchQuery: search, meetingSearchQueryNormalized: search, meetingSearchResults: search ? [] : null, meetingSearchDebounceTimer: 9 } });
    const { page, byId, part, calls, submit, document } = loaded;
    const row = document.createElement('div');
    Object.assign(row, { className: 'meeting-item', scrollIntoView: (options) => { calls.push(['scroll', plain(options)]); } });
    row.dataset.id = '5';
    byId('meeting-list').append(row);
    page.clearTimeout = (timer) => { calls.push(['clear', timer]); };
    page.activateHistoryDetailTab = (tab) => { calls.push(['tab', tab]); };
    page.selectMeeting = async (id) => { calls.push(['select', id]); };
    page.isHistoryTitleEditorOpen = () => false;
    byId('meeting-search').value = search;
    await submit();
    calls.length = 0;
    const epoch = loaded.run('meetingSearchEpoch');
    part('open').fire('click');
    await settle();
    const left = plain(loaded.run('[meetingSearchQuery, meetingSearchQueryNormalized, meetingSearchResults, meetingSearchDebounceTimer]'));
    return { calls, left, epochs: loaded.run('meetingSearchEpoch') - epoch, box: byId('meeting-search').value, focus: document.activeElement.id };
  };
  const opened = [['tab', 'transcript'], ['select', '5'], ['scroll', { block: 'nearest' }]];
  assert.deepEqual(await run(), { calls: opened, left: ['', '', null, 9], epochs: 0, box: '', focus: 'cap-play-btn' });
  assert.deepEqual(await run('plan'), { calls: [['clear', 9], 'render list', ...opened], left: ['', '', null, null], epochs: 1, box: '', focus: 'cap-play-btn' });
});

test('an imported meeting is shown in the list, also when a tag filter hides it', async () => {
  const MEETINGS = [{ id: '1', title: 'Old', tag: 'meeting' }, { id: '2', title: 'Older', tag: 'lecture' }];
  for (const [name, tag, filter, search, left] of [
    ['no tag', undefined, 'meeting', '', null],
    ['another tag', 'lecture', 'meeting', '', null],
    ['the tag of the filter', 'meeting', 'meeting', '', 'meeting'],
    ['a tag filter and a search', 'lecture', 'meeting', 'plan', null],
  ]) {
    const imported = { id: '5', title: 'New', tag };
    const loaded = await open({ start: [{ success: true, meeting: imported }], values: { meetings: [...MEETINGS] }, electronAPI: { searchHistory: async () => ({ meetings: [] }) } });
    const { page, set, run, byId, part, submit } = loaded;
    page.renderMeetingList = page.drawMeetingList;
    await submit();
    set({ activeHistoryTagFilter: filter, meetingSearchQuery: search, meetingSearchQueryNormalized: search });
    page.renderMeetingList();
    page.selectMeeting = async () => {};
    part('open').fire('click');
    await settle();
    const rows = byId('meeting-list').querySelectorAll('.meeting-item').map((row) => row.dataset.id);
    const chosen = byId('history-tag-filter-bar').querySelectorAll('button').filter((chip) => chip.getAttribute('aria-pressed') === 'true').map((chip) => chip.dataset.tag);
    assert.equal(rows.includes('5'), true, name);
    assert.deepEqual([run('activeHistoryTagFilter'), chosen], [left, [left || '']], name);
  }
});

test('the import buttons name audio and video, without a list of types', () => {
  const page = readRendererFile('index.html');
  for (const id of ['import-audio-button', 'import-audio-rail-button']) {
    const [button] = page.match(new RegExp(`<button[^>]*id="${id}"[\\s\\S]*?</button>`));
    const [, label] = button.match(/aria-label="([^"]*)"/);
    const [, title] = button.match(/title="([^"]*)"/);
    const [, text] = button.match(/<span[^>]*>([^<]*)</);
    assert.deepEqual([label, title], ['Import audio or video…', 'Import audio or video…'], id);
    assert.equal(text, id === 'import-audio-button' ? 'Import' : 'Import audio or video…', id);
  }
});

test('the language and tag of this import go to main, and Settings keeps its own', async () => {
  const { part, calls, submit, run } = await open({ start: [{ success: true, meeting: { id: 5 } }], language: 'en' });
  part('language').value = 'it';
  part('language').fire('change');
  part('tag').value = 'lecture';
  await submit();
  const [, request] = calls.find(([name]) => name === 'start');
  assert.deepEqual([request.language, request.transcriptionSelection.language, request.tag], ['it', 'it', 'lecture']);
  assert.equal(run('transcriptionEnginePreferences.transcriptionLanguage'), 'en');
});

test('Cancel tells main while the audio is prepared, and the window stays until it has answered and while it is saved', async () => {
  const cancels = (calls) => calls.filter((call) => call === 'cancel').length;
  const shut = ({ part }) => part('modal').classList.contains('hidden');
  const reply = later();
  const preparing = await open({ start: [reply.promise] });
  await preparing.submit();
  await preparing.press('cancel');
  await preparing.press('close');
  assert.deepEqual([cancels(preparing.calls), shut(preparing)], [1, false]);
  await reply.answer({ success: false, code: 'IMPORT_CANCELLED' });
  assert.equal(shut(preparing), true);

  const saving = await open({ start: [later().promise] });
  await saving.submit();
  saving.push.progress({ phase: 'saving' });
  await saving.press('cancel');
  await saving.press('close');
  assert.deepEqual([cancels(saving.calls), shut(saving)], [0, false]);

  // Main holds the chosen file until it is told that nobody imports it.
  const chosen = await open();
  await chosen.press('cancel');
  assert.deepEqual([cancels(chosen.calls), shut(chosen)], [1, true]);
});

test('another file after an error keeps the language and tag that were chosen', async () => {
  const { part, press, submit, calls } = await open({ files: [AUDIO, VIDEO], start: [{ success: false, code: 'IMPORT_UNSUPPORTED_TYPE' }, { success: true, meeting: { id: 5 } }] });
  part('language').value = 'it';
  part('language').fire('change');
  part('tag').value = 'lecture';
  await submit();
  assert.equal(part('retry').textContent, 'Choose another file');
  await press('retry');
  assert.deepEqual([part('name').title, part('language').value, part('tag').value], ['holiday.mp4', 'it', 'lecture']);
  await submit();
  assert.deepEqual(calls.filter(([name]) => name === 'start').map(([, { language, tag }]) => [language, tag]), [['it', 'lecture'], ['it', 'lecture']]);
});

test('the window is named for audio and video, and says what happens to the file that was chosen', async () => {
  for (const [file, sentence] of [[VIDEO, VIDEO_LINE], [AUDIO, AUDIO_LINE], [{ success: true, name: 'talk.mp3' }, AUDIO_LINE]]) {
    const { part, line } = await open({ files: [file] });
    assert.deepEqual([part('title').textContent, line()], ['Import audio or video', sentence], file.kind);
    assert.equal(part('modal').getAttribute('aria-describedby'), 'import-audio-name import-audio-description');
  }
});

test('a long file name keeps its end in sight, and is read whole', async () => {
  const long = 'ScreenRecording_2026-12-26_140312.MOV';
  const { part, press, submit } = await open({ files: [{ success: true, name: long, kind: 'video' }, AUDIO], start: [{ success: true, meeting: { id: 5 } }] });
  const name = part('name');
  assert.equal(name.title, long);
  assert.deepEqual(name.children.map((child) => [child.className, child.textContent, child.getAttribute('aria-hidden')]), [
    ['import-audio-name-head', 'ScreenRecording_2026-12-2', 'true'],
    ['import-audio-name-tail', '6_140312.MOV', 'true'],
    ['sr-only', long, null],
  ]);
  assert.ok(name.classList.contains('is-split'));
  await submit();
  await press('another');
  assert.deepEqual([name.textContent, name.title, name.children.length, name.classList.contains('is-split')], ['talk.mp3', 'talk.mp3', 0, false]);
});

test('the amount done replaces the spinner, never goes back and stays under 100 until saving', async () => {
  const reply = later();
  const { part, push, submit, amount, announced, shown } = await open({ files: [VIDEO], start: [reply.promise] });
  await submit();
  const spinner = () => !part('spinner').hidden;
  const at = (doneSeconds, totalSeconds) => push.progress({ phase: 'preparing', audioTracks: 1, doneSeconds, totalSeconds });
  push.progress({ phase: 'preparing' });
  assert.deepEqual([amount(), spinner(), announced()], [null, true, '']);
  at(12);
  assert.deepEqual([amount(), spinner()], [null, true], 'without a length nobody guesses');
  at(40, 200);
  const bar = part('status-row').querySelector('[role="progressbar"]');
  assert.deepEqual([bar.getAttribute('aria-label'), bar.getAttribute('aria-valuemin'), bar.getAttribute('aria-valuemax')], ['Preparing audio', '0', '100']);
  assert.equal(part('status').contains(bar), false, 'the bar is not inside the live sentence');
  assert.equal(part('status-row').querySelector('.import-audio-percent').getAttribute('aria-hidden'), 'true');
  assert.deepEqual([amount(), spinner(), announced(), shown()[0]], [['20%', '20', '20%'], false, '', PREPARING]);
  at(60, 200);
  assert.equal(announced(), '25 percent');
  at(30, 200);
  assert.deepEqual(amount(), ['30%', '30', '30%']);
  at(5000, 200);
  assert.deepEqual([amount(), announced()], [['99%', '99', '99%'], '75 percent']);
  push.progress({ phase: 'saving' });
  assert.deepEqual([amount(), spinner(), shown()[0], announced()], [null, true, 'Saving to Library…', '']);
  at(100, 200);
  assert.deepEqual([amount(), shown()[0]], [null, 'Saving to Library…']);
});

test('a cancel takes the amount done away, and nothing brings it back', async () => {
  const reply = later();
  const { part, push, submit, press, amount, shown } = await open({ files: [VIDEO], start: [reply.promise] });
  await submit();
  push.progress({ phase: 'preparing', doneSeconds: 50, totalSeconds: 100 });
  await press('cancel');
  push.progress({ phase: 'preparing', doneSeconds: 90, totalSeconds: 100 });
  assert.deepEqual([amount(), part('spinner').hidden, shown()[0]], [null, false, 'Canceling import…']);
  await reply.answer({ success: false, code: 'IMPORT_CANCELLED' });
  push.progress({ phase: 'preparing', doneSeconds: 90, totalSeconds: 100 });
  assert.equal(amount(), null);
});

test('several audio tracks are counted while preparing, and on the result until the window is closed', async () => {
  const reply = later();
  const { part, push, submit, press, line, announced } = await open({ files: [VIDEO, AUDIO], start: [reply.promise] });
  const result = 'This video has 3 audio tracks. Only the first was imported.';
  await submit();
  push.progress({ phase: 'preparing' });
  assert.equal(line(), VIDEO_LINE);
  push.progress({ phase: 'preparing', audioTracks: 3, doneSeconds: 1 });
  assert.equal(line(), 'This video has 3 audio tracks. Only the first will be imported.');
  assert.equal(announced(), '');
  push.progress({ phase: 'saving' });
  await reply.answer({ success: true, meeting: { id: 5 }, audioTracks: 3 });
  assert.deepEqual([line(), announced()], [result, result]);
  const description = part('description');
  assert.ok(description.classList.contains('import-audio-tracks'));
  assert.equal(description.querySelector('.import-audio-tracks-first').textContent, 'Only the first was imported.');
  const [said] = part('modal').querySelector('[aria-live="polite"]').childNodes;
  push.queue({ seq: 2, jobs: [{ meetingId: 5, status: 'active', phase: 'transcribing' }] });
  push.queue({ seq: 3, jobs: [{ meetingId: 5, status: 'active', phase: 'completed' }] });
  assert.equal(line(), result);
  assert.equal(part('modal').querySelector('[aria-live="polite"]').childNodes[0], said, 'it is not said a second time');
  await press('another');
  assert.deepEqual([line(), announced(), description.classList.contains('import-audio-tracks')], [AUDIO_LINE, '', false]);
});

test('one track says nothing, and a recording that was saved without a transcript counts its tracks too', async () => {
  for (const audioTracks of [1, undefined, '3']) {
    const one = await open({ files: [VIDEO], start: [{ success: true, meeting: { id: 5 }, audioTracks }] });
    await one.submit();
    assert.deepEqual([one.line(), one.announced()], [null, ''], String(audioTracks));
  }
  const unqueued = await open({ files: [AUDIO], start: [{ success: false, meeting: { id: 6 }, audioTracks: 2 }] });
  await unqueued.submit();
  assert.deepEqual([unqueued.line(), unqueued.shown()[0]], ['This file has 2 audio tracks. Only the first was imported.', 'Transcription hasn’t started.']);
});

test('a video that fails says video, and the line under its name is the usual one again', async () => {
  for (const [code, audioTracks, sentence] of [
    ['IMPORT_NO_AUDIO_TRACK', undefined, 'This video has no audio track. Choose a video with audio.'],
    ['IMPORT_INVALID_AUDIO', 3, 'Couldn’t read the audio in this video. AvaNevis only tries the first of the 3 audio tracks. Export a new copy or choose another file.'],
  ]) {
    const reply = later();
    const loaded = await open({ files: [VIDEO], start: [reply.promise] });
    await loaded.submit();
    loaded.push.progress({ phase: 'preparing', audioTracks, doneSeconds: 10, totalSeconds: 20 });
    await reply.answer({ success: false, code, audioTracks, error: 'x' });
    assert.deepEqual([loaded.shown(), loaded.line(), loaded.amount()], [[sentence, 'is-error'], VIDEO_LINE, null], code);
    assert.equal(loaded.details().length, 0, code);
    assert.equal(loaded.document.activeElement, loaded.part('retry'), code);
  }
});

test('an unknown failure keeps its raw text behind Details, and a retry starts clean', async () => {
  const raw = 'Error invoking remote method \'start-import-audio\': Error: ENOENT: no such file, open \'C:\\Users\\Sample Person\\holiday.mp4\'';
  const first = later();
  const second = later();
  const { push, submit, press, amount, details, shown } = await open({ files: [VIDEO], start: [first.promise, second.promise, { success: false, code: 'IMPORT_STALLED', error: 'Stopped.' }] });
  await submit();
  push.progress({ phase: 'preparing', doneSeconds: 80, totalSeconds: 100 });
  await first.answer({ success: false, error: raw });
  assert.deepEqual([shown()[0], amount(), details().length], [GENERAL, null, 1]);
  const text = details()[0].querySelector('.error-details-text');
  assert.deepEqual([text.textContent, text.hidden], ['ENOENT: no such file, open \'~\\holiday.mp4\'', true]);
  await press('retry');
  assert.deepEqual([shown()[0], details().length, amount()], [PREPARING, 0, null]);
  push.progress({ phase: 'preparing', doneSeconds: 10, totalSeconds: 100 });
  assert.deepEqual(amount(), ['10%', '10', '10%'], 'the second try counts from the start');
  await second.answer(undefined);
  await press('retry');
  assert.deepEqual([shown()[0], details().length], ['Stopped.', 0]);
});

test('a failed file choice before the window opens is said in a toast', async () => {
  const PICKER_FAILED = 'Couldn’t choose a file. Try again.';
  for (const [name, answer, toast] of [
    ['another type', { success: false, code: 'IMPORT_UNSUPPORTED_TYPE', error: 'x' }, [UNSUPPORTED, 'error', { details: '' }]],
    ['an unknown refusal', { success: false, error: 'Choose an MP3, WAV or Opus file.' }, [PICKER_FAILED, 'error', { details: 'Choose an MP3, WAV or Opus file.' }]],
    ['a thrown error', new Error('Error invoking remote method \'select-import-audio\': Error: boom'), [PICKER_FAILED, 'error', { details: 'boom' }]],
    ['a cancelled dialog', { success: false, canceled: true }, null],
  ]) {
    const { part, toasts } = await open({ files: [answer] });
    assert.deepEqual(toasts, toast ? [toast] : [], name);
    assert.equal(part('title').textContent, '', 'the window stays closed');
  }
});

test('a failed file choice in the open window is said in the window, with the focus on its button', async () => {
  const PICKER_FAILED = 'Couldn’t choose a file. Try again.';
  const wrong = { success: false, code: 'IMPORT_UNSUPPORTED_TYPE', error: 'x' };
  const failed = await open({ files: [VIDEO, new Error('boom'), wrong], start: [{ success: false, code: 'IMPORT_NO_AUDIO_TRACK' }] });
  await failed.submit();
  failed.document.activeElement = failed.document.body;
  await failed.press('retry');
  assert.deepEqual([failed.shown(), failed.details().length, failed.toasts], [[PICKER_FAILED, 'is-error'], 1, []]);
  assert.equal(failed.document.activeElement, failed.part('retry'));
  await failed.press('retry');
  assert.deepEqual([failed.shown(), failed.details().length], [[UNSUPPORTED, 'is-error'], 0]);

  const done = await open({ files: [VIDEO, wrong, AUDIO], start: [{ success: true, meeting: { id: 5 }, audioTracks: 2 }] });
  await done.submit();
  await done.press('another');
  done.push.queue({ seq: 2, jobs: [{ meetingId: 5, status: 'active', phase: 'transcribing' }] });
  assert.deepEqual([done.shown(), done.line()], [[UNSUPPORTED, 'is-error'], 'This video has 2 audio tracks. Only the first was imported.']);
  assert.equal(done.document.activeElement, done.part('another'));
  await done.press('another');
  assert.deepEqual([done.shown(), done.line()], [['', ''], AUDIO_LINE]);
});

test('the Tab key is left to the browser, which goes round what is not locked', async () => {
  const { document, part, submit } = await open({ start: [{ success: false, error: 'Odd.' }] });
  await submit();
  part('retry').focus();
  assert.equal(document.fire('keydown', { key: 'Tab' }).defaultPrevented, false);
});

test('an invalid recording tag keeps the fields visible so the user can pick another tag before retrying', async () => {
  const { part, submit, shown, details, press, calls } = await open({
    start: [{ success: false, code: 'IMPORT_INVALID_TAG', error: 'Invalid tag' }],
  });
  await submit();
  assert.deepEqual(shown(), ['That recording tag isn’t valid. Choose another tag, then try again.', 'is-error']);
  assert.equal(details().length, 0);
  assert.equal(part('fields').hidden, false);
  const replacement = part('tag').children[1].value;
  part('tag').value = replacement;
  await press('retry');
  assert.equal(calls[1][1].tag, replacement);
});

test('a TinyASR model is asked about once, also when it is offered again while its state is still read', async () => {
  const status = { status: 'not-installed', supported: true, models: [{ id: 'tinyasr-fa', displayName: 'TinyASR Persian', ready: false, downloadFacts: { totalBytes: 40e6, parts: [] } }] };
  const reads = [];
  const { page } = loadRendererPage({ electronAPI: { getTranscriptionEngineStatus: () => new Promise((resolve) => { reads.push(resolve); }), getFreeDiskSpace: async () => ({ availableBytes: 5e9 }) } });
  let questions = 0;
  page.showQuestionDialog = async () => { questions += 1; return 'cancel'; };
  const first = page.offerSpeechSetup('tinyasr-fa');
  const second = page.offerSpeechSetup('tinyasr-fa');
  reads.forEach((answer) => answer(status));
  assert.deepEqual([await first, await second, questions, reads.length], [false, false, 1, 1]);
  // Once the state is known, a later offer asks again.
  await page.offerSpeechSetup('tinyasr-fa');
  assert.equal(questions, 2);
});

test('a missing or damaged model of the other engines is set up from the import window too, after the small window', async () => {
  const facts = { downloadFacts: { totalBytes: 632e6, parts: [] } };
  for (const [name, options, button] of [
    ['Parakeet is missing', { status: { status: 'not-installed', supported: true, device: 'cpu', ...facts } }, 'Set up transcription'],
    ['Parakeet is damaged', { status: { status: 'repair-required', supported: true, device: 'cpu', ...facts } }, 'Repair transcription'],
    ['Qwen3-ASR is missing', { language: 'zh', values: { qwenEngineStatus: { status: 'not-installed', supported: true, models: [{ id: SMALL, ...facts }] } } }, 'Set up Chinese'],
    ['it does not run here', { status: { status: 'unsupported', supported: false } }, null],
  ]) {
    const view = await open({ ...options, electronAPI: { getFreeDiskSpace: async () => ({ availableBytes: 5e9 }) } });
    const asked = [];
    view.page.showQuestionDialog = async ({ title }) => { asked.push(title); return 'cancel'; };
    view.part('language').value = options.language || 'auto';
    view.part('language').fire('change');
    assert.deepEqual([view.part('download').hidden, view.part('submit').disabled], [!button, true], name);
    if (!button) continue;
    assert.equal(view.part('download').textContent, button, name);
    await view.press('download');
    await settle();
    assert.deepEqual(asked, [`${button}?`], name);
  }
});

test('an import uses the model of its language, and offers the TinyASR model that is missing in the window', async () => {
  const model = (ready) => ({ status: ready ? 'ready' : 'not-installed', supported: true, models: [{ id: 'tinyasr-fa', displayName: 'TinyASR Persian', ready, downloadFacts: { totalBytes: 40e6, parts: [] } }] });
  let installed = false;
  const setups = [];
  const view = await open({
    language: 'auto', start: [{ success: true, meeting: { id: 5 } }],
    values: { tinyAsrEngineStatus: model(false) },
    electronAPI: {
      getTranscriptionEngineStatus: async ({ engine }) => (engine === 'tinyasr' ? model(installed) : { status: 'ready', engine }),
      setupTranscriptionEngine: (options) => new Promise((resolve) => { setups.push({ options: plain(options), resolve }); }),
      getFreeDiskSpace: async () => ({ availableBytes: 5e9 }),
    },
  });
  view.page.showQuestionDialog = async () => 'yes';
  view.page.saveSettings({ recordingLanguages: ['en', 'fa'], usualLanguage: 'fa', languageModels: {} });
  await view.press('another');
  const { part } = view;
  assert.deepEqual([part('language').value, part('language-shown').textContent], ['fa', 'Language: Persian']);
  assert.deepEqual([part('guidance').textContent, part('submit').disabled, part('download').hidden, part('download').textContent],
    ['Persian isn’t set up yet. Set it up below to transcribe this file.', true, false, 'Set up Persian']);

  part('language').value = 'en';
  part('language').fire('change');
  assert.deepEqual([part('guidance').textContent, part('submit').disabled, part('download').hidden], ['', false, true]);
  part('language').value = 'fa';
  part('language').fire('change');
  await view.press('download');
  await settle();
  assert.deepEqual(setups[0].options, { engine: 'tinyasr', modelId: 'tinyasr-fa', operation: 'install' });
  assert.deepEqual([part('guidance').textContent, part('submit').disabled, part('download').hidden], ['Persian is being set up. You can import once it has finished.', true, true]);
  installed = true;
  setups[0].resolve({ ok: true });
  await settle();
  assert.deepEqual([part('guidance').textContent, part('submit').disabled], ['', false]);
  await view.submit();
  assert.deepEqual(view.calls.find(([name]) => name === 'start')[1], { language: 'fa', transcriptionSelection: { engine: 'tinyasr', modelId: 'tinyasr-fa', language: 'fa' } });
  assert.equal(view.page.loadSettings().transcriptionLanguage, undefined, 'the choice is for this import');
});

test('inline Parakeet and Qwen3-ASR setup shows setup-in-progress immediately, while queued, and unblocks when done', async () => {
  const facts = { downloadFacts: { totalBytes: 632e6, parts: [] } };
  for (const [name, options, expectedGuidance] of [
    ['Parakeet', {
      language: 'en',
      status: { status: 'not-installed', supported: true, device: 'cpu', ...facts },
      readyStatus: { engine: 'parakeet', status: 'ready', supported: true, device: 'cpu', ...facts },
      expectedModelId: 'parakeet-tdt-0.6b-v3',
    }, 'English is being set up. You can import once it has finished.'],
    ['Qwen3-ASR', {
      language: 'zh',
      status: { status: 'ready', supported: true, device: 'cpu', ...facts },
      values: { qwenEngineStatus: { status: 'not-installed', supported: true, models: [{ id: SMALL, ready: false, ...facts }] } },
      readyStatus: { engine: 'qwen3-asr', status: 'ready', supported: true, models: [{ id: SMALL, ready: true, ...facts }] },
      expectedModelId: SMALL,
    }, 'Chinese is being set up. You can import once it has finished.'],
  ]) {
    let installed = false;
    const setups = [];
    const view = await open({
      language: options.language,
      status: options.status,
      values: options.values || {},
      electronAPI: {
        getTranscriptionEngineStatus: async ({ engine }) => {
          if (engine === 'tinyasr') return { status: 'ready', supported: true, models: [] };
          if (options.expectedModelId === SMALL && engine === 'qwen3-asr') {
            return installed ? options.readyStatus : options.values.qwenEngineStatus;
          }
          return installed ? options.readyStatus : options.status;
        },
        setupTranscriptionEngine: (request) => new Promise((resolve) => { setups.push({ request: plain(request), resolve }); }),
        getFreeDiskSpace: async () => ({ availableBytes: 5e9 }),
      },
    });
    view.page.showQuestionDialog = async () => 'yes';
    const { part } = view;
    part('language').value = options.language;
    part('language').fire('change');
    assert.equal(part('download').hidden, false, name);

    // Start setup; the immediate 'waiting' state happens before engineOperation is set.
    const clickPromise = part('download').fire('click');
    await settle();
    assert.equal(part('guidance').textContent, expectedGuidance, `${name} immediately after starting`);
    assert.doesNotMatch(part('guidance').textContent, /Close this window|Settings/, `${name} must not send user to Settings`);
    assert.deepEqual([part('download').hidden, part('submit').disabled], [true, true], `${name} blocks import while setting up`);
    await clickPromise;

    assert.equal(setups.length, 1, name);
    installed = true;
    setups[0].resolve({ ok: true, status: 'ready' });
    await settle();
    await settle();
    assert.deepEqual([part('guidance').textContent, part('submit').disabled], ['', false], `${name} unblocks when done`);
  }

  // Reopening Import while Qwen3-ASR is queued behind another download.
  let qwenInstalled = false;
  const setups = [];
  const tinyStatus = (ready) => ({ status: ready ? 'ready' : 'not-installed', supported: true, models: [{ id: 'tinyasr-fa', ready, ...facts }] });
  const qwenStatus = (ready) => ({ status: ready ? 'ready' : 'not-installed', supported: true, models: [{ id: SMALL, ready, ...facts }] });
  const view = await open({
    language: 'zh',
    status: { status: 'ready', supported: true, device: 'cpu', ...facts },
    values: { tinyAsrEngineStatus: tinyStatus(false), qwenEngineStatus: qwenStatus(false) },
    electronAPI: {
      getTranscriptionEngineStatus: async ({ engine }) => {
        if (engine === 'tinyasr') return tinyStatus(true);
        if (engine === 'qwen3-asr') return qwenStatus(qwenInstalled);
        return { engine: 'parakeet', status: 'ready', supported: true, device: 'cpu', ...facts };
      },
      setupTranscriptionEngine: (request) => new Promise((resolve) => { setups.push({ request: plain(request), resolve }); }),
      getFreeDiskSpace: async () => ({ availableBytes: 5e9 }),
    },
  });
  // First start TinyASR so it occupies the single runner slot, then queue Qwen3-ASR.
  const firstRun = view.run("modelSetupRunner.add({ engine: 'tinyasr', modelId: 'tinyasr-fa', operation: 'install' })");
  const secondRun = view.run(`modelSetupRunner.add({ engine: 'qwen3-asr', modelId: '${SMALL}', operation: 'install' })`);
  await settle();
  assert.equal(view.run('qwenEngineOperation'), null, 'Qwen3-ASR is still queued behind TinyASR');
  // Close and reopen Import while Qwen3-ASR is queued.
  await view.press('cancel');
  await view.press('button');
  view.part('language').value = 'zh';
  view.part('language').fire('change');
  assert.equal(view.part('guidance').textContent, 'Chinese is being set up. You can import once it has finished.');
  assert.doesNotMatch(view.part('guidance').textContent, /Close this window|Settings/);
  assert.deepEqual([view.part('download').hidden, view.part('submit').disabled], [true, true]);

  // Finish TinyASR, then Qwen3-ASR: open Import dialog updates via refreshAudioImportDialogIfOpen.
  setups[0].resolve({ ok: true });
  await firstRun;
  await settle();
  qwenInstalled = true;
  setups[1].resolve({ ok: true, status: 'ready' });
  await secondRun;
  await settle();
  assert.deepEqual([view.part('guidance').textContent, view.part('submit').disabled], ['', false]);
});

test('Escape on document closes the import dialog after clicking plain text, unless inert behind another window', async () => {
  const view = await open();
  const modal = view.part('modal');
  view.document.activeElement = view.document.body;

  modal.inert = true;
  const blockedEvent = view.document.fire('keydown', { key: 'Escape' });
  assert.deepEqual([blockedEvent.defaultPrevented, modal.classList.contains('hidden'), view.calls.filter((c) => c === 'cancel').length], [false, false, 0]);

  modal.inert = false;
  const closeEvent = view.document.fire('keydown', { key: 'Escape' });
  assert.deepEqual([closeEvent.defaultPrevented, modal.classList.contains('hidden'), view.calls.filter((c) => c === 'cancel').length], [true, true, 1]);
});

test('one Escape closes only the top stacked dialog when Import sits above the pre-record modal', async () => {
  const view = await open();
  const importModal = view.part('modal');
  const preRecordModal = view.byId('parakeet-pre-record-modal');
  // Put both modals in document.body so lockBehindWindow toggles inert on the lower one.
  view.document.body.append(preRecordModal, importModal);

  // Close Import first, open pre-record modal, then open Import on top of it.
  await view.press('cancel');
  assert.equal(importModal.classList.contains('hidden'), true);
  let preRecordResult = null;
  const preRecordPromise = view.page.promptParakeetBeforeRecording({ status: 'not-installed' }).then((result) => {
    preRecordResult = result;
  });
  assert.equal(preRecordModal.classList.contains('hidden'), false);
  assert.equal(Boolean(preRecordModal.inert), false);

  await view.press('button');
  assert.equal(importModal.classList.contains('hidden'), false);
  assert.equal(importModal.inert, false);
  assert.equal(preRecordModal.inert, true);

  // First Escape closes Import only and unlocks pre-record modal without closing it.
  const firstEscape = view.document.fire('keydown', { key: 'Escape' });
  await settle();
  assert.deepEqual([
    firstEscape.defaultPrevented,
    importModal.classList.contains('hidden'),
    preRecordModal.classList.contains('hidden'),
    preRecordModal.inert,
    preRecordResult,
  ], [true, true, false, false, null]);

  // Second Escape closes the pre-record modal.
  const secondEscape = view.document.fire('keydown', { key: 'Escape' });
  await preRecordPromise;
  assert.deepEqual([
    secondEscape.defaultPrevented,
    preRecordModal.classList.contains('hidden'),
    preRecordResult?.decision,
  ], [true, true, 'cancel']);
});

test('Import unblocks when a download restored from main finishes while the dialog is open', async () => {
  const facts = { downloadFacts: { totalBytes: 632e6, parts: [] } };
  let qwenInstalled = false;
  let onProgress = null;
  const qwenStatus = (ready) => ({ status: ready ? 'ready' : 'not-installed', supported: true, models: [{ id: SMALL, ready, ...facts }] });
  const view = await open({
    language: 'zh',
    status: { status: 'ready', supported: true, device: 'cpu', ...facts },
    values: {
      qwenEngineStatus: qwenStatus(false),
      qwenEngineSettingsBusy: true,
      qwenSetupOwnedByRenderer: false,
      qwenEngineOperation: 'install',
      qwenEngineOperationModelId: SMALL,
    },
    electronAPI: {
      getTranscriptionEngineStatus: async ({ engine }) => (engine === 'qwen3-asr' ? qwenStatus(qwenInstalled) : { engine: 'parakeet', status: 'ready', supported: true, device: 'cpu', ...facts }),
      onTranscriptionEngineSetupProgress: (cb) => { onProgress = cb; return () => {}; },
    },
  });
  view.page.ensureParakeetSetupProgressListener();
  const { part } = view;
  assert.deepEqual(
    [part('guidance').textContent, part('submit').disabled, part('download').hidden],
    ['Chinese is being set up. You can import once it has finished.', true, true],
  );

  // Restored download completes in main outside modelSetupRunner.
  qwenInstalled = true;
  onProgress({ engine: 'qwen3-asr', modelId: SMALL, phase: 'completed' });
  await settle();
  await settle();
  assert.deepEqual([part('guidance').textContent, part('submit').disabled, part('download').hidden], ['', false, true]);
});

test('Import blocks during model removal and refreshes when removal finishes, while ready repairs stay unblocked', async () => {
  const facts = { downloadFacts: { totalBytes: 40e6, parts: [] } };
  let tinyInstalled = true;
  const removals = [];
  const tinyStatus = (ready) => ({ status: ready ? 'ready' : 'not-installed', supported: true, models: [{ id: 'tinyasr-fa', displayName: 'TinyASR Persian', ready, ...facts }] });
  const view = await open({
    language: 'fa',
    status: { status: 'ready', supported: true, device: 'cpu', ...facts },
    values: { tinyAsrEngineStatus: tinyStatus(true) },
    electronAPI: {
      getTranscriptionEngineStatus: async ({ engine }) => (engine === 'tinyasr' ? tinyStatus(tinyInstalled) : { engine: 'parakeet', status: 'ready', supported: true, device: 'cpu', ...facts }),
      removeTranscriptionEngine: (request) => new Promise((resolve) => { removals.push({ request: plain(request), resolve }); }),
    },
  });
  const { part } = view;
  assert.deepEqual([part('guidance').textContent, part('submit').disabled, part('download').hidden], ['', false, true]);

  // Start removal while Import is open.
  const removePromise = view.page.removeLanguageModel('tinyasr-fa');
  assert.deepEqual(
    [part('guidance').textContent, part('submit').disabled, part('download').hidden],
    ['Persian is being removed.', true, true],
  );

  // Finish removal: Import updates to offer setup again.
  tinyInstalled = false;
  removals[0].resolve({ ok: true });
  await removePromise;
  await settle();
  assert.deepEqual(
    [part('guidance').textContent, part('submit').disabled, part('download').hidden, part('download').textContent],
    ['Persian isn’t set up yet. Set it up below to transcribe this file.', true, false, 'Set up Persian'],
  );

  // Repairing an already-ready Parakeet installation keeps Import unblocked.
  view.set({ parakeetEngineOperation: 'repair' });
  part('language').value = 'en';
  part('language').fire('change');
  assert.deepEqual([part('submit').disabled, part('download').hidden], [false, true]);
});
