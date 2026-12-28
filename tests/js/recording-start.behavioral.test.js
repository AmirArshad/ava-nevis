'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadRendererPage, plain, settle } = require('./renderer-page-helpers');

const STARTED = { success: true, sessionId: 's1', startedAt: 5000 };

/**
 * A page that is ready to record. `trace` holds everything a start does, in order. `during` runs a
 * function while the start waits at a named step; `answers` holds the reply of each call in order.
 */
function open({ during = {}, answers = {}, values = {}, mic = 'mic-1', desktop = 'desk-1', platform = 'Linux x86_64', confirm = true } = {}) {
  const trace = [];
  const loaded = loadRendererPage({ globals: {
    alert: (text) => { trace.push(`alert ${text.split('\n')[0]}`); },
    confirm: (text) => { trace.push(`confirm ${text.split('\n')[0]}`); return confirm; },
    navigator: { platform },
  } });
  const { page, run, set } = loaded;
  // The reminder before the first recording has its own tests (recording-reminder).
  page.saveSettings({ recordingReminderSeen: true });
  const ticks = new Map();
  page.setInterval = (tick) => { ticks.set(ticks.size + 1, tick); return ticks.size; };
  page.clearInterval = (id) => { ticks.set(id, () => {}); };
  let inState = false;
  const note = (name, args = []) => { if (!inState) trace.push(args.length ? [name, ...args.map(plain)] : name); };
  page.setTimeout = (done, delay) => {
    if (delay === 1000) step('wait', []).then(done);
    return 0;
  };
  /** One step a start waits for: it is traced, then others may act, then it answers. */
  async function step(name, args = [], fallback) {
    note(name, args);
    await settle();
    during[name]?.();
    const answer = answers[name]?.length ? answers[name].shift() : fallback;
    if (answer instanceof Error) throw answer;
    return answer;
  }
  page.electronAPI.startRecording = (request) => step('start', [request], STARTED);
  page.electronAPI.cancelRecording = (request) => step('cancel', [request], { cancelled: true });
  page.electronAPI.openSystemSettings = (pane) => { trace.push(`open settings ${pane}`); };
  page.stopMicPreflight = () => step('stop mic test');
  page.runRecordingPreflightChecks = (request) => step('preflight', [request], true);
  page.addLog = (text, kind) => { trace.push(`${kind || 'log'}: ${text}`); };
  page.setTranscriptMessage = (text, isError) => { trace.push(`message ${isError}: ${text}`); };
  for (const name of ['startRecordingPresencePoll', 'startTimer', 'syncSourceMuteControlsUI', 'resetActiveRecordingMuteState', 'saveSettings', 'openSettingsAtTranscription']) {
    page[name] = (...args) => { note(name, args); };
  }
  page.updateButtonUI = () => {};
  const { setRecordingState, startCountdown, cancelActiveCountdown } = page;
  page.cancelActiveCountdown = () => { note('cancel active countdown'); cancelActiveCountdown(); };
  // What setRecordingState does itself is left out of the trace.
  page.setRecordingState = (state) => {
    trace.push(`state ${state}`);
    inState = true;
    setRecordingState(state);
    inState = false;
  };
  page.startCountdown = () => {
    const cancel = startCountdown();
    trace.push('countdown');
    return () => { trace.push('countdown cancelled'); cancel(); };
  };
  set({
    parakeetEngineStatus: { status: 'ready' }, isFirstRecording: false, selectedRecordingTag: 'lecture', currentAudioFile: 'old.wav', currentRecordingDurationSeconds: 9,
    transcriptionEnginePreferences: { activeEngine: 'parakeet', transcriptionLanguage: 'en' },
    audioVisualizer: { start: (mode) => { trace.push(`visualizer ${mode}`); }, stop() {} }, ...values,
  });
  run('micSelect').value = mic;
  run('desktopSelect').value = desktop;
  const state = () => plain(run('[recordingState, activeRecordingTag, activeRecordingAudioOnly, activeRecordingSessionId, currentAudioFile, currentRecordingDurationSeconds]'));
  const start = async (mode = 'mic-and-desktop') => {
    await page.startRecording(mode);
    await settle();
    return trace;
  };
  /** One second of the countdown passes. */
  const second = () => { for (const tick of [...ticks.values()]) tick(); };
  return { ...loaded, trace, state, start, second };
}

