'use strict';

// Record in Bulgarian, stop, switch to English, record again: the second recording must carry
// English all the way into its summary request, and Bulgarian can never be sent.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { webcrypto } = require('node:crypto');
const { EventEmitter } = require('node:events');
const { makeTempDir } = require('./temp-dir');
const { readAppSource } = require('./renderer-source-helpers');
const { createRecorderService } = require('../../src/main/recorder-service');
const { getRecorderModule } = require('../../src/main-process-helpers');
const { getSummaryLanguagePolicy } = require('../../src/summary-language-policy');

const nextTurn = () => new Promise((resolve) => setImmediate(resolve));

function createProcess() {
  return Object.assign(new EventEmitter(), {
    stdout: new EventEmitter(), stderr: new EventEmitter(), stdin: { write() {} }, killed: false, pid: 4242, kill() {},
  });
}

test('a second recording starts and stops with its own language, not the earlier one', async () => {
  const userData = makeTempDir('avanevis-second-language-');
  const recordingsDir = path.join(userData, 'recordings');
  fs.mkdirSync(recordingsDir);
  const spawned = [];
  const handlers = {};
  const service = createRecorderService({
    app: { getPath: () => userData, quit() {} },
    path,
    fs,
    dialog: { showMessageBox: async () => ({ response: 0 }) },
    powerSaveBlocker: { start: () => 1, stop() {} },
    pythonConfig: { pythonExe: 'python', backendPath: recordingsDir, ffmpegPath: 'ffmpeg' },
    spawnTrackedPython(args) {
      const proc = createProcess();
      spawned.push({ args, proc });
      return proc;
    },
    sendToRenderer() {},
    assertTrustedRendererSender() {},
    getMainWindow: () => null,
    setIsQuitting() {},
    getAllowImmediateQuit: () => false,
    setAllowImmediateQuit() {},
    getQuitWorkflowPromise: () => null,
    setQuitWorkflowPromise() {},
    isQuitCommitted: () => false,
    validateSelectedDevices: async () => ({ ok: true }),
    checkDiskSpace: async () => ({ ok: true }),
    checkAudioOutputSupport: async () => ({ ok: true }),
    getMacOSPermissionStatus: async () => ({ ok: true }),
    addMeetingToHistory: async (meeting) => ({ id: 'meeting', ...meeting }),
    stageTranscriptionRequest: async () => ({}),
    listMeetings: async () => [],
    formatDurationForTranscript: () => '0:00',
    getRecordingsDir: () => recordingsDir,
    resolveRecorderModule: getRecorderModule,
  });
  service.registerIpc({ handle: (channel, handler) => { handlers[channel] = handler; } });

  const audioPaths = {};
  for (const language of ['bg', 'en']) {
    const start = handlers['start-recording']({ sender: {} }, {
      micId: 0, loopbackId: 1, captureMode: 'mic-and-desktop', isFirstRecording: false,
      transcriptionSelection: { engine: 'parakeet', language },
    });
    await nextTurn();
    const { args, proc } = spawned.at(-1);
    proc.stdout.emit('data', Buffer.from(`${JSON.stringify({ type: 'event', event: 'recording_started', message: '' })}\n`));
    assert.equal((await start).success, true);
    assert.equal(JSON.parse(args[args.indexOf('--transcription-selection') + 1]).language, language);

    audioPaths[language] = path.join(recordingsDir, `recording_${language}.wav`);
    fs.writeFileSync(audioPaths[language], 'audio');
    const stop = handlers['stop-recording']({ sender: {} });
    await nextTurn();
    proc.stdout.emit('data', Buffer.from(`${JSON.stringify({ success: true, audioPath: audioPaths[language], duration: 4 })}\n`));
    proc.emit('close', 0);
    assert.equal((await stop).transcriptionSelection.language, language);
  }
  assert.equal(spawned.length, 2);
  // The save asks by file name, so each recording gets the choice made for it.
  assert.equal(service.consumeCapturedTranscriptionRequest(audioPaths.en).language, 'en');
  assert.equal(service.consumeCapturedTranscriptionRequest(audioPaths.bg).language, 'bg');
});

