'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { ROOT, extractTopLevelFunctionSource, readUtf8 } = require('./source-scan-helpers');
const summaryUiHelpers = require('../../src/renderer/summary-ui-helpers');
const engineHelpers = require('../../src/renderer/transcription-engine-helpers');

const appSource = readUtf8(path.join(ROOT, 'src/renderer/app.js')).replace(/\r\n/g, '\n');

const settle = () => new Promise((resolve) => { setImmediate(resolve); });

function createElement(tagName = 'p') {
  const attributes = new Map();
  const classes = new Set();
  return {
    tagName,
    children: [],
    dataset: {},
    style: {},
    textContent: '',
    title: '',
    disabled: false,
    className: '',
    classList: {
      add: (name) => classes.add(name),
      remove: (name) => classes.delete(name),
      contains: (name) => classes.has(name),
      toggle: (name, force) => (force ? classes.add(name) : classes.delete(name)),
    },
    setAttribute: (name, value) => attributes.set(name, String(value)),
    getAttribute: (name) => (attributes.has(name) ? attributes.get(name) : null),
    removeAttribute: (name) => attributes.delete(name),
    appendChild(child) { this.children.push(child); return child; },
    addEventListener() {},
    querySelector(selector) {
      assert.equal(selector, '[data-audio-only-notice="true"]');
      return this.children.find((child) => child.dataset.audioOnlyNotice === 'true') || null;
    },
  };
}

const audioOnly = (id) => ({
  id,
  title: `Recording ${id}`,
  transcriptionStatus: 'failed',
  transcriptionError: 'AUDIO_ONLY_NOT_TRANSCRIBED',
  language: 'en',
  transcript: '',
});

function createHarness({ meetings, parakeetStatus = null, currentMeetingId = meetings[0].id } = {}) {
  const button = createElement('button');
  const transcript = createElement('div');
  const retries = [];
  const settingsOpens = [];
  const statusProbes = [];
  const logs = [];
  const stored = new Map(meetings.map((meeting) => [meeting.id, meeting]));
  const noop = () => {};
  const context = vm.createContext({
    ...summaryUiHelpers,
    resolveTranscriptionRetryAvailability: engineHelpers.resolveTranscriptionRetryAvailability,
    buildOrdinaryRetryOptions: engineHelpers.buildOrdinaryRetryOptions,
    console,
    document: {
      getElementById: (id) => ({ 'retry-transcription-btn': button, 'meeting-transcript': transcript }[id] || null),
      createElement,
    },
    window: {
      electronAPI: {
        getMeeting: async (id) => stored.get(id),
        retryTranscription: (options) => new Promise((resolve, reject) => {
          retries.push({ options: { ...options }, resolve, reject });
        }),
        getTranscriptionEngineStatus: () => new Promise((resolve, reject) => {
          statusProbes.push({ resolve, reject });
        }),
      },
    },
    meetings: [...meetings],
    currentMeetingId,
    meetingDetailRequestEpoch: 0,
    parakeetEngineStatus: parakeetStatus,
    parakeetEngineOperation: null,
    parakeetEngineOperationError: '',
    parakeetEngineSettingsBusy: false,
    cachedDistributionMode: { isStoreBuild: false },
    audioOnlyTranscriptionsInFlight: new Set(),
    transcriptionQueueState: { jobs: [] },
    lastAppliedTranscriptionQueueSeq: 0,
    aiAddonStatusSnapshot: null,
    shouldApplyTranscriptionQueueState: () => true,
    addLog: (message) => logs.push(message),
    openSettingsAtTranscription: (options) => settingsOpens.push({ ...options }),
    buildParakeetIpcOptions: () => ({ engine: 'parakeet' }),
    clearElement: (element) => { element.children = []; },
    loadMeetingHistory: async () => { context.meetings = [...stored.values()]; },
    syncMeetingInList: noop,
    selectMeeting: async (id) => {
      context.currentMeetingId = id;
      context.applyHistoryRetryButtonState(button, context.findMeetingById(id));
      await context.refreshMeetingDetails(id);
    },
    applyTagPillView: noop,
    updateSummaryLanguageCaptions: noop,
    clearHistorySpeakers: noop,
    renderMeetingDiarizationStatus: noop,
    showSummaryMessage: noop,
    resolveEmptySummaryPlaceholderText: () => '',
    updateSummaryTagMismatchBanner: noop,
    restoreInlineTitleEditorFocus: noop,
    updateHomeAiAddonCTA: noop,
    renderTranscriptionEngineSettings: noop,
    syncActivityPacingState: noop,
    renderActivityList: noop,
  });
  for (const name of [
    'findMeetingById',
    'applyTranscriptionQueueState',
    'refreshMeetingDetails',
    'getAudioOnlyTranscriptionState',
    'refreshCurrentMeetingAudioOnlyUI',
    'applyHistoryRetryButtonState',
    'retryMeetingTranscription',
    'refreshTranscriptionEngineStatus',
  ]) {
    vm.runInContext(extractTopLevelFunctionSource(appSource, name), context);
  }
  return {
    context,
    button,
    transcript,
    retries,
    settingsOpens,
    statusProbes,
    logs,
    stored,
    notice: () => transcript.querySelector('[data-audio-only-notice="true"]')?.textContent,
    paneButtons: () => transcript.children.filter((child) => child.tagName === 'button'),
    setStatus(status) {
      context.parakeetEngineStatus = status;
      context.refreshCurrentMeetingAudioOnlyUI();
    },
  };
}