const REQUEST = { micId: 'mic-1', loopbackId: 'desk-1', captureMode: 'mic-and-desktop', isFirstRecording: false, transcriptionSelection: { engine: 'parakeet', language: 'en' }, audioOnly: false, isLastAttempt: false, countdownMs: 3000 };
const CHECKS = ['state starting', 'stop mic test', ['preflight', { micId: 'mic-1', desktopId: 'desk-1', captureMode: 'mic-and-desktop' }]];
const attempt = (request = {}) => ['resetActiveRecordingMuteState', 'state countdown', 'countdown', ['start', { ...REQUEST, ...request }]];
const FIRST = [...CHECKS, 'log: Starting recording…', ...attempt()];
const FAILED_ONCE = ['cancel active countdown', 'warning: Attempt 1 failed. Retrying…', 'log: Retrying recording (attempt 2/2)…', 'wait'];
const RUNNING = ['countdown cancelled', 'state recording', 'startTimer', 'visualizer mic-and-desktop', 'syncSourceMuteControlsUI', 'log: Recording started!'];
const CANCEL = ['cancel', { sessionId: 's1' }];

const IDLE = ['idle', null, false, null, 'old.wav', 9];
/** Idle after a start that had reached main: the previous recording is forgotten. */
const IDLE_CLEARED = ['idle', null, false, null, null, 0];
const NEWER = ['countdown', 'b', true, 'sB', 'b.wav', 4];

const discard = (page) => () => page().set({ discardRequestedForStart: true });
/** A newer start took over: it cleared the discard request and owns everything that is shown. */
const newerStart = (page) => () => page().set({
  startRecordingEpoch: page().run('startRecordingEpoch') + 1, discardRequestedForStart: false, recordingState: 'countdown', activeRecordingTag: 'b',
  activeRecordingAudioOnly: true, activeRecordingSessionId: 'sB', currentAudioFile: 'b.wav', currentRecordingDurationSeconds: 4,
});

/** Starts once. `at` names the step during which `action` happens. */
async function run({ at, action, ...options } = {}, mode) {
  let page;
  if (at) options.during = { [at]: action(() => page) };
  page = open(options);
  options.prepare?.(page.page, page);
  const trace = await page.start(mode);
  return { ...page, trace, end: page.state() };
}

test('a start leaves idle at once and shows the recording only when main says that it began', async () => {
  const page = open();
  const started = page.page.startRecording();
  assert.deepEqual([page.trace[0], page.state()[0]], ['state starting', 'starting'], 'before the first wait');
  await started;
  assert.deepEqual(page.trace, [...FIRST, ...RUNNING]);
  assert.deepEqual(page.state(), ['recording', 'lecture', false, 's1', 'old.wav', 0]);
  assert.equal(page.run('recordingStartTime'), 5000);

  const after = await run({ values: { discardRequestedForStart: true, currentRecordingMeeting: { id: '1' } } });
  assert.deepEqual(after.trace, [...FIRST, ...RUNNING], 'an older discard request does not count');
  assert.equal(after.run('currentRecordingMeeting'), null);

  const first = await run({ values: { isFirstRecording: true } });
  assert.deepEqual(first.trace, [...CHECKS, 'log: Starting recording…', ...attempt({ isFirstRecording: true }), RUNNING[0], ['saveSettings', { hasRecordedBefore: true }], ...RUNNING.slice(1)]);
  assert.equal(first.run('isFirstRecording'), false);

  // Main can name the session on its state channel before it answers the start.
  const plainStart = await run({
    answers: { start: [{ success: true }] }, values: { activeRecordingSessionId: 'earlier', activeDesktopDegraded: false },
    at: 'start', action: (page) => () => page().set({ activeRecordingSessionId: 'named meanwhile' }),
  });
  assert.equal(plainStart.end[3], 'named meanwhile', 'a reply without a session leaves the one that main named for this start');
  assert.ok(plainStart.run('recordingStartTime') > 5000);
  const degraded = await run({ answers: { start: [{ ...STARTED, desktopDegraded: true }] }, values: { activeRecordingMutedSources: { mic: true, desktop: true }, activeDesktopDegraded: false } });
  assert.deepEqual(plain(degraded.run('[activeDesktopDegraded, activeRecordingMutedSources]')), [true, { mic: true, desktop: false }]);
  assert.equal(plainStart.run('activeDesktopDegraded'), false);
});

