'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const vm = require('node:vm');
const { extractTopLevelFunctionSource } = require('./source-scan-helpers');
const { hideLinks } = require('./fake-element-links');
const { readAppSource } = require('./renderer-source-helpers');
const summaryUiHelpers = require('../../src/renderer/summary-ui-helpers');
const engineHelpers = require('../../src/renderer/transcription-engine-helpers');
const retryHelpers = require('../../src/renderer/transcription-retry-helpers');
const transcriptionErrorHelpers = require('../../src/renderer/transcription-error-helpers');
const errorMessageHelpers = require('../../src/renderer/error-message-helpers');
const { resolveParakeetRecordStatus } = require('../../src/renderer/record-banner-helpers');

const appSource = readAppSource();

const settle = () => new Promise((resolve) => { setImmediate(resolve); });

function createElement(tagName = 'p') {
  const attributes = new Map();
  const classes = new Set();
  return hideLinks({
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
    appendChild(child) { this.children.push(child); child.parentElement = this; return child; },
    insertBefore(child, before) {
      this.children.splice(before ? this.children.indexOf(before) : this.children.length, 0, child);
      child.parentElement = this;
      return child;
    },
    remove() { this.parentElement.children = this.parentElement.children.filter((child) => child !== this); },
    get firstElementChild() { return this.children[0] || null; },
    contains: () => false,
    addEventListener() {},
  });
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
  const note = createElement('p');
  // The sentence in the place of the transcript, and the line under it.
  const box = () => transcript.children.find((child) => child.dataset.transcriptState !== undefined);
  const retries = [];
  const settingsOpens = [];
  const statusProbes = [];
  const logs = [];
  const stored = new Map(meetings.map((meeting) => [meeting.id, meeting]));
  const noop = () => {};
  const transcriptActions = Object.fromEntries(
    ['ask-meeting-in-chat-btn', 'copy-transcript-btn', 'save-meeting-transcript-btn']
      .map((id) => [id, Object.assign(createElement('button'), { id, title: id })]),
  );
  const context = vm.createContext({
    ...summaryUiHelpers,
    ...retryHelpers,
    resolveParakeetRecordStatus,
    ENGINE_PARAKEET: 'parakeet',
    ENGINE_QWEN3_ASR: 'qwen3-asr',
    ENGINE_TINYASR: 'tinyasr',
    getRecordLanguage: () => 'auto',
    getLanguagePreferences: () => ({ activeEngine: 'parakeet' }),
    getTranscriptionLanguageLabel: engineHelpers.getTranscriptionLanguageLabel,
    tinyAsrEngineStatus: null,
    tinyAsrOperations: new Map(),
    // As for a model that cannot be set up here. The window itself is in transcription-retry-page.behavioral.test.js.
    offersRetryModel: () => false,
    resolveTranscriptionResumeAvailability: engineHelpers.resolveTranscriptionResumeAvailability,
    buildOrdinaryRetryOptions: engineHelpers.buildOrdinaryRetryOptions,
    console,
    document: {
      getElementById: (id) => ({ 'retry-transcription-btn': button, 'meeting-transcript': transcript, 'retry-engine-note': note, ...transcriptActions }[id] || null),
      createElement,
    },
    createErrorDetails: () => null,
    showAppToast: noop,
    window: {
      transcriptionErrorHelpers,
      errorMessageHelpers,
      transcriptHeaderHelpers: require('../../src/renderer/transcript-header-helpers'),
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
    currentMeetingTranscriptGate: null,
    parakeetEngineStatus: parakeetStatus,
    parakeetEngineOperation: null,
    parakeetEngineOperationError: '',
    parakeetEngineSettingsBusy: false,
    transcriptionEnginePreferences: { activeEngine: 'parakeet' },
    qwenEngineStatus: null,
    qwenEngineOperation: null,
    qwenEngineOperationModelId: '',
    askedProcessorMoves: new Map(),
    qwenEngineSettingsBusy: false,
    refreshQwen3AsrEngineStatus: async () => {
      context.qwenEngineStatus = { status: 'not-installed', supported: true, models: [] };
    },
    downloadsIndicatorState: { entries: {} },
    cachedDistributionMode: { isStoreBuild: false },
    audioOnlyTranscriptionsInFlight: new Set(),
    panelTranscriptions: new Set(),
    retriesAwaitingAnswer: new Set(),
    checkingRetryMeetingIds: new Set(),
    heldTranscriptId: null,
    activityActionBusyMeetingId: null,
    recordingState: 'idle',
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
    updateSummaryFacts: noop,
    clearHistorySpeakers: noop,
    historySpeakers: null,
    renderMeetingDiarizationStatus: noop,
    showSummaryMessage: noop,
    resolveEmptySummaryPlaceholderText: () => '',
    updateSummaryTagMismatchBanner: noop,
    restoreInlineTitleEditorFocus: noop,
    updateHomeAiAddonCTA: noop,
    updateSummaryGenerationButtons: noop,
    refreshCurrentMeetingEmptySummaryPlaceholder: noop,
    renderTranscriptionEngineSettings: noop,
    syncActivityPacingState: noop,
    renderActivityList: noop, refreshMeetingRows: noop,
  });
  for (const name of [
    'findMeetingById',
    'getRetryNotice',
    'getMissingTranscriptLine',
    'isCapturing',
    'showFinishedTranscription',
    'isTranscriptionRunning',
    'keepTranscriptFocus',
    'paintTranscriptPlace',
    'createTranscriptState',
    'clearTranscriptPlace',
    'drawMeetingDetails',
    'drawUnreadableMeeting',
    'reportFailedTranscription',
    'logFailedTranscription',
    'retryTranscriptionAskingFirst',
    'applyTranscriptionQueueState',
    'refreshMeetingDetails',
    'getUntrackedParakeetSetup',
    'getParakeetOperation',
    'getParakeetRecordStatus',
    'getAudioOnlyTexts',
    'getTranscriptionRetryContext',
    'getMeetingRetry',
    'checkRetryEngines',
    'checkParakeetForRetry',
    'getAudioOnlyTranscriptionState',
    'updateTranscriptActions',
    'refreshCurrentMeetingAudioOnlyUI',
    'applyHistoryRetryButtonState',
    'getShownAttemptId', 'retryMeetingTranscription', 'runMeetingTranscription',
    'refreshTranscriptionEngineStatus',
  ]) {
    vm.runInContext(extractTopLevelFunctionSource(appSource, name), context);
  }
  return {
    context,
    button,
    transcript,
    transcriptActions,
    retries,
    settingsOpens,
    statusProbes,
    logs,
    stored,
    notice: () => [box()?.children[0].textContent, note.hidden ? '' : note.textContent].filter(Boolean).join(' ') || undefined,
    paneButtons: () => (box()?.children || []).filter((child) => child.tagName === 'button'),
    setStatus(status) {
      context.parakeetEngineStatus = status;
      context.refreshCurrentMeetingAudioOnlyUI();
    },
  };
}

test('audio-only detail shows one button that leads to the set-up until Parakeet is ready, then transcribes', async () => {
  const h = createHarness({ meetings: [audioOnly('m1')], parakeetStatus: { status: 'not-installed' } });
  await h.context.refreshMeetingDetails('m1');
  assert.equal(h.button.textContent, 'Set up transcription');
  assert.equal(h.button.disabled, false);
  assert.equal(h.button.style.display, 'inline-flex');
  assert.match(h.notice(), /Download speech files to transcribe this recording\./);
  assert.deepEqual(h.paneButtons(), []);

  await h.context.retryMeetingTranscription();
  assert.deepEqual(h.settingsOpens, [{ focusRepair: false, engine: '' }]);
  assert.equal(h.retries.length, 0);

  // Installing flips the open pane in place and never queues the recording by itself.
  const noticeNode = h.transcript.children[0];
  h.setStatus({ status: 'ready' });
  assert.equal(h.button.textContent, 'Transcribe');
  assert.equal(h.button.disabled, false);
  assert.match(h.notice(), /Transcribes on this computer\./);
  assert.equal(h.transcript.children[0], noticeNode);
  assert.equal(h.retries.length, 0);

  // Removing it flips back.
  h.setStatus({ status: 'not-installed' });
  assert.equal(h.button.textContent, 'Set up transcription');
  assert.match(h.notice(), /Download speech files to transcribe this recording\./);

  h.setStatus({ status: 'ready' });
  const run = h.context.retryMeetingTranscription();
  // The recording has no saved request, so main hears which engine the page named.
  assert.equal(JSON.stringify(h.retries.map((entry) => entry.options)), '[{"meetingId":"m1","transcriptionSelection":{"engine":"parakeet"},"shownAttemptId":""}]');
  assert.equal(h.settingsOpens.length, 1);
  h.stored.set('m1', { ...audioOnly('m1'), transcriptionStatus: 'completed', transcriptionError: undefined });
  h.retries[0].resolve({});
  await run;
  assert.equal(h.button.style.display, 'none');
  assert.equal(h.button.getAttribute('aria-busy'), null);
});

test('Chat, copy and export stay disabled with a reason until the recording has a transcript', async () => {
  const h = createHarness({ meetings: [audioOnly('m1')], parakeetStatus: { status: 'ready' } });
  const states = () => Object.values(h.transcriptActions).map((action) => [action.disabled, action.title]);
  const blocked = (reason) => Object.values(h.transcriptActions).map(() => [true, reason]);
  await h.context.refreshMeetingDetails('m1');
  assert.deepEqual(states(), blocked('Transcribe this recording first.'));
  assert.equal(h.context.currentMeetingTranscriptGate.state, 'transcribe');

  const run = h.context.retryMeetingTranscription();
  assert.deepEqual(states(), blocked('Available after transcription finishes.'));

  h.stored.set('m1', { id: 'm1', transcriptionStatus: 'completed', transcript: '# Recording\n\nHello.' });
  Object.assign(h.context, { parseTranscriptMarkdownSegments: () => [], renderHistorySpeakers() {}, renderHistoryTranscriptMarkdown() {} });
  h.retries[0].resolve({});
  await run;
  assert.deepEqual(states(), Object.values(h.transcriptActions).map((action) => [false, action.id]));
});

test('a click uses the current Parakeet state, not the label drawn earlier', async () => {
  const h = createHarness({ meetings: [audioOnly('m1')], parakeetStatus: { status: 'ready' } });
  await h.context.refreshMeetingDetails('m1');
  assert.equal(h.button.textContent, 'Transcribe');

  h.context.parakeetEngineStatus = { status: 'repair-required', installed: true };
  await h.context.retryMeetingTranscription();
  assert.deepEqual(h.settingsOpens, [{ focusRepair: true, engine: 'parakeet' }]);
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
  assert.match(h.notice(), /Checking if/);
  await h.context.retryMeetingTranscription();
  assert.equal(h.retries.length + h.settingsOpens.length, 0);

  h.statusProbes[0].reject(new Error('probe failed'));
  await settle();
  assert.equal(h.button.textContent, 'Open Transcription settings');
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
    assert.equal(h.button.textContent, 'Transcribing…');
    assert.equal(h.button.disabled, true);
    assert.equal(h.button.getAttribute('aria-busy'), 'true');
  };
  assertRunning();
  assert.match(h.notice(), /will appear here/);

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
  assert.match(h.notice(), /^Couldn’t transcribe\. Transcription couldn’t start\./);
});

