'use strict';

/** What History says when something fails on the open recording, and the keys of its two tabs. */

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadRendererPage, plain, settle } = require('./renderer-page-helpers');
const { readThrownTranscriptionErrors } = require('./source-scan-helpers');

const MEETING = { id: '7', title: 'Budget review', transcriptionStatus: 'completed', audioPath: 'a.opus' };
const LOCKED_LIBRARY = "Error invoking remote method 'update-meeting': Error: Traceback (most recent call last):\nPermissionError: [WinError 32] in use: 'C:\\\\Users\\\\mina\\\\meetings.a.tmp' -> 'C:\\\\Users\\\\mina\\\\meetings.json'";

/** History with the recordings 7 and 8, of which 7 is open. `api` answers for main. */
async function open({ meeting = MEETING, ...api } = {}) {
  const stored = new Map([['7', meeting], ['8', { ...MEETING, id: '8', title: 'Other' }]]);
  const systemDialogs = [];
  const logs = [];
  const events = [];
  const view = loadRendererPage({
    electronAPI: {
      getMeeting: async (id) => ({ ...stored.get(String(id)) }),
      listMeetings: async () => [...stored.values()].map((item) => ({ ...item })),
      scanRecordings: async () => ({ added: 0 }),
      getTranscriptionEngineStatus: async () => ({ status: 'ready' }),
      buildFileUrl: (path) => `file:///${path}`,
      ...api,
    },
    globals: {
      Event: class { constructor(type) { this.type = type; } }, confirm: () => true, alert: (text) => { systemDialogs.push(text); },
      setTimeout: (run) => setImmediate(run), requestAnimationFrame: (run) => { run(); return 0; },
    },
  });
  const { page, byId, set, document } = view;
  document.dispatchEvent = ({ type }) => { events.push(type); };
  document.querySelectorAll = (selector) => (selector === '.meeting-item' ? byId('meeting-list').querySelectorAll(selector) : []);
  page.setMeetingAudioSource = () => {};
  page.addLog = (text) => { logs.push(text); };
  set({
    meetings: [...stored.values()].map((item) => ({ ...item })), parakeetEngineStatus: { status: 'ready' },
    qwenEngineStatus: { status: 'not-installed', supported: true, models: [] },
    transcriptionEnginePreferences: { activeEngine: 'parakeet', transcriptionLanguage: 'en' },
  });
  page.renderMeetingList();
  await page.selectMeeting('7');
  await settle();
  const toast = byId('app-toast');
  return {
    ...view, stored, systemDialogs, logs, events, toast,
    error: () => toast.querySelector('[role="alert"]').textContent,
    raw: () => toast.querySelector('pre')?.textContent ?? null,
    pane: byId('meeting-transcript'),
  };
}

/** The editor of the title in the detail pane. */
async function editing(updateMeeting, options) {
  const calls = [];
  const view = await open({ updateMeeting: (id, updates) => { calls.push([id, plain(updates)]); return updateMeeting(calls.length); }, ...options });
  const [form, input] = [view.byId('meeting-title-edit-form'), view.byId('meeting-title-input')];
  form.append(input, view.byId('meeting-title-cancel'));
  view.page.setupTitleEditors();
  const edit = () => view.byId('meeting-title-edit').click();
  edit();
  return {
    ...view, calls, form, input, edit,
    isOpen: () => form.style.display === 'flex',
    save: async () => { form.fire('submit'); await settle(); await settle(); },
    /** The focus goes somewhere else, as at a click there. */
    leave: async (target = null) => {
      view.document.activeElement = target || view.document.body;
      form.fire('focusout', { relatedTarget: target });
      await settle(); await settle();
    },
  };
}