/** The real summary window and its caller, with only the page elements and main replaced. */
function createSummaryWindow(meetings, policy) {
  const elements = new Map();
  const getElement = (id) => {
    if (!elements.has(id)) {
      const listeners = new Map();
      elements.set(id, {
        id, value: '', disabled: false, hidden: false, children: [], dataset: {}, isConnected: true,
        classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
        replaceChildren(...children) { this.children = children; },
        appendChild(child) { this.children.push(child); },
        add(child) { this.children.push(child); },
        focus() {},
        querySelectorAll: () => [],
        addEventListener: (event, listener) => listeners.set(event, listener),
        removeEventListener: (event) => listeners.delete(event),
        dispatch: (event) => listeners.get(event)?.({ preventDefault() {}, stopPropagation() {} }),
      });
    }
    return elements.get(id);
  };
  const requests = [];
  const noop = () => {};
  const context = vm.createContext({
    console, AbortController, TextEncoder, Uint8Array,
    ...require('../../src/renderer/tag-helpers'),
    ...require('../../src/renderer/speaker-label-helpers'),
    ...require('../../src/renderer/summary-ui-helpers'),
    ...require('../../src/renderer/history-detail-helpers'),
    ...require('../../src/renderer/meeting-helpers'),
    Option: class { constructor(label, value) { Object.assign(this, { label, value }); } },
    document: { getElementById: getElement, createElement: () => ({}), activeElement: null },
    window: {
      crypto: webcrypto,
      summaryLanguageHelpers: require('../../src/renderer/summary-language-helpers'),
      electronAPI: {
        getAiAddonStatus: async () => ({ features: { summary: { status: 'ready', setupComplete: true, languagePolicy: policy } } }),
        getMeeting: async (id) => meetings[id],
        generateSummary: async (request) => { requests.push(request); return { meeting: meetings[request.meetingId] }; },
      },
    },
    historySpeakers: null, stopSpeakerPreview: null, currentMeetingId: null, currentRecordingMeeting: null,
    summaryGenerationMeetingId: null, rendererQuitCommitted: false, aiAddonStatusSnapshot: null,
    DEFAULT_SUMMARY_PROFILE: 'balanced', addLog: noop, syncMeetingInList: noop,
  });
  const source = readAppSource();
  vm.runInContext(source.slice(
    source.indexOf('async function hashSummaryTranscript('),
    source.indexOf('function getCurrentSummaryMarkdown('),
  ), context);
  vm.runInContext(`
    var summaryGenerationCancelling = false;
    var closeSummaryLanguageConfirmation = null;
    function updateSummaryGenerationButtons() {}
    async function restoreCurrentHistorySummary() {}
  `, context);
  return { context, requests, getElement };
}

test('the summary window offers the language of the open recording and cannot send an earlier Bulgarian choice', async () => {
  const policy = getSummaryLanguagePolicy('qwen3.5-9b-q4-k-m', 'darwin', 'arm64');
  assert.equal(policy.languages.includes('bg'), false);
  const { context, requests, getElement } = createSummaryWindow({
    first: { id: 'first', transcript: 'Здравейте на всички.', language: 'bg', detectedLanguage: 'bg' },
    second: { id: 'second', transcript: 'Hello everyone.', language: 'en', detectedLanguage: 'en' },
  }, policy);
  const select = getElement('summary-transcript-language');
  const submit = getElement('summary-language-confirm');
  // The window opens after the transcript is hashed on another thread, which takes longer on a busy machine.
  const windowOpened = async () => {
    const deadline = Date.now() + 5000;
    while (!context.closeSummaryLanguageConfirmation) {
      assert.ok(Date.now() < deadline, 'the summary window did not open');
      await nextTurn();
    }
  };

  const first = context.generateSummaryForMeeting('first');
  await windowOpened();
  assert.equal(select.value, '');
  assert.equal(select.children.some((option) => option.value === 'bg'), false);
  assert.equal(submit.disabled, true);
  getElement('summary-language-form').dispatch('submit');
  assert.equal(requests.length, 0);
  getElement('summary-language-cancel').dispatch('click');
  await first;

  const second = context.generateSummaryForMeeting('second');
  await windowOpened();
  assert.equal(select.value, 'en');
  assert.equal(submit.disabled, false);
  getElement('summary-language-form').dispatch('submit');
  await second;
  assert.deepEqual(requests.map(({ meetingId, transcriptLanguage }) => [meetingId, transcriptLanguage]), [['second', 'en']]);
});