test('a rejected audio-only transcription returns to Transcribe', async () => {
  const h = createHarness({ meetings: [audioOnly('m1')], parakeetStatus: { status: 'ready' } });
  await h.context.refreshMeetingDetails('m1');
  const run = h.context.retryMeetingTranscription();
  h.retries[0].reject(new Error('refused'));
  await run;
  assert.equal(h.button.textContent, 'Transcribe');
  assert.equal(h.button.disabled, false);
  assert.match(h.notice(), /Transcribes on this computer\./);
});

test('a job started from Activity also marks the open audio-only recording as transcribing', async () => {
  const h = createHarness({ meetings: [audioOnly('m1')], parakeetStatus: { status: 'ready' } });
  await h.context.refreshMeetingDetails('m1');
  h.context.applyTranscriptionQueueState({ seq: 1, jobs: [{ meetingId: 'other', status: 'active' }] });
  assert.equal(h.button.textContent, 'Transcribe');
  assert.equal(h.button.disabled, false);
  h.context.applyTranscriptionQueueState({ seq: 2, jobs: [{ meetingId: 'm1', status: 'queued' }] });
  assert.equal(h.button.textContent, 'Transcribing…');
  assert.equal(h.button.disabled, true);
});

test('audio-only with a language that Parakeet does not have asks for the model that has it, also when Parakeet is ready', async () => {
  const h = createHarness({ meetings: [{ ...audioOnly('m1'), language: 'zh' }], parakeetStatus: { status: 'ready' } });
  await h.context.refreshMeetingDetails('m1');
  await settle();
  assert.match(h.notice(), /Download speech files to transcribe this recording\./);
  void h.context.retryMeetingTranscription();
  await settle();
  assert.deepEqual([h.retries.length, h.settingsOpens.map(({ engine }) => engine)], [0, ['qwen3-asr']]);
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
    // Without a transcript, transcription is the one primary action.
    assert.equal(h.button.classList.contains('btn-primary'), true);

    const run = h.context.retryMeetingTranscription();
    assert.equal(h.button.textContent, 'Transcribing…');
    assert.equal(h.button.disabled, true);
    assert.deepEqual(h.retries.map((entry) => entry.options), [{ meetingId: 'm1', shownAttemptId: '' }]);
    h.retries[0].reject(new Error('still failing'));
    await run;
    assert.equal(h.button.textContent, 'Retry transcription');
    assert.equal(h.button.disabled, false);
    assert.equal(h.settingsOpens.length, 0);
  }
});