test('a failed rename in History says why in an error that stays, and the editor stays open with what was typed', async () => {
  const view = await editing(async (call) => {
    if (call === 1) throw new Error(LOCKED_LIBRARY);
    return { id: '7', title: 'Budget 2027' };
  });
  view.input.value = 'Budget 2027';
  await view.save();
  assert.deepEqual(view.systemDialogs, []);
  assert.match(view.error(), /^"Budget review" could not be renamed\. .*Close other programs that use it, then try again\.$/);
  assert.match(view.raw(), /WinError 32/);
  assert.doesNotMatch(view.raw() + view.logs.join(), /mina|remote method/);
  assert.deepEqual([view.isOpen(), view.input.value], [true, 'Budget 2027']);
  // The buttons of the error belong to the message, and the editor waits.
  await view.leave(view.toast.querySelector('button'));
  assert.deepEqual([view.isOpen(), view.calls.length], [true, 1]);
  await view.save();
  assert.deepEqual([view.calls.length, view.isOpen(), view.error(), view.byId('meeting-title').textContent], [2, false, '', 'Budget 2027']);
});

test('leaving the editor after a failed rename closes it without a second try, and the next edit has the typed title', async () => {
  const view = await editing(async () => { throw new Error(LOCKED_LIBRARY); });
  view.input.value = 'Budget 2027';
  await view.save();
  await view.leave();
  assert.deepEqual([view.calls.length, view.isOpen(), view.events.at(-1)], [1, false, 'history-title-edit-finished']);
  view.edit();
  assert.equal(view.input.value, 'Budget 2027');
  // Leaving saves a title that was changed, and a failure then leaves no editor open behind the person.
  view.input.value = 'Budget 2028';
  await view.leave();
  assert.deepEqual([view.calls.length, view.isOpen()], [2, false]);
  view.edit();
  assert.equal(view.input.value, 'Budget 2028');
  view.byId('meeting-title-cancel').click();
  view.edit();
  assert.equal(view.input.value, 'Budget review', 'Cancel gives the typed title up');
  view.byId('meeting-title-cancel').click();
  await view.page.selectMeeting('8');
  view.edit();
  assert.equal(view.input.value, 'Other');
});

test('a rename of a recording that is gone closes the editor and reads History again', async () => {
  const view = await editing(async () => { throw new Error('Meeting not found: 7'); });
  let loads = 0;
  view.page.loadMeetingHistory = async () => { loads += 1; };
  view.input.value = 'Budget 2027';
  await view.save();
  assert.equal(view.error(), '"Budget review" could not be renamed. It is no longer in History.');
  assert.deepEqual([view.isOpen(), loads], [false, 1]);
});

test('a failed delete in History names the recording and keeps the raw text for Details', async () => {
  const view = await open({ deleteMeeting: async () => { throw new Error('EBUSY: resource busy, C:\\Users\\mina\\a.opus'); } });
  await view.page.deleteMeetingHandler('7');
  assert.deepEqual(view.systemDialogs, []);
  assert.equal(view.error(), '"Budget review" could not be deleted. One of its files is open in another program.');
  assert.equal(view.raw(), 'EBUSY: resource busy, ~\\a.opus');
  assert.doesNotMatch(view.logs.join(), /mina/);

  const gone = await open({ deleteMeeting: async () => { gone.stored.delete('8'); throw new Error('Meeting not found: 8'); } });
  await gone.page.deleteMeetingHandler('8');
  assert.equal(gone.error(), '"Other" could not be deleted. It is no longer in History.');
  assert.deepEqual(plain(gone.run('meetings')).map(({ id }) => id), ['7']);
});

test('a failed copy of the transcript is an error of the page and not a system dialog', async () => {
  const view = await open();
  view.page.navigator.clipboard.writeText = async () => { throw new Error('Document is not focused.'); };
  view.page.copyMeetingTranscript();
  await settle();
  assert.deepEqual(view.systemDialogs, []);
  assert.equal(view.error(), 'The transcript could not be copied. Try again, or export it as a file.');
  assert.equal(view.raw(), 'Document is not focused.');
});

