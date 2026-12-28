'use strict';

/**
 * Every way askHistory ends once it has asked for the compute queue: waiting, the second model
 * check, the GPU gate, loading, answering and saving. Each row pins the whole trace.
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const {
  EVIDENCE, MODEL_ID, RECORDING_CHANGED, RETRIEVED, SETUP_RUNNING, STOPPED, cancel, changeOther, changeUsed, checkExit, createChatHarness, fail, nextTurn,
  readLibrary, writeLibrary,
} = require('./ask-history-harness');

const REASON = 'Stopped by the test.';
const NOT_FOUND = 'Chat thread not found.';
const WAIT = 'eligibility create-thread >retrieving sync index-lock run:two-phase retrieve:two-phase >queued queue';
const CHECK = `${WAIT} eligibility`;
const GATE = `${CHECK} cuda13`;
const LOAD = `${GATE} >loading_model exit-wait`;
const FIT = `${LOAD} memory eligibility`;
const SPAWN = `${FIT} port build-env state:loading run:server`;
const LOADED = `${SPAWN} health maps state:loaded`;
const ANSWER = `${LOADED} answer:two-phase`;
const CLI_FIT = `${GATE} exit-wait exit-wait memory eligibility`;
const CLI_LOADED = `${CLI_FIT} state:loading`;
const END_CHILD = 'abort:two-phase kill:two-phase';
const CLI_RUN = `${CLI_LOADED} ${END_CHILD} build-env run:runner answer:runner`;
const CLI_END = 'exit-wait state:unloaded slot-free';
/** A cancel tells the waiting child to stop and kills it, and the active request kills it again. */
const CANCEL_CHILD = `${END_CHILD} kill:two-phase`;
const ABORTED_START = 'state:unloading kill:server exit-wait state:unloaded';
const AGAIN = `${END_CHILD} >retrieving sync index-lock run:two-phase retrieve:two-phase`;
const REST = `${ANSWER.slice(WAIT.length)}`;
const SAVED = 'slot-free append-turn before-commit >completed settled';
const TIMED_OUT = 'Local history Q&A timed out after 10 minutes.';
const TIME_LIMIT_MS = 10 * 60 * 1000;

/** The status of the model, with a change. */
const changed = (change) => (h, options) => {
  const status = h.readStatus(options.summaryModelId);
  change(status.features.summary, h);
  return status;
};
const needsRepair = changed((summary) => { summary.runtimeOutdated = true; });
const REPAIR = {
  error: 'This model needs Repair before it can run.', code: 'SUMMARY_RUNTIME_REPAIR_REQUIRED', details: { modelId: MODEL_ID, runtimeBuild: 'b13368' },
};
const otherRuntime = changed((summary, h) => { summary.runtimeCache.runtimeArtifact = { ...h.runtimeArtifact, id: 'llama-cpp-b13999-linux' }; });
const exitWith = (code, stderr = '') => (_h, proc) => {
  if (stderr) proc.stderr.emit('data', stderr);
  proc.emit('close', code);
};
const startProbe = (then) => (h, options) => {
  options.registerProcess(h.createProcess('probe'));
  then(h);
};
/** Cancels while the action waits for this step, as a click does. */
const cancelLater = async (h) => { await nextTurn(); cancel()(h); await nextTurn(); };
/** Cancels once the first search process has ended. Before that, a cancel asks it to end a second time, which does no harm. */
const cancelAfterFirstChild = async (h) => {
  while (!h.processes['two-phase'].closed) await nextTurn(); // eslint-disable-line no-await-in-loop
  cancel()(h);
};

