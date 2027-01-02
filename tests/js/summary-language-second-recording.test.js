'use strict';

// Record in Bulgarian, stop, switch to English, record again: the second recording must carry
// English all the way into its summary request, and Bulgarian can never be sent.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { webcrypto } = require('node:crypto');
const { EventEmitter } = require('node:events');
const { makeTempDir } = require('./temp-dir');
const { loadRendererPage, plain } = require('./renderer-page-helpers');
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

/** The real page scripts; only main is replaced. */
function openSummaryPage(meetings, policy) {
  const requests = [];
  const loaded = loadRendererPage({
    globals: { crypto: webcrypto, TextEncoder, Uint8Array },
    electronAPI: {
      getAiAddonStatus: async () => ({ features: { summary: { status: 'ready', setupComplete: true, languagePolicy: policy } } }),
      getMeeting: async (id) => meetings[id],
      generateSummary: async (request) => { requests.push(request); return { meeting: meetings[request.meetingId] }; },
    },
  });
  loaded.page.Option = function Option(text, value) {
    return Object.assign(loaded.document.createElement('option'), { textContent: text, value });
  };
  return { ...loaded, requests };
}

test('the summary window offers the language of the open recording and cannot send an earlier Bulgarian choice', async () => {
  const policy = getSummaryLanguagePolicy('qwen3.5-9b-q4-k-m', 'darwin', 'arm64');
  assert.equal(policy.languages.includes('bg'), true);
  const { page, run, byId, requests } = openSummaryPage({
    first: { id: 'first', transcript: 'Здравейте на всички.', language: 'bg', detectedLanguage: 'bg' },
    second: { id: 'second', transcript: 'Hello everyone.', language: 'en', detectedLanguage: 'en' },
  }, policy);
  const select = byId('summary-transcript-language');
  const submit = byId('summary-language-confirm');
  // The window opens after the transcript is hashed on another thread, which takes longer on a busy machine.
  const windowOpened = async () => {
    const deadline = Date.now() + 5000;
    while (!run('closeSummaryLanguageConfirmation')) {
      assert.ok(Date.now() < deadline, 'the summary window did not open');
      await nextTurn();
    }
  };

  const first = page.generateSummaryForMeeting('first');
  await windowOpened();
  assert.equal(select.value, 'recording');
  assert.match(byId('summary-language-message').textContent, /Bulgarian/);
  byId('summary-language-cancel').fire('click');
  await first;
  assert.equal(requests.length, 0);

  const second = page.generateSummaryForMeeting('second');
  await windowOpened();
  assert.equal(select.value, 'recording');
  assert.match(byId('summary-language-message').textContent, /Written in English\./);
  assert.equal(submit.disabled, false);
  byId('summary-language-form').fire('submit');
  await second;
  assert.deepEqual(plain(requests).map(({ meetingId, summaryLanguage, summaryLanguageSource }) => [meetingId, summaryLanguage, summaryLanguageSource]), [['second', 'en', 'recording']]);
});