test('a start needs the devices that its mode records', async () => {
  const MIC = 'alert Please select a microphone';
  const DESKTOP = 'alert Please select a desktop audio source';
  for (const [mode, mic, desktop, expected] of [
    ['mic-and-desktop', '', 'desk-1', MIC], ['mic-only', '', 'desk-1', MIC], ['mic-and-desktop', 'mic-1', '', DESKTOP], ['desktop-only', 'mic-1', '', DESKTOP],
    ['desktop-only', 'mic-1', 'none', 'alert Please select a desktop audio source for a desktop-only recording.'],
  ]) {
    const { trace, end } = await run({ mic, desktop }, mode);
    assert.deepEqual([trace, end], [[expected], IDLE], `${mode} ${mic} ${desktop}`);
  }
  for (const [mode, mic, desktop] of [['mic-only', 'mic-1', ''], ['desktop-only', '', 'desk-1'], ['mic-and-desktop', 'mic-1', 'none'], ['odd', 'mic-1', 'desk-1']]) {
    const { trace, end, run: read } = await run({ mic, desktop }, mode);
    const captureMode = mode === 'odd' ? 'mic-and-desktop' : mode;
    assert.equal(end[0], 'recording', mode);
    const [, request] = trace.find(([name]) => name === 'start');
    assert.deepEqual([request.micId, request.loopbackId, request.captureMode, read('activeCaptureMode')], [mic, desktop, captureMode, captureMode]);
    assert.ok(trace.includes(`visualizer ${captureMode}`));
  }
  for (const flag of ['parakeetPreRecordModalOpen', 'parakeetPreRecordCheckInFlight']) assert.deepEqual((await run({ values: { [flag]: true } })).trace, [], flag);
});

test('an unknown engine status is read once before the start and never blocks it', async () => {
  const check = (status, during) => ({
    values: { parakeetEngineStatus: status },
    prepare: (page, { trace, run: read, set }) => {
      page.electronAPI.getTranscriptionEngineStatus = async () => {
        trace.push(`check ${read('parakeetPreRecordCheckInFlight')}`);
        await settle();
        if (during instanceof Error) throw during;
        if (during === 'busy') set({ recordingState: 'recording' });
        return { status: 'ready' };
      };
      page.updateHomeAiAddonCTA = () => { trace.push('home'); };
      page.refreshCurrentMeetingAudioOnlyUI = () => { trace.push('meeting'); };
    },
  });
  for (const status of [null, {}, { status: 'unknown' }]) {
    const { trace, run: read } = await run(check(status));
    assert.deepEqual(trace, ['check true', 'home', 'meeting', ...FIRST, ...RUNNING]);
    assert.deepEqual([read('parakeetEngineStatus').status, read('parakeetPreRecordCheckInFlight')], ['ready', false]);
  }
  assert.deepEqual((await run(check({ status: 'ready' }))).trace, [...FIRST, ...RUNNING]);
  const failed = await run(check(null, new Error('x')));
  assert.deepEqual([failed.trace, failed.run('parakeetPreRecordCheckInFlight')], [['check true', ...FIRST, ...RUNNING], false]);
  const busy = await run(check(null, 'busy'));
  assert.deepEqual([busy.trace, busy.end[0]], [['check true', 'home', 'meeting'], 'recording'], 'something else started in the meantime');
});