const EXITS = [
  // Waiting for the slot. The caller hears at once, the slot is freed when the action ends.
  ['cancelled while queued', { on: { queue: cancelLater }, error: REASON, cancelled: true, trace: `${WAIT} ${CANCEL_CHILD} >cancelled settled slot-free` }],
  // The search runs again, with a new child.
  ['another recording changes while queued', {
    on: { queue: changeOther }, result: 'answered', threads: [2], state: 'loaded/ready', trace: `${WAIT} ${AGAIN} ${REST} ${SAVED}`,
  }],
  ['the recording it found changes while queued', {
    on: { queue: changeUsed }, result: 'answered', threads: [2], state: 'loaded/ready', trace: `${WAIT} ${AGAIN} ${REST} ${SAVED}`,
  }],
  ['cancelled during the second search', {
    on: { queue: changeOther, 'sync#2': cancelAfterFirstChild }, error: REASON, cancelled: true,
    trace: `${WAIT} ${END_CHILD} >retrieving sync >cancelled settled slot-free`,
  }],
  ['a setup starts while queued', {
    on: { queue: (h) => { h.setupInFlight = true; } }, error: SETUP_RUNNING, trace: `${WAIT} slot-free >error ${END_CHILD} settled`,
  }],
  ['quit while queued', {
    on: { queue: (h) => { h.quitCommitted = true; } }, error: STOPPED, cancelled: true, trace: `${WAIT} slot-free >cancelled ${END_CHILD} settled`,
  }],

  ['a setup starts while a General chat is queued', {
    ask: { scope: { type: 'none' } }, on: { queue: (h) => { h.setupInFlight = true; } }, error: SETUP_RUNNING,
    trace: 'eligibility create-thread >queued queue slot-free >error settled',
  }],

  // The second model check.
  ['the model is gone when the slot is free', {
    on: { 'eligibility#2': changed((summary) => { summary.cache = { valid: false }; }) },
    error: 'Install or repair the Summaries & Chat add-on in Settings before using Chat.', trace: `${CHECK} slot-free >error ${END_CHILD} settled`,
  }],
  ['the runtime needs Repair when the slot is free', { on: { 'eligibility#2': needsRepair }, ...REPAIR, trace: `${CHECK} slot-free >error ${END_CHILD} settled` }],
  ['the runtime changed while queued', {
    on: { 'eligibility#2': otherRuntime }, error: 'Local Summary AI add-on changed while queued.', trace: `${CHECK} slot-free >error ${END_CHILD} settled`,
  }],
  ['another model answers when the slot is free', {
    on: { 'eligibility#2': (h) => h.readStatus('other-model') }, error: 'Local Summary AI add-on changed while queued.',
    trace: `${CHECK} slot-free >error ${END_CHILD} settled`,
  }],
  ['cancelled during the second check', {
    on: { 'eligibility#2': cancel() }, error: REASON, cancelled: true, trace: `${CHECK} ${CANCEL_CHILD} >cancelled settled slot-free`,
  }],

  // The GPU gate of Linux.
  ['there is no CUDA 13 check', {
    deps: { resolveSummaryCudaStatus: null }, error: 'Linux local Q&A requires the CUDA 13 device check.', trace: `${CHECK} slot-free >error ${END_CHILD} settled`,
  }],
  ['there is no CUDA 12 check for an old install', {
    cudaMajor: 12, deps: { resolveCudaStatusForTranscription: null }, error: 'Linux local Q&A requires the live CUDA runtime resolver.',
    trace: `${CHECK} slot-free >error ${END_CHILD} settled`,
  }],
  ['the GPU is not ready, without a reason', {
    on: { cuda13: () => ({ statusCode: 'missing' }) },
    error: 'Chat on Linux needs an NVIDIA GPU with a driver that supports CUDA 13. CPU mode is not supported.', trace: `${GATE} slot-free >error ${END_CHILD} settled`,
  }],
  // The probe is the registered child now, so it takes both kills.
  ['cancelled during the CUDA 13 check', {
    on: { cuda13: startProbe(cancel()) }, error: REASON, cancelled: true,
    trace: `${GATE} ${END_CHILD} kill:probe kill:probe >cancelled settled slot-free`,
  }],
  // Its process number may belong to another program by now.
  ['cancelled after a finished CUDA 13 check', {
    on: { cuda13: startProbe((h) => { h.processes.probe.emit('close', 0); }), memory: cancel() }, error: REASON, cancelled: true,
    trace: `${LOAD} memory ${END_CHILD} >cancelled settled slot-free`,
  }],
  ['cancelled during the CUDA 12 check', {
    cudaMajor: 12, on: { cuda12: startProbe(cancel()) }, error: REASON, cancelled: true,
    trace: `${CHECK} cuda12 ${END_CHILD} kill:probe kill:probe >cancelled settled slot-free`,
  }],
  ['there is no runtime binary', {
    server: false, binary: false, error: 'Local Q&A runtime executable could not be verified.', trace: `${GATE} slot-free >error ${END_CHILD} settled`,
  }],

  // Loading the model.
  ['the last model process does not exit', {
    on: { 'exit-wait': fail('Exit unconfirmed') }, error: 'Exit unconfirmed', state: 'release_error/exit_unconfirmed',
    trace: `${LOAD} state:release_error slot-free >error ${END_CHILD} settled`,
  }],
  ['cancelled while the last model process exits', {
    on: { 'exit-wait': cancel() }, error: REASON, cancelled: true, trace: `${LOAD} ${CANCEL_CHILD} >cancelled settled slot-free`,
  }],
  ['cancelled while the memory is read', {
    on: { memory: cancel() }, error: REASON, cancelled: true, trace: `${LOAD} memory ${CANCEL_CHILD} >cancelled settled slot-free`,
  }],
  ['cancelled during the last check', {
    on: { 'eligibility#3': cancel() }, error: REASON, cancelled: true, trace: `${FIT} ${CANCEL_CHILD} >cancelled settled slot-free`,
  }],
  ['cancelled during the last check before a one-shot run', {
    server: false, on: { 'eligibility#3': cancel() }, error: REASON, cancelled: true, trace: `${CLI_FIT} ${CANCEL_CHILD} >cancelled settled slot-free`,
  }],
  ['the model no longer fits', {
    on: { 'eligibility#3': changed((summary) => { summary.fit = { blocked: true, reason: 'Not enough memory.' }; }) }, error: 'Not enough memory.',
    trace: `${FIT} slot-free >error ${END_CHILD} settled`,
  }],
  ['the runtime needs Repair before the load', { on: { 'eligibility#3': needsRepair }, ...REPAIR, trace: `${FIT} slot-free >error ${END_CHILD} settled` }],
  ['the runtime changed before the load', {
    on: { 'eligibility#3': otherRuntime }, error: 'The selected Chat model changed or no longer fits. Check Settings and retry.',
    trace: `${FIT} slot-free >error ${END_CHILD} settled`,
  }],
  ['another model answers before the load', {
    on: { 'eligibility#3': (h) => h.readStatus('other-model') }, error: 'The selected Chat model changed or no longer fits. Check Settings and retry.',
    trace: `${FIT} slot-free >error ${END_CHILD} settled`,
  }],
  ['there is no free port', { on: { port: fail('No port') }, error: 'No port', trace: `${FIT} port slot-free >error ${END_CHILD} settled` }],
  ['the server cannot be started', {
    on: { 'run:server': fail('spawn EAGAIN') }, error: 'spawn EAGAIN', state: 'unloaded/spawn_failed',
    trace: `${SPAWN} state:unloaded slot-free >error ${END_CHILD} settled`,
  }],
  ['the server exits during the start', {
    on: { health: (h) => { h.processes.server.emit('close', 1); return false; } }, error: 'Local Q&A model server exited during startup.',
    state: 'unloaded/process_exited_1', trace: `${SPAWN} health state:unloaded exit-wait slot-free >error ${END_CHILD} settled`,
  }],
  ['the server is never ready', {
    deps: { serverStartupTimeoutMs: 20 }, on: { health: () => false }, error: 'Timed out waiting for local Q&A model server to finish loading.',
    state: 'unloaded/startup_aborted', trace: `${SPAWN} health ${ABORTED_START} slot-free >error ${END_CHILD} settled`,
  }],
  ['cancelled while the server starts', {
    on: { health: cancel() }, error: REASON, cancelled: true, state: 'unloaded/startup_aborted',
    trace: `${SPAWN} health ${CANCEL_CHILD} >cancelled state:unloading settled kill:server exit-wait state:unloaded slot-free`,
  }],
  // The server is ready, so it stays loaded for the next question.
  ['another recording changes during the load', {
    on: { health: changeOther }, result: 'answered', threads: [2], state: 'loaded/ready', trace: `${LOADED} ${AGAIN} answer:two-phase ${SAVED}`,
  }],
  ['the recording it found changes during the load', {
    on: { health: changeUsed }, result: 'answered', threads: [2], state: 'loaded/ready', trace: `${LOADED} ${AGAIN} answer:two-phase ${SAVED}`,
  }],
  ['cancelled as the server gets ready', {
    on: { maps: cancel() }, error: REASON, cancelled: true, state: 'loaded/ready', trace: `${SPAWN} health maps ${CANCEL_CHILD} >cancelled state:loaded settled slot-free`,
  }],

  // The answer from the server.
  ['the answer fails', {
    on: { answer: exitWith(1, 'ERROR: The model quit.\n') }, error: 'The model quit.', state: 'loaded/ready', trace: `${ANSWER} slot-free >error settled`,
  }],
  ['the server dies during the answer', {
    on: { answer: (h, proc) => { h.processes.server.emit('close', 9); exitWith(1, 'ERROR: Lost the server.\n')(h, proc); } },
    error: 'Lost the server.', state: 'unloaded/process_exited_9', trace: `${ANSWER} state:unloaded slot-free >error settled`,
  }],
  ['cancelled during the answer', {
    on: { answer: cancel() }, error: REASON, cancelled: true, state: 'loaded/ready', trace: `${ANSWER} kill:two-phase kill:two-phase >cancelled settled slot-free`,
  }],
  ['the model is unloaded during the answer', {
    on: { answer: (h) => { void h.service.unloadModel('manual'); } }, error: 'Response generation stopped because the local model is unloading.', cancelled: true,
    state: 'unloaded/manual',
    trace: `${ANSWER} kill:two-phase kill:two-phase state:unloading >cancelled kill:server settled slot-free exit-wait state:unloaded`,
  }],

  // The answer from a one-shot runner.
  ['the last model process does not exit before a one-shot run', {
    server: false, on: { 'exit-wait#2': fail('Exit unconfirmed') }, error: 'Exit unconfirmed', state: 'release_error/exit_unconfirmed',
    trace: `${GATE} exit-wait exit-wait state:release_error slot-free >error ${END_CHILD} settled`,
  }],
  ['another recording changes as a one-shot run starts', {
    server: false, on: { 'state:loading': changeOther }, result: 'answered', threads: [2], state: 'unloaded/cli_turn_finished',
    trace: `${CLI_LOADED} ${AGAIN} ${END_CHILD} build-env run:runner answer:runner ${CLI_END} append-turn before-commit >completed settled`,
  }],
  ['the recording it uses changes while the environment is built', {
    server: false, on: { 'build-env': changeUsed }, error: RECORDING_CHANGED, state: 'unloaded/cli_turn_finished',
    trace: `${CLI_LOADED} ${END_CHILD} build-env state:unloaded slot-free >error settled`,
  }],
  ['a one-shot run fails', {
    server: false, on: { answer: exitWith(1) }, error: 'history_qa.qa_runner exited with code 1.', state: 'unloaded/cli_turn_finished',
    trace: `${CLI_RUN} ${CLI_END} >error settled`,
  }],
  ['cancelled during a one-shot run', {
    server: false, on: { answer: cancel() }, error: REASON, cancelled: true, state: 'unloaded/cli_turn_finished',
    trace: `${CLI_RUN} kill:runner kill:runner >cancelled settled ${CLI_END}`,
  }],

  // The save.
  ['the recording it uses changes during the answer', {
    on: { answer: (h) => { changeUsed(h); return 'reply'; } }, error: RECORDING_CHANGED, state: 'loaded/ready', trace: `${ANSWER} slot-free >error settled`,
  }],
  ['the recording it uses is deleted during the answer', {
    on: { answer: (h) => { writeLibrary(h, readLibrary(h).filter(({ id }) => id !== 'm1')); h.generation += 1; return 'reply'; } },
    error: RECORDING_CHANGED, state: 'loaded/ready', trace: `${ANSWER} slot-free >error settled`,
  }],
  ['the library cannot be read after a change during the answer', {
    on: { answer: (h) => { fs.writeFileSync(path.join(h.tmpDir, 'recordings', 'meetings.json'), '['); h.generation += 1; return 'reply'; } },
    error: RECORDING_CHANGED, state: 'loaded/ready', trace: `${ANSWER} slot-free >error settled`,
  }],
  ['another recording changes during the answer', {
    on: { answer: (h) => { changeOther(h); return 'reply'; } }, result: 'answered', threads: [2], state: 'loaded/ready', trace: `${ANSWER} ${SAVED}`,
  }],
  ['quit during the answer', {
    on: { answer: (h) => { h.quitCommitted = true; return 'reply'; } }, error: STOPPED, cancelled: true, state: 'loaded/ready',
    trace: `${ANSWER} slot-free >cancelled settled`,
  }],
  ['the thread is deleted during the answer', {
    before: async (h) => ({ threadId: (await h.store.createThread()).id }),
    on: { 'append-turn': async (h) => { await h.store.deleteThread((await h.store.listThreads())[0].id); } }, error: NOT_FOUND, eventThread: true,
    state: 'loaded/ready', trace: `${ANSWER} slot-free append-turn >error settled`.replace('eligibility create-thread', 'get-thread eligibility'),
  }],
  ['the store is corrupt at the save of a new chat', {
    on: { 'append-turn': (h) => { fs.mkdirSync(h.store.getChatDir(), { recursive: true }); fs.writeFileSync(h.store.getThreadsPath(), '{'); } },
    result: 'answered', threads: [2], state: 'loaded/ready', trace: `${ANSWER} slot-free append-turn before-commit >completed settled`,
  }],
  ['the save fails', {
    on: { 'append-turn': fail('ENOSPC') }, error: 'ENOSPC', state: 'loaded/ready', trace: `${ANSWER} slot-free append-turn >error settled`,
  }],
  ['the save fails after a cancel', {
    on: { 'append-turn': (h) => { cancel()(h); fail('ENOSPC')(); } }, error: REASON, cancelled: true, state: 'loaded/ready',
    trace: `${ANSWER} slot-free append-turn >cancelled settled`,
  }],
  // The runner is done, so there is no child left to kill.
  ['cancelled just before the commit', {
    on: { 'before-commit': cancel() }, error: REASON, cancelled: true, state: 'loaded/ready', trace: `${ANSWER} slot-free append-turn before-commit >cancelled settled`,
  }],
  ['the recording it uses changes just before the commit', {
    on: { 'before-commit': changeUsed }, error: RECORDING_CHANGED, state: 'loaded/ready', trace: `${ANSWER} slot-free append-turn before-commit >error settled`,
  }],

  // The answers.
  ['the server answers', { result: 'answered', threads: [2], state: 'loaded/ready', trace: `${ANSWER} slot-free append-turn before-commit >completed settled` }],
  ['the server answers on macOS', {
    platform: 'darwin', result: 'answered', threads: [2], state: 'loaded/ready',
    trace: `${CHECK} >loading_model exit-wait memory eligibility port state:loading run:server health state:loaded answer:two-phase slot-free append-turn before-commit >completed settled`,
  }],
  ['a one-shot run answers', {
    server: false, result: 'answered', threads: [2], state: 'unloaded/cli_turn_finished', trace: `${CLI_RUN} ${CLI_END} append-turn before-commit >completed settled`,
  }],
  ['the exit of a one-shot run is not confirmed', {
    server: false, on: { 'exit-wait#3': fail('Exit unconfirmed') }, result: 'answered', threads: [2], state: 'release_error/exit_unconfirmed',
    trace: `${CLI_RUN} exit-wait state:release_error slot-free append-turn before-commit >completed settled`,
  }],
  ['the waiting child ends while queued', {
    on: { queue: async (h) => { h.processes['two-phase'].emit('close', 0); await nextTurn(); } }, result: 'answered', threads: [2], state: 'loaded/ready',
    trace: `${LOADED} build-env run:runner answer:runner slot-free append-turn before-commit >completed settled`,
  }],
  ['the citations of the answer do not verify', {
    answer: { status: 'verification_failed', failureReason: 'missing_citations', answerMarkdown: 'Unverified.', citations: [], inspectedSources: RETRIEVED.evidence },
    result: 'verification_failed', threads: [2], state: 'loaded/ready', trace: `${ANSWER} slot-free append-turn before-commit >completed settled`,
  }],
  // Only the checksum decides whether a llama-server is used on Linux.
  ['the llama-server has the right size and a wrong checksum', {
    pin: { sha256: '0'.repeat(64) }, result: 'answered', threads: [2], state: 'unloaded/cli_turn_finished',
    trace: `${CLI_RUN} ${CLI_END} append-turn before-commit >completed settled`,
  }],
  ['the llama-server has the right checksum and a wrong size', {
    pin: { sizeBytes: 7 }, result: 'answered', threads: [2], state: 'unloaded/cli_turn_finished', trace: `${CLI_RUN} ${CLI_END} append-turn before-commit >completed settled`,
  }],
  ['the llama-server belongs to an unknown runtime', {
    pin: { runtimeId: 'another-runtime' }, result: 'answered', threads: [2], state: 'unloaded/cli_turn_finished',
    trace: `${CLI_RUN} ${CLI_END} append-turn before-commit >completed settled`,
  }],
];