test('a summary asks main for the chosen model and the exact transcript, and names its own recording', async () => {
  const policy = getSummaryLanguagePolicy('qwen3.5-9b-q4-k-m', 'darwin', 'arm64');
  const transcript = 'Hello everyone.\r\nLet us start.';
  const { page, run, byId, requests } = openSummaryPage({
    first: { id: 'first', title: 'First recording', transcript, language: 'en', detectedLanguage: 'en' },
    second: { id: 'second', title: 'Second recording', transcript: 'Other.', language: 'en', detectedLanguage: 'en' },
  }, policy);
  const model = (modelId, languagePolicy = policy) => ({ modelId, modelName: modelId, installed: true, setupComplete: true, status: 'ready', languagePolicy });
  const library = { defaultModelId: 'main', models: [model('main'), model('other'), model('chat-only', { ...policy, languages: [] })] };
  page.electronAPI.getAiAddonStatus = async () => ({ summaryLibrary: library, features: { summary: { status: 'ready', setupComplete: true, languagePolicy: policy } } });
  const opened = async () => { for (let i = 0; i < 2000 && !run('closeSummaryLanguageConfirmation'); i += 1) await nextTurn(); };
  const models = byId('summary-model-select');
  models.add = (option) => models.append(option);

  // Another recording is open by the time the window opens.
  run("currentMeetingId = 'first'");
  const running = page.generateSummaryForMeeting('first');
  run("currentMeetingId = 'second'");
  await opened();
  assert.equal(byId('summary-language-recording').textContent, 'First recording');

  // A model that is for Chat only cannot be sent.
  const submit = byId('summary-language-confirm');
  const choose = (modelId) => { models.value = modelId; models.fire('change'); };
  choose('chat-only');
  assert.equal(submit.disabled, true);
  byId('summary-language-form').fire('submit');
  assert.equal(requests.length, 0);
  choose('other');
  assert.equal(submit.disabled, false);
  byId('summary-language-form').fire('submit');
  await running;
  const hash = require('node:crypto').createHash('sha256').update(transcript.replace(/\r\n/g, '\n')).digest('hex');
  assert.deepEqual(plain(requests).map(({ meetingId, modelId, sourceTranscriptHash }) => ({ meetingId, modelId, sourceTranscriptHash })),
    [{ meetingId: 'first', modelId: 'other', sourceTranscriptHash: `sha256:${hash}` }]);
});

test('a summary cancelled while its transcript is read opens no window', async () => {
  const policy = getSummaryLanguagePolicy('qwen3.5-9b-q4-k-m', 'darwin', 'arm64');
  const { page, run, byId, requests } = openSummaryPage({ first: { id: 'first', transcript: 'Hello.', language: 'en' } }, policy);
  byId('summary-language-modal').classList.add('hidden');
  page.hashSummaryTranscript = async () => { run('summaryGenerationCancelling = true'); return 'sha256:0'; };
  await page.generateSummaryForMeeting('first');
  assert.equal(byId('summary-language-modal').classList.contains('hidden'), true);
  assert.equal(requests.length, 0);
});

test('summary language dialog handles Escape and Tab on document after focus moves to body, unless locked or inert', async () => {
  const policy = getSummaryLanguagePolicy('qwen3.5-9b-q4-k-m', 'darwin', 'arm64');
  const { page, document, run, byId } = openSummaryPage({
    first: { id: 'first', title: 'First', transcript: 'Hello everyone.', language: 'en', detectedLanguage: 'en' },
  }, policy);
  const modal = byId('summary-language-modal');
  const select = byId('summary-transcript-language');
  const cancel = byId('summary-language-cancel');
  modal.querySelectorAll = () => [select, cancel];
  const listenersBefore = document.listeners.filter((entry) => entry.type === 'keydown').length;

  const running = page.generateSummaryForMeeting('first');
  for (let i = 0; i < 2000 && !run('closeSummaryLanguageConfirmation'); i += 1) await nextTurn();
  document.activeElement = document.body;

  // Locked by another window -> ignore Escape and Tab.
  const unlock = page.lockBehindWindow(document.createElement('div'));
  assert.equal(document.fire('keydown', { key: 'Escape' }).defaultPrevented, false);
  assert.equal(document.fire('keydown', { key: 'Tab' }).defaultPrevented, false);
  assert.equal(modal.classList.contains('hidden'), false);
  unlock();

  // Inert modal -> ignore Escape.
  modal.inert = true;
  assert.equal(document.fire('keydown', { key: 'Escape' }).defaultPrevented, false);
  assert.equal(modal.classList.contains('hidden'), false);
  modal.inert = false;

  // Focus on body -> Tab traps into dialog, Escape closes and removes listener.
  const tabEvent = document.fire('keydown', { key: 'Tab' });
  assert.deepEqual([tabEvent.defaultPrevented, document.activeElement], [true, select]);
  document.activeElement = document.body;
  const escapeEvent = document.fire('keydown', { key: 'Escape' });
  assert.deepEqual([escapeEvent.defaultPrevented, modal.classList.contains('hidden')], [true, true]);
  await running;
  assert.equal(document.listeners.filter((entry) => entry.type === 'keydown').length, listenersBefore);
});