test('without an engine the choice of the user decides', async () => {
  const choose = (answer, during) => ({
    values: { parakeetEngineStatus: { status: 'not-installed' } },
    prepare: (page, { trace, set }) => {
      page.promptParakeetBeforeRecording = async (status) => {
        trace.push(`ask ${status.status}`);
        await settle();
        if (during) set({ recordingState: 'recording' });
        return answer;
      };
    },
  });
  assert.deepEqual((await run(choose({ decision: 'setup', focusRepair: true }))).trace, ['ask not-installed', ['openSettingsAtTranscription', { focusRepair: true }]]);
  const closed = await run(choose({ decision: 'cancel' }));
  assert.deepEqual([closed.trace, closed.end], [['ask not-installed'], IDLE]);
  assert.deepEqual((await run(choose({ decision: 'record-audio-only' }, true))).trace, ['ask not-installed']);
  const audioOnly = await run(choose({ decision: 'record-audio-only' }));
  assert.deepEqual(audioOnly.trace, ['ask not-installed', ...CHECKS, 'log: Starting recording…', ...attempt({ audioOnly: true }), ...RUNNING]);
  assert.equal(audioOnly.end[2], true);
  const stopped = await run({ ...choose({ decision: 'record-audio-only' }), answers: { preflight: [false] } });
  assert.deepEqual(stopped.end, IDLE);
});

test('checks that fail or a language that is not supported end the start', async () => {
  const failed = await run({ answers: { preflight: [false] } });
  assert.deepEqual([failed.trace, failed.end], [[...CHECKS, 'warning: Recording cancelled by preflight checks.', 'state idle'], IDLE]);
  for (const step of ['stop mic test', 'preflight']) {
    const broken = await run({ answers: { [step]: [new Error('No.')] } });
    assert.deepEqual([broken.trace, broken.end], [[...CHECKS.slice(0, step === 'preflight' ? 3 : 2), 'error: Preflight checks failed: No.', 'state idle',
      'alert Recording did not start, for an unknown reason. Refresh the audio devices or restart AvaNevis, then try again.'], IDLE], step);
  }
  const full = await run({ answers: { preflight: [new Error("Error invoking remote method 'run-recording-preflight': Error: ENOSPC: no space left on device, write")] } });
  assert.equal(full.trace.at(-1), 'alert Recording did not start. Storage is full. Free some space, then try again.');
  const language = await run({ values: { transcriptionEnginePreferences: { activeEngine: 'parakeet', transcriptionLanguage: 'zh' } }, prepare: (page, { trace }) => {
    page.snapshotTranscriptionSelection = () => ({ engine: 'parakeet', language: 'zh' });
    page.reportUnsupportedTranscriptionSelection = (check) => { trace.push(['unsupported', plain(check)]); };
  } });
  assert.deepEqual([language.trace, language.end], [[...CHECKS, ['unsupported', { ok: false }], 'state idle'], IDLE]);
});