test('opening a recording in the narrow layout scrolls to its details, and refreshes never do', () => {
  const scrolls = [];
  const layout = { listBottom: 400, detailsTop: 420 };
  const context = vm.createContext({
    recordingView: { place: 'history' },
    meetingList: { getBoundingClientRect: () => ({ bottom: layout.listBottom }) },
    meetingDetails: {
      getBoundingClientRect: () => ({ top: layout.detailsTop }),
      scrollIntoView: (options) => scrolls.push({ ...options }),
    },
    getPreferredScrollBehavior: () => 'auto',
  });
  vm.runInContext(extractTopLevelFunctionSource(appSource, 'revealMeetingDetails'), context);
  context.revealMeetingDetails();
  assert.deepEqual(scrolls, [{ block: 'start', behavior: 'auto' }]);
  // Side by side, the details are already in view.
  layout.detailsTop = 100;
  context.revealMeetingDetails();
  assert.equal(scrolls.length, 1);

  // Only a recording the user opened asks for it: from History, from Home, and from the line about the last one.
  const opened = [...appSource.matchAll(/selectMeeting\([^;\n]*\{ reveal: true \}\)/g)];
  assert.equal(opened.length, 3);
  assert.match(extractTopLevelFunctionSource(appSource, 'selectMeeting'), /\{ reveal = false\b[^}]*\} = \{\}/);
});