/** A Transcribe again in History that main ends with `text`. With `code`, main had saved the attempt and why it failed. */
async function retrying(meeting) {
  let fail;
  let attempts = 0;
  const view = await open({
    meeting: { ...MEETING, transcriptionStatus: 'failed', transcriptionError: 'boom', transcriptionRequest: { engine: 'parakeet', language: 'en', attemptId: 'before' }, ...meeting },
    retryTranscription: () => new Promise((_, reject) => { fail = reject; }),
  });
  const end = (text, code) => {
    if (code) {
      attempts += 1;
      const stored = view.stored.get('7');
      view.stored.set('7', {
        ...stored, transcriptionStatus: 'failed', transcriptionError: code, transcriptionRequest: { ...stored.transcriptionRequest, attemptId: `attempt-${attempts}` },
      });
    }
    fail(new Error(`Error invoking remote method 'retry-transcription': Error: ${text}`));
  };
  const run = async (text, code) => {
    const ended = view.page.retryMeetingTranscription();
    await settle();
    end(text, code);
    await ended;
  };
  return { ...view, run, end };
}

/** A text as main writes it, so that this file cannot test a text that main does not have. */
const thrownText = (code, part) => readThrownTranscriptionErrors().find((entry) => entry.code === code && entry.text.includes(part)).text;

test('a transcription that could not run says why and what to do', async () => {
  const view = await retrying();
  const gpu = thrownText('PARAKEET_GPU_UNAVAILABLE', 'for this attempt');
  await view.run(gpu, 'PARAKEET_GPU_UNAVAILABLE');
  assert.match(view.error(), /^Transcription failed\. Parakeet v3 could not use the NVIDIA GPU, /);
  assert.equal(view.raw(), gpu, 'Details and the log keep the words of main');
  assert.equal(view.logs.at(-1), `Transcription failed: ${gpu}`);
  await view.page.selectMeeting('7');
  assert.equal(view.error(), view.pane.querySelector('[data-retry-notice="true"]').textContent, 'the error and the pane say the same');

  // A refusal comes before anything is saved, and its text is all there is.
  await view.run('Set up Parakeet v3 in Settings > Transcription first.');
  assert.equal(view.error(), 'Transcription failed. Set up Parakeet v3 in Settings > Transcription first.');
  await view.run('spawn C:\\Users\\mina\\ffmpeg.exe ENOENT');
  assert.match(view.error(), /^Transcription failed\. /);
  assert.equal(view.raw(), 'spawn ~\\ffmpeg.exe ENOENT');
  assert.equal(view.logs.at(-1), 'Transcription failed: spawn ~\\ffmpeg.exe ENOENT');

  // The person asked for the end of it, so it is no error to them.
  view.toast.querySelectorAll('button').at(-1).click();
  await view.run('Cancelled by user', 'Cancelled by user');
  assert.equal(view.error(), '');

  const ended = view.page.retryMeetingTranscription();
  await settle();
  await view.page.selectMeeting('8');
  view.end('boom');
  await ended;
  assert.match(view.error(), /^Transcription of "Budget review" failed\. /, 'another recording is open by now');
});

test('what the engine printed gives way to the code that main saved with the recording', async () => {
  const view = await retrying();
  await view.run('ggml_abort: not enough space in the buffer', 'QWEN3_ASR_PROCESS_FAILED');
  assert.match(view.error(), /^Transcription failed\. Qwen3-ASR stopped before it finished\. Close other programs to free memory, /);
  assert.equal(view.raw(), 'ggml_abort: not enough space in the buffer');
  // The same text can stand for more than one code.
  await view.run(thrownText('PARAKEET_SELECTION_UNAVAILABLE', 'runtime or model'), 'PARAKEET_ARTIFACT_INVALID');
  assert.match(view.error(), /^Transcription failed\. Parakeet v3 files are missing or damaged\. .*run Repair, /);
});

test('the reason of an earlier attempt is never given for a refusal that saved nothing', async () => {
  const view = await retrying({ transcriptionError: 'PARAKEET_GPU_UNAVAILABLE' });
  await view.run('Audio file was not found.');
  assert.match(view.error(), /^Transcription failed\. The audio file for this recording was not found\./);
  await view.run('a text nobody knows');
  assert.doesNotMatch(view.error(), /GPU/);
  // After a failure that was saved, that one is the earlier attempt.
  await view.run('boom', 'QWEN3_ASR_PROCESS_FAILED');
  await view.run('a text nobody knows');
  assert.doesNotMatch(view.error(), /Qwen3-ASR|GPU/);
});