test('a start that is discarded stops at the wait it is in, and a newer start is left alone', async () => {
  const retry = { start: [new Error('Device busy.')] };
  const upTo = (name) => CHECKS.slice(0, CHECKS.findIndex((entry) => (Array.isArray(entry) ? entry[0] : entry) === name) + 1);
  const CHECKED = 'warning: Recording discarded during startup checks.';
  const DISCARDED = 'warning: Recording discarded during startup.';
  for (const [at, options, ownTrace, ownEnd, newerTrace] of [
    ['stop mic test', {}, [...upTo('stop mic test'), CHECKED, 'state idle'], IDLE, [...upTo('stop mic test'), CHECKED]],
    ['preflight', {}, [...CHECKS, CHECKED, 'state idle'], IDLE, [...CHECKS, CHECKED]],
    ['stop mic test', { answers: { 'stop mic test': [new Error('x')] } }, [...upTo('stop mic test'), 'state idle'], IDLE, upTo('stop mic test')],
    ['preflight', { answers: { preflight: [new Error('x')] } }, [...CHECKS, 'state idle'], IDLE, CHECKS],
    ['preflight', { answers: { preflight: [false] } }, [...CHECKS, CHECKED, 'state idle'], IDLE, [...CHECKS, CHECKED]],
    ['start', {}, [...FIRST, 'countdown cancelled', CANCEL, DISCARDED, 'state idle'], IDLE_CLEARED, [...FIRST, 'countdown cancelled', CANCEL]],
    ['start', { answers: { start: [{ success: false, message: 'x' }] } }, [...FIRST, 'countdown cancelled', DISCARDED, 'state idle'], IDLE_CLEARED, [...FIRST, 'countdown cancelled']],
    ['start', { answers: { start: [{ ...STARTED, cancelled: true }] } }, [...FIRST, 'countdown cancelled', DISCARDED, 'state idle'], IDLE_CLEARED, [...FIRST, 'countdown cancelled']],
    ['start', { answers: { start: [new Error('x')] } }, [...FIRST, 'cancel active countdown', 'state idle'], IDLE, FIRST],
    ['wait', { answers: retry }, [...FIRST, ...FAILED_ONCE, 'state idle'], IDLE, [...FIRST, ...FAILED_ONCE]],
  ]) {
    const name = `${at} ${JSON.stringify(options)}`;
    const copy = () => ({ ...options, answers: Object.fromEntries(Object.entries(options.answers || {}).map(([key, list]) => [key, [...list]])) });
    const own = await run({ at, action: discard, ...copy() });
    assert.deepEqual([own.trace, own.end], [ownTrace, ownEnd], name);
    const newer = await run({ at, action: newerStart, ...copy() });
    assert.deepEqual([newer.trace, newer.end], [newerTrace, NEWER], `${name}, newer start`);
  }
  // Discarded between two waits: the check before main is asked.
  const early = await run({ prepare: (page, { set }) => { page.snapshotTranscriptionSelection = () => { set({ discardRequestedForStart: true }); return { engine: 'parakeet', language: 'en' }; }; } });
  assert.deepEqual([early.trace, early.end], [[...CHECKS, 'warning: Recording discarded before start.', 'state idle'], IDLE]);
});

test('the countdown only counts: a recorder that is slower is shown as still starting', async () => {
  let answer;
  const page = open();
  page.page.electronAPI.startRecording = () => new Promise((resolve) => { answer = resolve; });
  // The page of these tests leaves the button alone.
  const shown = [];
  page.page.updateButtonUI = () => { shown.push(page.run('countdownValue')); };
  const started = page.start();
  while (!answer) await settle();
  shown.length = 0;
  for (let n = 0; n < 5; n += 1) page.second();
  assert.deepEqual([shown, page.state()[0]], [[2, 1, 0], 'countdown']);
  answer({ ...STARTED, startedAt: 9000 });
  await started;
  assert.deepEqual([page.state()[0], page.run('recordingStartTime')], ['recording', 9000]);
});

test('the button counts down and then says that the recorder is still starting', () => {
  const { page, byId, run, set } = loadRendererPage();
  for (const name of ['button-icon', 'button-text']) {
    const part = page.document.createElement('span');
    part.className = name;
    byId('record-btn').append(part);
  }
  const texts = [];
  for (const countdownValue of [3, 1, 0]) {
    set({ recordingHydrated: true, countdownValue });
    page.setRecordingState('countdown');
    texts.push([run('recordBtn').querySelector('.button-text').textContent, byId('status-text').textContent]);
  }
  assert.deepEqual(texts, [['Starting in 3...', 'Preparing…'], ['Starting in 1...', 'Preparing…'], ['Still starting…', 'The recorder is still starting…']]);
});

const NOT_CONFIRMED = (text) => `error: Couldn’t confirm discard during startup: ${text}`;
const NO_ANSWER = 'Couldn’t confirm that the recording was discarded.';
const stopping = Object.assign(new Error('Stopping.'), { code: 'RECORDING_STOP_IN_PROGRESS' });