for (const [name, { ask, error, code, details, cancelled, result, before, threads = [], eventThread, state, trace, ...options }] of EXITS) {
  test(`askHistory in the queue: ${name}`, async (t) => {
    const h = createChatHarness(t, options);
    const threadOptions = before ? await before(h) : {};
    const outcome = await h.ask({ ...threadOptions, ...ask });
    await checkExit(h, outcome, { error, code, details, cancelled, result, threads, eventThread, state, trace });
  });
}

// The time counts from the moment the slot is free, for loading and answering together.
for (const [name, { on, state, trace }] of [
  ['the time runs out while the server starts', {
    on: (tick) => ({ health: () => { tick(TIME_LIMIT_MS); return false; } }), state: 'unloaded/startup_aborted',
    trace: `${SPAWN} health kill:nothing ${ABORTED_START} slot-free >error ${END_CHILD} settled`,
  }],
  ['the time runs out during the answer', {
    on: (tick) => ({ maps: () => tick(1000), answer: () => tick(TIME_LIMIT_MS - 1000) }), state: 'loaded/ready',
    trace: `${ANSWER} kill:two-phase kill:two-phase slot-free >error settled`,
  }],
]) {
  test(`askHistory in the queue: ${name}`, async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const h = createChatHarness(t, { on: on((ms) => { t.mock.timers.tick(ms); }) });
    await checkExit(h, await h.ask(), { error: TIMED_OUT, threads: [], state, trace });
  });
}

