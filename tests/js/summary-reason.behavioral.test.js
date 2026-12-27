'use strict';

/** A summary that cannot be made or saved says why in plain words. The raw text is in the log and behind Details. */

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadRendererPage, settle } = require('./renderer-page-helpers');

const PREFIX = 'Couldn’t create the summary. Your transcript is unchanged.';
const GENERAL = `${PREFIX} Try again.`;
const fromMain = (text) => new Error(`Error invoking remote method 'generate-summary': Error: ${text}`);
const PYTHON = 'Traceback (most recent call last):\n  File "C:\\Users\\Robin\\AvaNevis\\backend\\summaries\\generate.py", line 9\nRuntimeError: boom';
const SHOWN_PYTHON = 'Traceback (most recent call last):\n  File "~\\AvaNevis\\backend\\summaries\\generate.py", line 9\nRuntimeError: boom';

/** The recording 1 is open and its summary tab can be asked for a summary. */
function open({ saved = '', generate = async () => ({}), status, getMeeting, meetings = [{ id: '1', title: 'First' }, { id: '2', title: 'Second' }], onProgress = null } = {}) {
  const said = { toasts: [], log: [] };
  let progressListener = null;
  const ready = {
    summaryLibrary: null,
    features: { summary: { setupComplete: true, status: 'ready', languagePolicy: { languages: ['en'], names: { en: 'English' } } } },
  };
  const { page, byId, set } = loadRendererPage({
    globals: { Event },
    electronAPI: {
      onSummaryProgress(fn) { progressListener = fn; return () => {}; },
      getAiAddonStatus: status || (async () => ready),
      getMeeting: getMeeting || (async () => ({ id: '1', transcript: 'Hello.', summary: saved })),
      generateSummary: async () => generate({ page, emitProgress: (event) => progressListener?.(event) }),
    },
  });
  page.showAppToast = (message, variant, _time, more) => { said.toasts.push([variant, message, more?.details || '']); return () => {}; };
  page.addLog = (message) => { said.log.push(message); };
  page.hashSummaryTranscript = async () => 'sha256:0';
  page.prepareRecordingSummary = async () => ({ summaryLanguage: 'en', summaryLanguageSource: 'chosen', template: 'other' });
  page.document.dispatchEvent = () => {};
  page.setMeetingAudioSource = () => {};
  page.refreshMeetingDetails = async () => {};
  page.setupSummaryEvents();
  set({ currentMeetingId: '1', meetings });
  if (onProgress) onProgress((event) => progressListener?.(event));
  const panel = () => byId('meeting-summary');
  return {
    page, byId, set, said,
    async generate() { await page.generateSummaryForMeeting('1'); await settle(); },
    sentence: () => panel().querySelector('.placeholder')?.textContent,
    notice: () => panel().querySelector('.summary-setup-notice')?.textContent ?? null,
    details: () => panel().querySelector('.error-details-text')?.textContent ?? null,
  };
}

test('an unknown failure says that the transcript is unchanged, and keeps the raw text behind Details', async () => {
  const view = open({ generate: () => { throw fromMain(PYTHON); } });
  await view.generate();
  assert.equal(view.sentence(), GENERAL);
  assert.equal(view.details(), SHOWN_PYTHON);
  assert.ok(view.said.log.includes(`${GENERAL} (${SHOWN_PYTHON})`));
});

test('a full disk, a denied file and a missing file have their sentence', async () => {
  for (const [raw, rest] of [
    ['[Errno 28] No space left on device', 'The disk is full. Free some space, then try again.'],
    ["[WinError 32] in use: 'a'", 'A file could not be opened. Close other programs that may use it, then try again.'],
    ["ENOENT: no such file or directory, open 'a'", 'A file that the summary needs was not found. Repair this model in Settings > AI Add-ons, then try again.'],
  ]) {
    const view = open({ generate: () => { throw fromMain(raw); } });
    await view.generate();
    assert.deepEqual([view.sentence(), view.details()], [`${PREFIX} ${rest}`, raw]);
  }
});

test('what main refuses in plain words stays in those words', async () => {
  const refusal = 'No speech was found in this recording, so there is nothing to summarize.';
  const view = open({ generate: () => { throw fromMain(refusal); } });
  await view.generate();
  assert.deepEqual([view.sentence(), view.details()], [`${PREFIX} ${refusal}`, null]);
});

test('a refusal that the transcript changed keeps its own words without calling the transcript unchanged', async () => {
  for (const refusal of [
    'The transcript changed. Open Prepare summary and try again.',
    'The transcript changed, or the summary didn’t match your choices. Open Prepare summary and try again.',
  ]) {
    const view = open({ generate: () => { throw fromMain(refusal); } });
    await view.generate();
    assert.deepEqual([view.sentence(), view.details()], [`Couldn’t create the summary. ${refusal}`, null]);
  }
});

test('with a saved summary on the screen the reason is a message with the raw text behind Details', async () => {
  const view = open({ saved: 'Two decisions.', generate: () => { throw fromMain(PYTHON); } });
  await view.generate();
  assert.deepEqual(view.said.toasts, [['error', GENERAL, SHOWN_PYTHON]]);
});