test('a recorder that started after the discard is cancelled, and kept in view until that is confirmed', async () => {
  const before = [...FIRST, 'countdown cancelled', CANCEL];
  // The log has the raw text. The message never does.
  const kept = (text, state = 'cancelling') => [[NOT_CONFIRMED(text), `message true: ${NO_ANSWER}`, `state ${state}`, 'startRecordingPresencePoll'], [state, 'lecture', false, null, null, 0]];
  const done = [['warning: Recording discarded during startup.', 'state idle'], IDLE_CLEARED];
  for (const [answer, [after, end]] of [
    [{ cancelled: true }, done], [{ cancelled: true, success: true }, done],
    [{ cancelled: true, success: false, message: 'Still on.' }, kept('Still on.')], [{ success: true }, kept(NO_ANSWER)], [{ error: 'Gone.' }, kept('Gone.')], [null, kept(NO_ANSWER)],
    [new Error('Lost.'), kept('Lost.')], [new Error(''), kept('')], [stopping, kept('Stopping.', 'stopping')],
  ]) {
    const name = answer instanceof Error ? `rejects: ${answer.message}` : JSON.stringify(answer);
    const own = await run({ at: 'start', action: discard, answers: { cancel: [answer] } });
    assert.deepEqual([own.trace, own.end], [[...before, ...after], end], name);
    const newer = await run({ at: 'start', action: newerStart, answers: { cancel: [answer] } });
    assert.deepEqual([newer.trace, newer.end], [before, NEWER], `${name}, newer start`);
    // The newer start comes while the cancel itself is on its way.
    const late = await run({ at: 'cancel', action: newerStart, answers: { cancel: [answer], start: [STARTED] }, prepare: (page, { set }) => {
      const { startRecording } = page.electronAPI;
      page.electronAPI.startRecording = async (request) => { const result = await startRecording(request); set({ discardRequestedForStart: true }); return result; };
    } });
    assert.deepEqual([late.trace, late.end], [before, NEWER], `${name}, newer start during the cancel`);
  }
});

test('a start that main cancelled itself is not cancelled again', async () => {
  for (const answer of [{ cancelled: true }, { success: true, cancelled: true, sessionId: 's1' }, { success: false, code: 'RECORDING_CANCELLED' }]) {
    const { trace, end } = await run({ answers: { start: [answer] } });
    assert.deepEqual([trace, end], [[...FIRST, 'countdown cancelled', 'warning: Recording discarded during startup.', 'state idle'], IDLE_CLEARED], JSON.stringify(answer));
  }
});

test('an error while a discarded start is cleaned up ends it, without a second attempt', async () => {
  const breakOn = (name, text) => (page) => {
    const original = page[name];
    page[name] = (...args) => { original(...args); if (String(args[0] ?? '').startsWith(text)) throw new Error('Broken view.'); };
  };
  const last = ['cancel active countdown', 'state idle'];
  const end = ['idle', null, false, null];
  for (const [name, answer, prepare, after] of [
    ['cancel not confirmed', null, breakOn('setTranscriptMessage', ''), [NOT_CONFIRMED(NO_ANSWER), `message true: ${NO_ANSWER}`, NOT_CONFIRMED('Broken view.'), `message true: ${NO_ANSWER}`, ...last]],
    ['cancel rejected', new Error('Lost.'), breakOn('setTranscriptMessage', ''), [NOT_CONFIRMED('Lost.'), `message true: ${NO_ANSWER}`, ...last]],
    ['cancel confirmed', { cancelled: true }, breakOn('addLog', 'Recording discarded during startup.'), ['warning: Recording discarded during startup.', ...last]],
  ]) {
    const result = await run({ at: 'start', action: discard, answers: { cancel: [answer] }, prepare });
    assert.deepEqual([result.trace, result.end.slice(0, 4)], [[...FIRST, 'countdown cancelled', CANCEL, ...after], end], name);
  }
  // Without a discard request the same error counts as a failed attempt.
  const retried = await run({ answers: { start: [{ cancelled: true }] }, prepare: breakOn('addLog', 'Recording discarded during startup.') });
  assert.deepEqual(retried.trace, [...FIRST, 'countdown cancelled', 'warning: Recording discarded during startup.', ...FAILED_ONCE, ...attempt({ isLastAttempt: true }), ...RUNNING]);
});

