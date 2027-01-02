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
  assert.match(view.error(), /^"Budget review" could not be renamed\. The list of recordings could not be saved\. .*Close any program using it, then try again\.$/);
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

test('while one title is saved, another recording can be renamed, and each answer stays with its own', async () => {
  const answers = {};
  const calls = [];
  const view = await editing(async () => {}, { updateMeeting: (id, updates) => new Promise((resolve) => { calls.push([id, updates.title]); answers[id] = resolve; }) });
  const heading = () => view.byId('meeting-title').textContent;
  view.input.value = 'Budget 2027';
  view.form.fire('submit');
  view.form.fire('submit'); // The same title is sent once.
  await view.page.selectMeeting('8');
  view.edit();
  view.input.value = 'Other 2027';
  view.form.fire('submit');
  await settle();
  assert.deepEqual(calls, [['7', 'Budget 2027'], ['8', 'Other 2027']]);
  answers['7']({ id: '7', title: 'Budget 2027' });
  await settle();
  assert.deepEqual([heading(), view.isOpen()], ['Other', true], 'the answer for 7 touches neither the title nor the editor of 8');
  view.form.fire('submit');
  await settle();
  assert.equal(calls.length, 2, 'the save of 8 still runs');
  answers['8']({ id: '8', title: 'Other 2027' });
  await settle();
  assert.deepEqual([heading(), view.isOpen()], ['Other 2027', false]);
  assert.deepEqual(plain(view.run('meetings')).map(({ title }) => title), ['Budget 2027', 'Other 2027']);
});

test('a title cannot be changed again while it is saved, also when another recording is renamed meanwhile', async () => {
  const answers = {};
  const calls = [];
  const view = await editing(async () => {}, { updateMeeting: (id, updates) => new Promise((resolve, reject) => { calls.push([id, updates.title]); answers[id] = { resolve, reject }; }) });
  const select = async (id) => { await view.page.selectMeeting(id); view.edit(); };
  assert.equal(Boolean(view.input.readOnly), false);
  view.input.value = 'Budget 2027';
  view.form.fire('submit');
  assert.equal(view.input.readOnly, true);
  await select('8');
  assert.equal(view.input.readOnly, false);
  view.input.value = 'Other 2027';
  view.form.fire('submit');
  await select('7');
  assert.equal(view.input.readOnly, true, 'its own save still runs');
  view.input.value = 'Budget 2028';
  view.form.fire('submit');
  await settle();
  assert.deepEqual(calls, [['7', 'Budget 2027'], ['8', 'Other 2027']]);
  answers['8'].resolve({ id: '8', title: 'Other 2027' });
  await settle();
  assert.equal(view.input.readOnly, true);
  answers['7'].reject(new Error('locked'));
  await settle(); await settle();
  assert.equal(view.input.readOnly, false, 'after a failure it can be changed');
});

test('an empty title is not sent, and the old one stays', async () => {
  const view = await editing(async () => ({ id: '7', title: '' }));
  view.input.value = '   ';
  await view.save();
  assert.deepEqual([view.calls, view.isOpen(), view.byId('meeting-title').textContent], [[], false, 'Budget review']);
});

test('a rename of a recording that is gone closes the editor and reads History again', async () => {
  const view = await editing(async () => { throw new Error('Meeting not found: 7'); });
  let loads = 0;
  view.page.loadMeetingHistory = async () => { loads += 1; };
  view.input.value = 'Budget 2027';
  await view.save();
  assert.equal(view.error(), '"Budget review" could not be renamed. It is no longer in Library.');
  assert.deepEqual([view.isOpen(), loads], [false, 1]);
});