test('audio-only detail shows one button that opens Settings until Parakeet is ready, then transcribes', async () => {
  const h = createHarness({ meetings: [audioOnly('m1')], parakeetStatus: { status: 'not-installed' } });
  await h.context.refreshMeetingDetails('m1');
  assert.equal(h.button.textContent, 'Set up transcription');
  assert.equal(h.button.disabled, false);
  assert.equal(h.button.style.display, 'inline-flex');
  assert.match(h.notice(), /Click Set up transcription/);
  assert.deepEqual(h.paneButtons(), []);

  await h.context.retryMeetingTranscription();
  assert.deepEqual(h.settingsOpens, [{ focusRepair: false }]);
  assert.equal(h.retries.length, 0);

  // Installing flips the open pane in place and never queues the recording by itself.
  const noticeNode = h.transcript.children[0];
  h.setStatus({ status: 'ready' });
  assert.equal(h.button.textContent, 'Transcribe');
  assert.equal(h.button.disabled, false);
  assert.match(h.notice(), /Click Transcribe /);
  assert.equal(h.transcript.children[0], noticeNode);
  assert.equal(h.retries.length, 0);

  // Removing it flips back.
  h.setStatus({ status: 'not-installed' });
  assert.equal(h.button.textContent, 'Set up transcription');
  assert.match(h.notice(), /Click Set up transcription/);

  h.setStatus({ status: 'ready' });
  const run = h.context.retryMeetingTranscription();
  assert.deepEqual(h.retries.map((entry) => entry.options), [{ meetingId: 'm1' }]);
  assert.equal(h.settingsOpens.length, 1);
  h.stored.set('m1', { ...audioOnly('m1'), transcriptionStatus: 'completed', transcriptionError: undefined });
  h.retries[0].resolve({});
  await run;
  assert.equal(h.button.style.display, 'none');
  assert.equal(h.button.getAttribute('aria-busy'), null);
});

test('a click uses the current Parakeet state, not the label drawn earlier', async () => {
  const h = createHarness({ meetings: [audioOnly('m1')], parakeetStatus: { status: 'ready' } });
  await h.context.refreshMeetingDetails('m1');
  assert.equal(h.button.textContent, 'Transcribe');

  h.context.parakeetEngineStatus = { status: 'repair-required', installed: true };
  await h.context.retryMeetingTranscription();
  assert.deepEqual(h.settingsOpens, [{ focusRepair: true }]);
  assert.equal(h.retries.length, 0);

  h.context.parakeetEngineStatus = { status: 'ready' };
  h.context.parakeetEngineOperation = 'remove';
  await h.context.retryMeetingTranscription();
  assert.equal(h.settingsOpens.length, 2);
  assert.equal(h.retries.length, 0);
});

test('an unchecked Parakeet status waits for its check, and a failed check still offers setup', async () => {
  const h = createHarness({ meetings: [audioOnly('m1')] });
  await h.context.refreshMeetingDetails('m1');
  assert.equal(h.button.textContent, 'Transcribe');
  assert.equal(h.button.disabled, true);
  assert.match(h.notice(), /Checking whether/);
  await h.context.retryMeetingTranscription();
  assert.equal(h.retries.length + h.settingsOpens.length, 0);

  h.statusProbes[0].reject(new Error('probe failed'));
  await settle();
  assert.equal(h.button.textContent, 'Set up transcription');
  assert.equal(h.button.disabled, false);

  // Reopening checks again after a failure, and a newer answer wins over that check.
  await h.context.refreshMeetingDetails('m1');
  assert.equal(h.statusProbes.length, 2);
  h.setStatus({ status: 'ready' });
  h.statusProbes[1].resolve({ status: 'not-installed' });
  await settle();
  assert.equal(h.button.textContent, 'Transcribe');
  assert.equal(h.button.disabled, false);
});

test('a Settings status check updates the open audio-only recording when it starts and settles', async () => {
  const h = createHarness({ meetings: [audioOnly('m1')], parakeetStatus: { status: 'not-installed' } });
  await h.context.refreshMeetingDetails('m1');
  const check = h.context.refreshTranscriptionEngineStatus();
  await settle();
  assert.equal(h.button.disabled, true);
  h.statusProbes[0].resolve({ status: 'ready' });
  await check;
  assert.equal(h.button.textContent, 'Transcribe');
  assert.equal(h.button.disabled, false);
});