test('a recorder that is busy or fails ends the start or gets one more attempt', async () => {
  const busy = await run({ answers: { start: [{ success: false, code: 'RECORDER_BUSY' }] } });
  assert.deepEqual([busy.trace, busy.end], [[...FIRST, 'countdown cancelled', 'warning: Recording start ignored because the recorder is already busy.', 'state idle'], IDLE]);
  const quitting = await run({ answers: { start: [{ success: false, code: 'QUIT_IN_PROGRESS', message: 'No.' }] } });
  assert.deepEqual([quitting.trace, quitting.end], [[...FIRST, 'countdown cancelled', 'warning: Recording did not start because the app is quitting.', 'state idle'], IDLE]);
  for (const [answer, extra] of [[new Error('x'), []], [{ success: false }, ['countdown cancelled']]]) {
    const { trace, end } = await run({ answers: { start: [answer] }, values: { isFirstRecording: true } });
    assert.deepEqual([trace.filter((entry) => entry[0] !== 'saveSettings'), end[0]],
      [[...CHECKS, 'log: Starting recording…', ...attempt({ isFirstRecording: true }), ...extra, ...FAILED_ONCE, ...attempt({ isLastAttempt: true }), ...RUNNING], 'recording']);
  }
  let session;
  await run({ answers: { start: [{ success: false, sessionId: 's0' }] }, at: 'wait', action: (page) => () => { session = page().run('activeRecordingSessionId'); } });
  assert.equal(session, null, 'a failed start that is tried again no longer names its session');
});

test('after two failed attempts the code of the cause decides what the user is told, and the raw text is only logged', async () => {
  const failed = (reason, message) => ({ success: false, code: 'STARTUP_FAILED', reason, message });
  const before = (text) => [...FIRST, ...FAILED_ONCE, ...attempt({ isLastAttempt: true }), 'countdown cancelled', 'cancel active countdown', `error: Recording failed after 2 attempts: ${text}`];
  const not = 'Recording did not start. ';
  const unknown = 'alert Recording did not start, for an unknown reason. Refresh the audio devices or restart AvaNevis, then try again.';
  const denied = `confirm ${not}macOS has not allowed AvaNevis to record desktop audio. Allow it in System Settings > Privacy & Security, then try again.`;
  const mic = `alert ${not}The microphone could not be opened. Check that it is connected, that no other app is using it and that Windows lets desktop apps use the microphone, then try again.`;
  for (const [answer, options, after] of [
    [failed('PERMISSION_DENIED', 'Screen capture was denied'), { platform: 'MacIntel' }, [denied, 'open settings screen']],
    [failed('PERMISSION_DENIED', 'Screen capture was denied'), { platform: 'MacIntel', confirm: false }, [denied]],
    [failed('MIC_START_FAILED', 'Failed to open microphone stream (device 3): [Errno -9996] Invalid input device'), { platform: 'Win32' }, [mic]],
    // A word such as "device" or "access" decides nothing.
    [failed('RECORDER_FAILED', 'Recorder failed: access to the device list failed'), { platform: 'MacIntel' }, [unknown]],
    [failed('RECORDER_FAILED', 'Recorder failed: [Errno 28] No space left on device'), {}, [`alert ${not}Storage is full. Free some space, then try again.`]],
    [{ success: false, code: 'RECORDING_SCAN_IN_PROGRESS', message: 'A scan is running.' }, {}, [`alert ${not}A scan is running.`]],
    [new Error("Error invoking remote method 'start-recording': TypeError: x is not a function"), {}, [unknown]],
  ]) {
    const { trace, end } = await run({ answers: { start: [new Error('First.'), answer] }, ...options });
    const raw = answer.message;
    // A call that was rejected is not answered, so the countdown ends with the failure.
    const told = before(raw).filter((entry) => !(answer instanceof Error) || entry !== 'countdown cancelled' || raw === undefined);
    assert.deepEqual([trace, end], [[...told, ...after, 'state idle'], IDLE], `${raw} ${JSON.stringify(options)}`);
  }
  const silent = await run({ answers: { start: [new Error('First.'), new Error('')] } });
  assert.ok(silent.trace.includes('error: Recording failed after 2 attempts: Unknown error'));
});