test('a summary that is not started because the setup cannot be read says so', async () => {
  const view = open({ status: async () => { throw new Error("Error invoking remote method 'get-ai-addon-status': Error: boom"); } });
  await view.generate();
  assert.deepEqual(view.said.toasts, [['error', 'The summary was not started. Try again.', 'boom']]);
});

test('a summary that was made but cannot be read again is not reported as failed', async () => {
  for (const readableLater of [true, false]) {
    let made = false;
    let failures = 0;
    const view = open({
      generate: () => { made = true; return { meeting: { id: '1' } }; },
      getMeeting: async () => {
        if (made && (!readableLater || failures === 0)) { failures += 1; throw new Error('EIO: read'); }
        return { id: '1', transcript: 'Hello.', summary: made ? 'The new summary.' : '' };
      },
    });
    await view.generate();
    const sentence = 'The summary was created, but it could not be shown. Open the recording again.';
    assert.deepEqual(view.said.toasts, [['error', sentence, 'EIO: read']]);
    if (readableLater) assert.match(view.byId('meeting-summary').textContent, /The new summary/);
    else assert.equal(view.sentence(), sentence);
    assert.equal(view.said.log.includes('Summary generated!'), false);
  }
});

test('a summary that was made but comes back empty is not shown as never made', async () => {
  for (const readableLater of [true, false]) {
    let made = false;
    let reads = 0;
    const view = open({
      generate: () => { made = true; return { meeting: { id: '1' } }; },
      getMeeting: async () => {
        reads += made ? 1 : 0;
        return { id: '1', transcript: 'Hello.', summary: made && readableLater && reads > 1 ? 'The new summary.' : ' \n', ai: { summary: { markdownPath: 'x.summary.md' } } };
      },
    });
    await view.generate();
    const sentence = 'The summary was created, but it could not be shown. Open the recording again.';
    assert.deepEqual(view.said.toasts, [['error', sentence, 'The summary file could not be read.']]);
    if (readableLater) assert.match(view.byId('meeting-summary').textContent, /The new summary/);
    else assert.equal(view.sentence(), sentence);
    assert.equal(view.said.log.includes('Summary generated!'), false);
  }
});

test('a Save whose stored summary is empty says so', async () => {
  const view = open();
  await view.page.saveMeetingSummaryToFile();
  assert.deepEqual(view.said.toasts, [['error', 'The saved summary could not be read. Copy it instead.', '']]);
});

test('a Save that cannot read the recording says that the summary was not saved', async () => {
  const view = open({ getMeeting: async () => { throw new Error("Error invoking remote method 'get-meeting': Error: boom"); } });
  await view.page.saveMeetingSummaryToFile();
  assert.deepEqual(view.said.toasts, [['error', 'The summary could not be saved. Try again, or copy it instead.', 'boom']]);
});

test('a coded summary failure with a saved summary shows only the notice and no toast', async () => {
  const view = open({
    saved: 'Original summary.',
    generate: ({ emitProgress }) => {
      emitProgress({ meetingId: '1', phase: 'error', errorCode: 'SUMMARY_SERVER_ERROR' });
      throw fromMain('Server error');
    },
  });
  await view.generate();
  assert.equal(view.notice(), 'The summary model stopped with an error. Try again.');
  assert.deepEqual(view.said.toasts, []);
});

test('a failed summary after opening another recording or another view shows one toast naming the recording', async () => {
  const otherRecording = open({
    generate: async ({ page, emitProgress }) => {
      await page.selectMeeting('2');
      page.showSummaryMessage('Recording two');
      emitProgress({ meetingId: '1', phase: 'error', errorCode: 'SUMMARY_SERVER_ERROR' });
      throw fromMain('Server error');
    },
  });
  await otherRecording.generate();
  assert.equal(otherRecording.sentence(), 'Recording two');
  assert.deepEqual(otherRecording.said.toasts, [[
    'error',
    'Couldn’t create the summary for “First”. The summary model stopped with an error. Try again.',
    '',
  ]]);

  const otherView = open({
    saved: 'Original summary.',
    generate: ({ emitProgress }) => {
      otherView.byId('history-tab').classList.remove('active');
      emitProgress({ meetingId: '1', phase: 'error', errorCode: 'SUMMARY_SERVER_ERROR' });
      throw fromMain('Server error');
    },
  });
  otherView.byId('history-tab').classList.add('active');
  await otherView.generate();
  assert.deepEqual(otherView.said.toasts, [[
    'error',
    'Couldn’t create the summary for “First”. The summary model stopped with an error. Try again.',
    '',
  ]]);

  const untitled = open({
    meetings: [{ id: '1', title: '' }, { id: '2', title: 'Second' }],
    generate: async ({ page }) => {
      await page.selectMeeting('2');
      throw fromMain(PYTHON);
    },
  });
  await untitled.generate();
  assert.deepEqual(untitled.said.toasts, [['error', GENERAL, SHOWN_PYTHON]]);
});
