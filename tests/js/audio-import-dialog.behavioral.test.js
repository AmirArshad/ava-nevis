'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadRendererPage, plain, settle } = require('./renderer-page-helpers');

const SMALL = 'qwen3-asr-0.6b';
const LARGE = 'qwen3-asr-1.7b';
const MISSING = 'Set up transcription in Settings > Transcription first. Close this window to set it up, then import again.';

/** The import dialog after a file was chosen. `start` answers each import in order. */
async function open({ engine = 'parakeet', status = { status: 'ready' }, start = [], language = 'auto', values = {}, electronAPI = {} } = {}) {
  const calls = [];
  const loaded = loadRendererPage({ electronAPI: {
    selectImportAudio: async () => ({ success: true, name: 'talk.mp3' }),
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
  page.renderMeetingList = () => { calls.push('render list'); };
  set({ transcriptionEnginePreferences: { activeEngine: engine, transcriptionLanguage: language, qwen3Asr: { modelId: SMALL } }, [engine === 'qwen3-asr' ? 'qwenEngineStatus' : 'parakeetEngineStatus']: status, ...values });
  page.setupAudioImport();
  const part = (id) => byId(`import-audio-${id}`);
  part('button').fire('click');
  await settle();
  return { ...loaded, calls, part, submit: async () => { part('form').fire('submit'); await settle(); } };
}

test('the import dialog says what is missing before an import can start', async () => {
  const models = [{ id: LARGE, ready: true }, null, { id: SMALL, ready: true }];
  const choose = (name, other) => `${name} isn’t set up. Close this window to set it up or switch to ${other} in Settings > Transcription, then import again.`;
  const repair = (name) => `${name} needs repair. Close this window, repair it in Settings > Transcription, then import again.`;
  for (const [name, options, text, disabled] of [
    ['Parakeet is checked', { status: null }, 'Checking transcription setup…', true],
    ['Parakeet is not set up', { status: { status: 'notConfigured' } }, MISSING, true],
    ['Parakeet is not set up, Qwen is ready', { status: { status: 'not-installed' }, values: { qwenEngineStatus: { models } } }, choose('Parakeet v3', 'Qwen3-ASR 1.7B'), true],
    ['Parakeet needs repair', { status: { status: 'corrupt' } }, repair('Parakeet v3'), true],
    ['Parakeet is being set up', { status: { status: 'not-installed' }, values: { parakeetEngineOperation: 'install' } }, 'Parakeet v3 is still setting up. Close this window and import again once setup finishes.', true],
    ['the Parakeet device is gone', { status: { status: 'device-unavailable' } }, 'The device for Parakeet v3 isn’t available. Close this window, check Settings > Transcription, then import again.', true],
    ['Parakeet could not be checked', { status: { status: 'unknown' } }, 'Couldn’t check Parakeet v3. Close this window, check Settings > Transcription, then import again.', true],
    ['no engine runs here', { status: { status: 'unsupported' } }, 'Transcription isn’t available on this device.', true],
    ['Parakeet is ready', {}, '', false],
    ['Parakeet does not know the language', { language: 'zh' }, 'Choose Auto-detect or a language Parakeet v3 can transcribe.', true],
    ['Qwen is checked', { engine: 'qwen3-asr', status: null }, 'Checking transcription setup…', true],
    ['Qwen has no models', { engine: 'qwen3-asr', status: {} }, MISSING, true],
    ['Qwen needs repair', { engine: 'qwen3-asr', status: { models: [{ id: SMALL, needsRepair: true }] } }, repair('Qwen3-ASR 0.6B'), true],
    ['this build has no Qwen', { engine: 'qwen3-asr', status: { supported: false, status: 'unsupported' }, values: { parakeetEngineStatus: { status: 'ready' } } }, choose('Qwen3-ASR 0.6B', 'Parakeet v3'), true],
    ['another Qwen model is ready', { engine: 'qwen3-asr', status: { models: models.slice(0, 2) } }, choose('Qwen3-ASR 0.6B', 'Qwen3-ASR 1.7B'), true],
    ['Qwen is ready', { engine: 'qwen3-asr', status: { models }, language: 'zh' }, '', false],
  ]) {
    const { part } = await open(options);
    part('language').value = options.language || 'auto';
    part('language').fire('change');
    assert.deepEqual([part('guidance').textContent, part('submit').disabled], [text, disabled], name);
  }
  const { part } = await open({ engine: 'qwen3-asr', status: { models } });
  part('language').value = 'xx';
  part('language').fire('change');
  assert.deepEqual([part('guidance').textContent, part('submit').disabled], ['Choose Auto-detect or a language Qwen3-ASR can transcribe.', true]);
  const fallback = await open({ engine: 'qwen3-asr', status: { models: [{ id: 'qwen3-asr-0.6b', ready: true }] }, values: { transcriptionEnginePreferences: { activeEngine: 'qwen3-asr', transcriptionLanguage: 'auto' } } });
  assert.equal(fallback.part('submit').disabled, false, 'without a chosen model the smaller one counts');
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
  const unknown = 'Couldn’t check Qwen3-ASR 0.6B. Close this window, check Settings > Transcription, then import again.';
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
  assert.deepEqual(options, [['', 'None (untagged)'], ...plain(run('RECORDING_TAGS')).map(({ slug, label }) => [slug, label])]);
  assert.ok(options.length > 2);
  assert.equal(part('tag').value, '');
});

test('a failed import says why and offers the step that can help', async () => {
  for (const [result, text, retry, chooses, hidden] of [
    [{ code: 'ENOSPC', error: 'x' }, 'Not enough free disk space to save this recording. Free up space, then try again.', 'Try again', 'false', false],
    [{ code: 'IMPORT_INVALID_AUDIO', error: 'x' }, 'AvaNevis couldn’t read audio from this file. Choose another MP3, WAV or Opus file.', 'Choose another file', 'true', false],
    [{ code: 'IMPORT_SETUP_REQUIRED', error: 'Set up first.' }, 'Set up first.', 'Try again', 'false', true],
    [{ code: 'IMPORT_SETUP_REQUIRED' }, 'Check transcription setup in Settings > Transcription, then import again.', 'Try again', 'false', true],
    [{ code: 'IMPORT_DECODER_UNAVAILABLE', error: 'x' }, 'The audio reader couldn’t start. Reinstall AvaNevis or check your installation, then try again.', 'Try again', 'false', false],
    [{ code: 'IMPORT_SAMPLE_RATE', error: 'Rate.' }, 'Rate.', 'Choose another file', 'true', false],
    [{ code: 'IMPORT_TOO_LONG', error: 'Long.' }, 'Long.', 'Choose another file', 'true', false],
    [{ code: 'IMPORT_TOO_LARGE', error: 'Large.' }, 'Large.', 'Choose another file', 'true', false],
    [{ code: 'IMPORT_NO_SPACE', error: 'Needs 2 GB.' }, 'Needs 2 GB.', 'Try again', 'false', false],
    [{ code: 'IMPORT_STALLED', error: 'Stopped.' }, 'Stopped.', 'Try again', 'false', false],
    [{ error: 'Odd.' }, 'Odd.', 'Try again', 'false', false],
    [new Error('Gone.'), 'Gone.', 'Try again', 'false', false],
    [undefined, 'Couldn’t import this audio. Try again.', 'Try again', 'false', false],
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