test('a one-shot answer may take as long as the queue slot', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const h = createChatHarness(t, { server: false, on: { answer: () => { t.mock.timers.tick(TIME_LIMIT_MS - 1); return 'reply'; } } });
  assert.equal((await h.ask()).result.status, 'answered');
});

test('a loaded server is stopped before a one-shot run', async (t) => {
  const h = createChatHarness(t);
  await h.ask();
  fs.rmSync(path.join(h.runtimeDir, 'extract', 'llama-server'));
  h.trace.length = 0;
  assert.equal((await h.ask()).result.status, 'answered');
  assert.deepEqual(h.trace.slice(h.trace.indexOf('cuda13'), h.trace.indexOf('run:runner')), [
    'cuda13', 'state:unloading', 'kill:server', 'exit-wait', 'state:unloaded', 'exit-wait', 'memory', 'eligibility', 'state:loading',
    'abort:two-phase', 'kill:two-phase', 'build-env',
  ]);
});

test('the answer after a second search uses and cites what that search found', async (t) => {
  let searches = 0;
  const later = { ...EVIDENCE, meetingId: 'm2', excerpt: 'Moved to December 9.' };
  const h = createChatHarness(t, {
    on: {
      queue: changeOther,
      retrieve: (_h, proc) => {
        searches += 1;
        proc.stdout.emit('data', `${JSON.stringify({ evidence: [searches === 1 ? EVIDENCE : later], searchedMeetingCount: searches })}\n`);
      },
    },
    answer: { status: 'answered', answerMarkdown: 'December 9 [E1].', citations: [later] },
  });
  const { result } = await h.ask();
  assert.deepEqual(h.requestFor('answer').evidence, [later]);
  assert.equal(result.searchedMeetingCount, 2);
});