test('Discard during a second attempt reaches the recorder, whatever session the failed first attempt named', async () => {
  const reply = Promise.withResolvers();
  const page = open({ answers: { start: [{ success: false, sessionId: 's3' }, reply.promise] } });
  // Main records already, and its answer to the second start is still on its way.
  page.page.electronAPI.getRecordingState = async () => ({ state: 'recording', sessionId: 's4' });
  const started = page.page.startRecording('mic-and-desktop');
  const starts = () => page.trace.filter((entry) => entry[0] === 'start').length;
  for (let turn = 0; turn < 50 && starts() < 2; turn += 1) await settle();
  assert.equal(starts(), 2);

  void page.page.discardRecording();
  await settle();
  const question = page.document.body.querySelector('.question-dialog');
  question.querySelectorAll('button').find((button) => button.textContent === 'Discard recording').click();
  await settle();
  assert.deepEqual(page.trace.filter((entry) => entry[0] === 'cancel'), [['cancel', { sessionId: null }]]);

  reply.resolve({ success: false, cancelled: true });
  await started;
});

test('Discard during the wait before a second attempt is not lost when that attempt begins first', async () => {
  const reply = Promise.withResolvers();
  const main = Promise.withResolvers();
  let page;
  const during = { wait: () => { void page.page.discardRecording(); } };
  page = open({ during, answers: { start: [{ success: false, sessionId: 's3' }, reply.promise] } });
  // Main answers the question about its state only after the second attempt has begun.
  page.page.electronAPI.getRecordingState = () => main.promise;
  const started = page.page.startRecording('mic-and-desktop');
  const starts = () => page.trace.filter((entry) => entry[0] === 'start').length;
  for (let turn = 0; turn < 50 && starts() < 2; turn += 1) await settle();
  assert.equal(starts(), 2);

  main.resolve({ state: 'starting' });
  await settle();
  assert.deepEqual(page.trace.filter((entry) => entry[0] === 'cancel'), [['cancel', { sessionId: null }]]);
  reply.resolve({ success: false, cancelled: true });
  await started;
  await settle();
  assert.equal(page.state()[0], 'idle');
});

test('a Mac without the part that records desktop audio is told in words about recording', () => {
  const page = open({ platform: 'MacIntel' });
  assert.equal(page.page.handleMacOSPermissionFailure({ missingDesktopAudio: true }), true);
  assert.deepEqual(page.trace, ['alert Recording did not start. The part of AvaNevis that records desktop audio is missing or does not work on this Mac.']);
});

test('a Mac that is too old for desktop audio is told to update macOS and not to reinstall', () => {
  const said = [];
  const asked = [];
  const page = open({ platform: 'MacIntel' });
  page.page.alert = (text) => { said.push(text); };
  page.page.confirm = (text) => { asked.push(text); return false; };
  assert.equal(page.page.handleMacOSPermissionFailure({ missingDesktopAudio: true, desktopAudioNeedsNewerMacOS: true }), true);
  assert.deepEqual(said, ['Recording did not start. Recording desktop audio needs macOS 13 or later.\n\nUpdate macOS, or record the microphone only.']);
  page.page.handleMacOSPermissionFailure({ missingMicrophone: true, missingDesktopAudio: true, desktopAudioNeedsNewerMacOS: true });
  assert.match(asked[0], /- Update macOS to record desktop audio \(macOS 13 or later is needed\), or record the microphone only/);
  assert.doesNotMatch(asked[0], /Reinstall/);
});

test('a start tells main the tag that was chosen before it, once the recording has its ID', async () => {
  const told = [];
  const page = open();
  page.page.electronAPI.startRecording = async () => ({ success: true, sessionId: 9, startedAt: 5000 });
  page.page.electronAPI.setRecordingTag = async (request) => { told.push({ ...request }); return { success: true }; };
  await page.start();
  assert.deepEqual(told, [{ sessionId: 9, tag: 'lecture' }]);
});