test('a failed delete in History names the recording and keeps the raw text for Details', async () => {
  const view = await open({ deleteMeeting: async () => { throw new Error('EBUSY: resource busy, C:\\Users\\mina\\a.opus'); } });
  view.page.showQuestionDialog = async () => 'delete';
  await view.page.deleteMeetingHandler('7');
  assert.deepEqual(view.systemDialogs, []);
  assert.equal(view.error(), '"Budget review" could not be deleted. One of its files is open in another program. Close that program, then try again.');
  assert.equal(view.raw(), 'EBUSY: resource busy, ~\\a.opus');
  assert.doesNotMatch(view.logs.join(), /mina/);

  const gone = await open({ deleteMeeting: async () => { gone.stored.delete('8'); throw new Error('Meeting not found: 8'); } });
  gone.page.showQuestionDialog = async () => 'delete';
  await gone.page.deleteMeetingHandler('8');
  assert.equal(gone.error(), 'Deleting "Other" did not finish, and it is no longer in Library. Look for it in Recently Deleted.');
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

test('a failed copy of the summary is an error of the page and not a system dialog', async () => {
  const view = await open({ meeting: { ...MEETING, summary: 'Two decisions.' } });
  view.page.navigator.clipboard.writeText = async () => { throw new Error('Document is not focused.'); };
  view.page.copyMeetingSummary();
  await settle();
  assert.deepEqual(view.systemDialogs, []);
  assert.equal(view.error(), 'The summary could not be copied. Try again, or save it as a file.');
  assert.equal(view.raw(), 'Document is not focused.');
  assert.equal(view.logs.at(-1), 'The summary could not be copied. Try again, or save it as a file. (Document is not focused.)');
});

test('a summary that cannot be saved says why in an error of the page, and keeps a refusal that names the next step', async () => {
  let reason = 'EIO: i/o error, write C:\\Users\\mina\\Summary.md';
  const view = await open({
    meeting: { ...MEETING, summary: 'Two decisions.' },
    saveTranscriptAs: async () => { throw new Error(`Error invoking remote method 'save-transcript-as': Error: ${reason}`); },
  });
  await view.page.saveMeetingSummaryToFile();
  assert.deepEqual(view.systemDialogs, []);
  assert.equal(view.error(), 'The summary could not be saved. Try again, or copy it instead.');
  assert.equal(view.raw(), 'EIO: i/o error, write ~\\Summary.md');
  assert.doesNotMatch(view.logs.join(), /mina|remote method/);

  reason = 'AvaNevis keeps its own data in that folder. Choose another folder.';
  await view.page.saveMeetingSummaryToFile();
  assert.deepEqual([view.error(), view.raw(), view.systemDialogs], [reason, null, []]);
});

/** A Retry transcription in History that main ends with `text`. With `code`, main had saved the attempt and why it failed. */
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
  assert.match(view.error(), /^Couldn’t transcribe this recording\. Couldn’t use the NVIDIA card\. /);
  assert.equal(view.raw(), gpu, 'Details and the log keep the words of main');
  assert.equal(view.logs.at(-1), `Transcription failed: ${gpu}`);
  await view.page.selectMeeting('7');
  assert.equal(view.error().replace('Couldn’t transcribe this recording.', 'Couldn’t transcribe.'), view.pane.querySelector('[data-retry-notice="true"]').textContent, 'the error and the pane say the same');

  // A refusal comes before anything is saved, and its text is all there is.
  await view.run('Set up Parakeet v3 in Settings > Transcription first.');
  assert.equal(view.error(), 'Couldn’t transcribe this recording. Set up Parakeet v3 in Settings > Transcription first.');
  await view.run('spawn C:\\Users\\mina\\ffmpeg.exe ENOENT');
  assert.match(view.error(), /^Couldn’t transcribe this recording\. /);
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
  assert.match(view.error(), /^Couldn’t transcribe "Budget review"\. /, 'another recording is open by now');
});

test('on a Mac neither the error nor the recording speaks of an NVIDIA GPU or a CPU option', async () => {
  const view = await retrying();
  view.page.navigator.platform = 'MacIntel';
  await view.run('PARAKEET_GPU_UNAVAILABLE', 'PARAKEET_GPU_UNAVAILABLE');
  const expected = 'Couldn’t transcribe this recording. Couldn’t use this Mac’s graphics. Restart AvaNevis, then retry.';
  assert.equal(view.error(), expected);
  await view.page.selectMeeting('7');
  assert.equal(view.pane.querySelector('[data-retry-notice="true"]').textContent, expected.replace('this recording', '').replace(' .', '.'));
});

test('what the engine printed gives way to the code that main saved with the recording', async () => {
  const view = await retrying();
  await view.run('ggml_abort: not enough space in the buffer', 'QWEN3_ASR_PROCESS_FAILED');
  assert.match(view.error(), /^Couldn’t transcribe this recording\. Transcription stopped early\. Close other apps to free memory, /);
  assert.equal(view.raw(), 'ggml_abort: not enough space in the buffer');
  // The same text can stand for more than one code.
  await view.run(thrownText('PARAKEET_SELECTION_UNAVAILABLE', 'runtime or model'), 'PARAKEET_ARTIFACT_INVALID');
  assert.match(view.error(), /^Couldn’t transcribe this recording\. Speech files are missing or damaged\. Repair them /);
});

test('the reason of an earlier attempt is never given for a refusal that saved nothing', async () => {
  const view = await retrying({ transcriptionError: 'PARAKEET_GPU_UNAVAILABLE' });
  await view.run('Audio file was not found.');
  assert.match(view.error(), /^Couldn’t transcribe this recording\. Audio file not found\./);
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
  assert.match(view.error(), /^Couldn’t transcribe this recording\. The saved speech setup is gone\. Set it up /);
});