test('a running audio-only transcription keeps its busy state on its own recording only', async () => {
  const ordinary = { ...audioOnly('m3'), transcriptionError: 'boom' };
  const h = createHarness({
    meetings: [audioOnly('m1'), audioOnly('m2'), ordinary],
    parakeetStatus: { status: 'ready' },
  });
  await h.context.refreshMeetingDetails('m1');
  const run = h.context.retryMeetingTranscription();
  const assertRunning = () => {
    assert.equal(h.button.textContent, 'Transcribing...');
    assert.equal(h.button.disabled, true);
    assert.equal(h.button.getAttribute('aria-busy'), 'true');
  };
  assertRunning();
  assert.match(h.notice(), /in progress/);

  // A Parakeet status refresh must not re-enable it, and a second click must not queue twice.
  h.setStatus({ status: 'ready' });
  assertRunning();
  await h.context.retryMeetingTranscription();
  assert.equal(h.retries.length, 1);

  for (const [id, label] of [['m2', 'Transcribe'], ['m3', 'Retry transcription']]) {
    await h.context.selectMeeting(id);
    assert.equal(h.button.textContent, label);
    assert.equal(h.button.disabled, false);
    assert.equal(h.button.getAttribute('aria-busy'), null);
  }

  // Main has staged the job as pending by the time the user comes back.
  h.stored.set('m1', { ...audioOnly('m1'), transcriptionStatus: 'pending', transcriptionError: undefined });
  await h.context.selectMeeting('m1');
  assertRunning();

  h.stored.set('m1', { ...audioOnly('m1'), transcriptionError: 'PARAKEET_RUNTIME_INVALID' });
  h.retries[0].reject(new Error('runtime failed'));
  await run;
  assert.equal(h.button.textContent, 'Retry transcription');
  assert.equal(h.button.disabled, false);
  assert.equal(h.button.getAttribute('aria-busy'), null);
  assert.equal(h.notice(), undefined);
});

test('a rejected audio-only transcription returns to Transcribe', async () => {
  const h = createHarness({ meetings: [audioOnly('m1')], parakeetStatus: { status: 'ready' } });
  await h.context.refreshMeetingDetails('m1');
  const run = h.context.retryMeetingTranscription();
  h.retries[0].reject(new Error('refused'));
  await run;
  assert.equal(h.button.textContent, 'Transcribe');
  assert.equal(h.button.disabled, false);
  assert.match(h.notice(), /Click Transcribe /);
});

test('a job started from Activity also marks the open audio-only recording as transcribing', async () => {
  const h = createHarness({ meetings: [audioOnly('m1')], parakeetStatus: { status: 'ready' } });
  await h.context.refreshMeetingDetails('m1');
  h.context.applyTranscriptionQueueState({ seq: 1, jobs: [{ meetingId: 'other', status: 'active' }] });
  assert.equal(h.button.textContent, 'Transcribe');
  assert.equal(h.button.disabled, false);
  h.context.applyTranscriptionQueueState({ seq: 2, jobs: [{ meetingId: 'm1', status: 'queued' }] });
  assert.equal(h.button.textContent, 'Transcribing...');
  assert.equal(h.button.disabled, true);
});

test('audio-only with a language Parakeet cannot transcribe keeps its reason when Parakeet changes', async () => {
  const h = createHarness({ meetings: [{ ...audioOnly('m1'), language: 'zh' }], parakeetStatus: { status: 'not-installed' } });
  await h.context.refreshMeetingDetails('m1');
  assert.equal(h.button.style.display, 'none');
  assert.match(h.notice(), /^Transcription unavailable\./);
  h.setStatus({ status: 'ready' });
  assert.equal(h.button.style.display, 'none');
  assert.match(h.notice(), /^Transcription unavailable\./);
});

test('other failed recordings, including saved Whisper requests, retry whatever the Parakeet state', async () => {
  for (const meeting of [
    { ...audioOnly('m1'), transcriptionError: 'boom' },
    { ...audioOnly('m1'), transcriptionError: 'WHISPER_RETIRED', transcriptionRequest: { engine: 'whisper', language: 'de' } },
  ]) {
    const h = createHarness({ meetings: [meeting], parakeetStatus: { status: 'not-installed' } });
    await h.context.refreshMeetingDetails('m1');
    assert.equal(h.button.textContent, 'Retry transcription');
    assert.equal(h.button.title, '');
    assert.equal(h.button.disabled, false);
    assert.equal(h.button.classList.contains('btn-primary'), false);

    const run = h.context.retryMeetingTranscription();
    assert.equal(h.button.textContent, 'Retrying...');
    assert.equal(h.button.disabled, true);
    assert.deepEqual(h.retries.map((entry) => entry.options), [{ meetingId: 'm1' }]);
    h.retries[0].reject(new Error('still failing'));
    await run;
    assert.equal(h.button.textContent, 'Retry transcription');
    assert.equal(h.button.disabled, false);
    assert.equal(h.settingsOpens.length, 0);
  }
});

test('the separate audio-only setup button is gone', () => {
  const styles = readUtf8(path.join(ROOT, 'src/renderer/styles.css'));
  assert.doesNotMatch(appSource + styles, /audio-only-setup-parakeet-btn|Set up Parakeet in Settings/);
});