test('when the recording cannot be read again, the text of main still finds its sentence', async () => {
  const view = await retrying();
  view.page.window.electronAPI.getMeeting = async () => { throw new Error('no answer'); };
  await view.run(thrownText('QWEN3_ASR_SELECTION_UNAVAILABLE', 'Saved'));
  assert.match(view.error(), /^Transcription failed\. The Qwen3-ASR setup used for this recording is no longer available\. Set up Qwen3-ASR /);
});

test('the raw text of an unknown failure can be opened where the recording says that it failed', async () => {
  const view = await open({ meeting: { ...MEETING, transcriptionStatus: 'failed', transcriptionError: 'ffmpeg failed for C:\\Users\\mina\\a.opus' } });
  const notice = view.pane.querySelector('[data-retry-notice="true"]');
  assert.match(notice.textContent, /^Transcription failed\. /);
  assert.doesNotMatch(notice.textContent, /ffmpeg/);
  assert.equal(view.pane.querySelectorAll('pre').length, 1);
  assert.equal(view.pane.querySelector('pre').textContent, 'ffmpeg failed for ~\\a.opus');
  // The status of the engines comes late: the sentence can change, and the view stands once.
  view.page.refreshCurrentMeetingAudioOnlyUI();
  assert.equal(view.pane.querySelectorAll('pre').length, 1);

  const known = await open({ meeting: { ...MEETING, transcriptionStatus: 'failed', transcriptionError: 'Cancelled by user' } });
  assert.equal(known.pane.querySelectorAll('pre').length, 0, 'the sentence already says it all');
});

test('the row of the open recording is the current one, also after another one was opened', async () => {
  const view = await open();
  const current = () => view.byId('meeting-list').querySelectorAll('.meeting-item')
    .filter((item) => item.querySelector('.meeting-info')?.getAttribute('aria-current') === 'true').map((item) => item.dataset.id);
  assert.deepEqual(current(), ['7']);
  await view.page.selectMeeting('8');
  assert.deepEqual(current(), ['8']);
});

test('the arrow keys, Home and End move between Transcript and Summary, and only the open tab is a tab stop', () => {
  const { page, byId, document, run } = loadRendererPage();
  const tabs = ['transcript', 'summary'].map((name) => {
    const tab = byId(`history-${name}-tab-btn`);
    tab.dataset.historyDetailTab = name;
    return tab;
  });
  document.querySelectorAll = (selector) => (selector === '[data-history-detail-tab]' ? tabs : []);
  page.setupHistoryDetailTabs();
  const state = () => [run('activeHistoryDetailTab'), tabs.map((tab) => tab.tabIndex), tabs.indexOf(document.activeElement)];
  assert.deepEqual(state(), ['transcript', [0, -1], -1], 'nothing takes the focus at the start');
  const press = (index, key, init) => tabs[index].fire('keydown', { key, ...init }).defaultPrevented;
  assert.equal(press(0, 'ArrowRight'), true);
  assert.deepEqual(state(), ['summary', [-1, 0], 1]);
  press(1, 'ArrowRight');
  assert.deepEqual(state(), ['transcript', [0, -1], 0]);
  press(0, 'ArrowLeft');
  assert.deepEqual(state(), ['summary', [-1, 0], 1]);
  press(1, 'Home');
  assert.deepEqual(state(), ['transcript', [0, -1], 0]);
  press(0, 'End');
  assert.deepEqual(state(), ['summary', [-1, 0], 1]);
  assert.equal(press(1, 'ArrowDown'), false);
  assert.equal(press(1, 'ArrowLeft', { altKey: true }), false, 'a shortcut stays a shortcut');
  assert.equal(run('activeHistoryDetailTab'), 'summary');
});