test('the raw text of an unknown failure can be opened where the recording says that it failed', async () => {
  const view = await open({ meeting: { ...MEETING, transcriptionStatus: 'failed', transcriptionError: 'ffmpeg failed for C:\\Users\\mina\\a.opus' } });
  const notice = view.pane.querySelector('[data-retry-notice="true"]');
  assert.match(notice.textContent, /^Couldn’t transcribe\. Retry the transcription\. /);
  assert.doesNotMatch(notice.textContent, /ffmpeg/);
  assert.equal(view.pane.querySelectorAll('pre').length, 1);
  assert.equal(view.pane.querySelector('pre').textContent, 'ffmpeg failed for ~\\a.opus');
  // The status of the engines comes late: the sentence can change, and the view stands once.
  view.page.refreshCurrentMeetingAudioOnlyUI();
  assert.equal(view.pane.querySelectorAll('pre').length, 1);

  const known = await open({ meeting: { ...MEETING, transcriptionStatus: 'failed', transcriptionError: 'Cancelled by user' } });
  assert.equal(known.pane.querySelectorAll('pre').length, 0, 'the sentence already says it all');
});

/** A recording that failed again and kept the transcript from before. */
const KEPT = {
  ...MEETING, transcriptionStatus: 'failed', transcriptionError: 'ffmpeg failed', transcriptionRequest: { engine: 'parakeet', language: 'en' },
  transcript: '**[00:10 - 00:20]** **Speaker 1:**\nFirst.\n\n**[00:20 - 00:30]** **Speaker 1:**\nSecond.\n',
};
// The parts of the block about a transcription: over a kept transcript in the box with Retry, else in the place of the text.
const parts = (place) => place.children.filter((child) => child.className === 'transcript-state')
  .flatMap((child) => child.children.map((part) => part.className.split(' ')[0]));

test('why a Retry transcription failed stands above the transcript that was kept', async () => {
  const view = await open({ meeting: KEPT });
  const box = view.byId('transcript-retry');
  const segments = () => view.pane.children.map((child) => child.className);
  const segment = 'history-transcript-segment';
  assert.deepEqual([parts(box), segments()], [['transcript-state-title', 'placeholder', 'error-details'], [segment, segment]]);
  assert.deepEqual([box.classList.contains('is-kept'), box.classList.contains('is-error')], [true, true]);

  // The page writes the sentence again when a status or a new failure comes, in the same place.
  view.run("meetings[0].transcriptionError = 'PARAKEET_NOT_INSTALLED'");
  view.page.refreshCurrentMeetingAudioOnlyUI();
  assert.match(box.textContent, /^The new transcription failedSpeech files aren’t set up yet/);
  assert.equal(box.querySelector('pre').textContent, 'PARAKEET_NOT_INSTALLED');
  assert.deepEqual([parts(box), segments()], [['transcript-state-title', 'placeholder', 'error-details'], [segment, segment]]);
  view.run("meetings[0].transcriptionError = 'Cancelled by user'");
  view.page.refreshCurrentMeetingAudioOnlyUI();
  assert.deepEqual([parts(box), box.classList.contains('is-error')], [['transcript-state-title', 'placeholder'], false]);
  // Reading the recording again does not say it twice.
  await view.page.refreshMeetingDetails('7');
  assert.deepEqual([parts(box), segments()], [['transcript-state-title', 'placeholder', 'error-details'], [segment, segment]]);

  const without = await open({ meeting: { ...KEPT, transcript: '' } });
  assert.deepEqual([parts(without.pane), without.pane.children.length], [['placeholder', 'error-details'], 1], 'without a transcript there is nothing else');
  assert.deepEqual(parts(without.byId('transcript-retry')), []);
});

test('a citation and the followed segment are found under the line that stands above them while a transcription runs', async () => {
  const view = await open({ meeting: KEPT });
  view.run("panelTranscriptions.add('7')");
  view.page.refreshCurrentMeetingAudioOnlyUI();
  const segments = view.pane.querySelectorAll('.history-transcript-segment');
  const jumps = [];
  // Every place follows from what stands before it in the pane: the line and its Cancel take 120 px together, a segment 100 px.
  const heightOf = (node) => (segments.includes(node) ? 100 : 120);
  const topOf = (node) => view.pane.children.slice(0, view.pane.children.indexOf(node)).reduce((sum, before) => sum + heightOf(before), 0);
  const scrolls = [];
  Object.assign(view.pane, {
    clientHeight: 90, scrollHeight: 320, scrollTop: 0, getBoundingClientRect: () => ({ top: 0, bottom: 90, height: 90 }),
    scrollTo: ({ top }) => { scrolls.push(top); },
  });
  segments.forEach((node, index) => Object.assign(node, {
    getBoundingClientRect: () => ({ top: topOf(node), bottom: topOf(node) + 100, height: 100 }), scrollIntoView: () => jumps.push(index),
  }));
  view.page.highlightTranscriptSegmentAtTime(22);
  assert.deepEqual([jumps, segments[1].classList.contains('is-citation-highlight')], [[1], true]);
  view.page.scrollTranscriptTo(view.pane, segments[0], () => true);
  assert.deepEqual(scrolls, [90], 'the first segment starts at 120 px and lands a third down the box of 90 px');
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