test('a second search that finds nothing loads no model', async (t) => {
  let searches = 0;
  const h = createChatHarness(t, {
    on: {
      queue: changeOther,
      retrieve: (_h, proc) => {
        searches += 1;
        proc.stdout.emit('data', `${JSON.stringify({ evidence: searches === 1 ? [EVIDENCE] : [], searchedMeetingCount: 1 })}\n`);
        if (searches === 2) proc.emit('close', 0);
      },
    },
  });
  await checkExit(h, await h.ask(), {
    result: 'no_matching_excerpts', threads: [2], trace: `${WAIT} ${AGAIN} ${SAVED}`,
  });
});

test('after a failed launch the next question starts the server', async (t) => {
  const h = createChatHarness(t, { on: { 'run:server#1': fail('spawn EAGAIN') } });
  assert.equal((await h.ask()).error.message, 'spawn EAGAIN');
  assert.equal(h.service.hasLoadedOrActiveWork(), false);
  assert.equal((await h.ask()).result.status, 'answered');
});

test('a forced shutdown ends the whole process group of the server and of the question', async (t) => {
  let waiting;
  const answering = new Promise((resolve) => { waiting = resolve; });
  const h = createChatHarness(t, { on: { answer: () => { waiting(); } } });
  const pending = h.ask();
  await answering;
  const signals = [];
  t.mock.method(process, 'kill', (pid, signal) => { signals.push([pid, signal]); });
  for (const label of ['server', 'two-phase']) h.processes[label].avanevisProcessGroup = true;
  h.service.forceKillOnShutdown();
  assert.deepEqual(signals, ['two-phase', 'server'].map((label) => [-h.processes[label].pid, 'SIGKILL']));
  assert.equal((await pending).error.name, 'AbortError');
});

test('askHistory runs in the queue it is given', async (t) => {
  const h = createChatHarness(t);
  const given = [];
  const { result } = await h.ask({}, { runQueuedCompute: (action) => { given.push('given'); return action(); } });
  assert.equal(result.status, 'answered');
  assert.deepEqual(given, ['given']);
  assert.equal(h.trace.includes('queue'), false);
});

test('a second question asked after a cancel is not touched by the first one, which still holds the slot', { timeout: 20000 }, async (t) => {
  // The first question ends before the second one is asked.
  let askSecond;
  const second = new Promise((resolve) => { askSecond = resolve; });
  const h = createChatHarness(t, {
    on: { 'health#1': async (harness) => { await cancelLater(harness); askSecond(harness.service.askHistory({ question: 'And now?' })); return false; } },
  });
  const first = await h.ask({}, undefined, { alsoWaitFor: () => second });
  assert.equal(first.error.message, REASON);
  const result = await second;
  assert.equal(result.status, 'answered');
  assert.deepEqual((await h.readThreads()).map((thread) => thread.messages.length), [2]);
});
