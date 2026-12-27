'use strict';

/**
 * Every way askHistory ends before it asks for the compute queue: refusals, eligibility, the
 * thread, the index and the retrieval. Each row pins the whole trace.
 */

const assert = require('node:assert/strict');
const test = require('node:test');
const {
  MODEL_ID, SETUP_RUNNING, STOPPED, cancel, changeOther, changeUsed, checkExit, createChatHarness, fail, nextTurn,
} = require('./ask-history-harness');

const REASON = 'Stopped by the test.';
const THREAD = 'eligibility create-thread';
const SEARCH = `${THREAD} >retrieving sync index-lock`;
const RETRIEVE = `${SEARCH} run:two-phase retrieve:two-phase`;
const END_CHILD = 'abort:two-phase kill:two-phase';
const NO_MATCH = { evidence: [], searchedMeetingCount: 2 };
const AGAIN = '>retrieving sync index-lock run:two-phase retrieve:two-phase';
const NO_MATCH_SAVED = 'append-turn before-commit >completed settled';
/** Runs the hook the first time and lets the process reply after that. */
const once = (hook) => {
  let done = false;
  return (...args) => { if (done) return 'reply'; done = true; return hook(...args); };
};
const NOT_FOUND = 'Chat thread not found.';
const INVALID_MODEL = 'Invalid Chat model selection.';

/** Starts with one stored thread and asks in it. */
const inThread = (modelId = null) => async (h) => {
  const thread = await h.store.createThread({ modelId });
  return { threadId: thread.id };
};
const notReady = (extra = {}) => (h, options) => {
  const status = h.readStatus(options.summaryModelId);
  Object.assign(status.features.summary, { cache: { valid: false }, ...extra });
  return status;
};

const EXITS = [
  // Refused before anything is reserved: no event and no step.
  ['quit is committed', { quitCommitted: true, error: 'Cannot answer questions while the app is quitting.', event: false, threads: [], trace: 'settled' }],
  ['the question is only spaces', { ask: { question: ' \n ' }, error: 'Enter a question to search your recordings.', event: false, threads: [], trace: 'settled' }],
  ['the question is not text', { ask: { question: 7 }, error: 'Enter a question to search your recordings.', event: false, threads: [], trace: 'settled' }],
  ['the scope is invalid', { ask: { scope: { type: 'galaxy' } }, error: 'Invalid chat scope type.', event: false, threads: [], trace: 'settled' }],

  // Refused before a thread exists.
  ['an add-on setup is running', { setupInFlight: true, error: SETUP_RUNNING, threads: [], trace: '>error settled' }],
  ['the new chat names an unknown model', { knownModels: [MODEL_ID], ask: { threadModelId: 'nope' }, error: INVALID_MODEL, threads: [], trace: '>error settled' }],
  ['the new chat model is not text', { ask: { threadModelId: 7 }, error: INVALID_MODEL, threads: [], trace: '>error settled' }],
  ['the thread does not exist', { ask: { threadId: 'gone' }, error: NOT_FOUND, threads: [], trace: 'get-thread >error settled' }],
  ['cancelled while the thread is read', {
    before: inThread(), on: { 'get-thread': cancel() }, error: REASON, cancelled: true, threads: [0],
    trace: 'get-thread eligibility >cancelled settled',
  }],
  ['cancelled during the eligibility check', { on: { eligibility: cancel() }, error: REASON, cancelled: true, threads: [], trace: 'eligibility >cancelled settled' }],
  ['the eligibility check fails', { on: { eligibility: fail('Manifest broken') }, error: 'Manifest broken', threads: [], trace: 'eligibility >error settled' }],
  ['the model is not installed', {
    on: { eligibility: notReady() }, error: 'Install or repair the Summaries & Chat add-on in Settings before using Chat.', threads: [],
    trace: 'eligibility >error settled',
  }],
  ['the new chat names a retired model that is not installed', {
    knownModels: [MODEL_ID], retiredModels: { old: { id: 'old' } }, on: { eligibility: notReady() }, ask: { threadModelId: 'old' },
    error: INVALID_MODEL, threads: [], trace: 'eligibility >error settled',
  }],
  ['the runtime needs Repair', {
    on: { eligibility: notReady({ runtimeOutdated: true, cache: { valid: true, installed: true } }) },
    error: 'This model needs Repair before it can run.', code: 'SUMMARY_RUNTIME_REPAIR_REQUIRED',
    details: { modelId: MODEL_ID, runtimeBuild: 'b13368' }, threads: [], trace: 'eligibility >error settled',
  }],
  ['another model answered the check', {
    on: { eligibility: (h) => h.readStatus('other-model') }, ask: { threadModelId: MODEL_ID },
    error: 'The selected Chat model is unavailable. Choose another model in Settings.', threads: [], trace: 'eligibility >error settled',
  }],
  ['the picker showed another model', {
    ask: { modelId: 'other-model' }, error: 'The Chat model changed. Review the model selection and retry.', threads: [],
    trace: 'eligibility >error settled',
  }],
  ['the migrated model cannot be saved', {
    before: inThread('old'), retiredModels: { old: { id: 'old', replacedByModelId: MODEL_ID } },
    on: { 'eligibility#1': notReady({ cache: { valid: false, installed: false } }), 'update-model': fail('EACCES') },
    error: 'EACCES', threads: [0], trace: 'get-thread eligibility eligibility update-model >error settled',
  }],

  // From here on the question has a new thread. It is stored with its first answer.
  ['cancelled while the thread is created', {
    on: { 'create-thread': cancel() }, error: REASON, cancelled: true, threads: [], trace: `${THREAD} >cancelled settled`,
  }],
  ['quit while the thread is created', {
    on: { 'create-thread': (h) => { h.quitCommitted = true; } }, error: STOPPED, cancelled: true, threads: [], trace: `${THREAD} >cancelled settled`,
  }],
  ['a setup starts while the thread is created', {
    on: { 'create-thread': (h) => { h.setupInFlight = true; } }, error: SETUP_RUNNING, threads: [], trace: `${THREAD} >error settled`,
  }],
  ['a setup starts while the thread of a General chat is created', {
    on: { 'create-thread': (h) => { h.setupInFlight = true; } }, ask: { scope: { type: 'none' } }, error: SETUP_RUNNING, threads: [],
    trace: `${THREAD} >error settled`,
  }],

  // The index.
  ['the index cannot be synced', {
    on: { sync: fail('database disk image is malformed') }, error: 'database disk image is malformed', threads: [],
    trace: `${THREAD} >retrieving sync >error settled`,
  }],
  ['cancelled during the sync', {
    on: { sync: cancel() }, error: REASON, cancelled: true, threads: [], trace: `${THREAD} >retrieving sync >cancelled settled`,
  }],
  ['the index lock is busy', {
    on: { 'index-lock': fail('Previous history operation is still stopping; please retry.') },
    error: 'Previous history operation is still stopping; please retry.', threads: [], trace: `${SEARCH} >error settled`,
  }],
  ['cancelled before the index lock', { on: { 'index-lock': cancel() }, error: REASON, cancelled: true, threads: [], trace: `${SEARCH} >cancelled settled` }],

  // The retrieval.
  ['Python cannot be started', { on: { 'run:two-phase': fail('spawn EAGAIN') }, error: 'spawn EAGAIN', threads: [], trace: `${SEARCH} run:two-phase >error settled` }],
  ['the retrieval exits with an error', {
    on: { retrieve: (_h, proc) => { proc.stderr.emit('data', 'ERROR: The index is corrupt.\n'); proc.emit('close', 1); } },
    error: 'The index is corrupt.', threads: [], trace: `${RETRIEVE} >error settled`,
  }],
  ['the retrieval answers something else', {
    on: { retrieve: (_h, proc) => { proc.stdout.emit('data', '{"evidence":\n'); } },
    error: 'Failed to parse history_qa.qa_runner output: Unexpected end of JSON input', threads: [], trace: `${RETRIEVE} >error ${END_CHILD} settled`,
  }],
  ['the retrieval never answers', {
    deps: { retrievalTimeoutMs: 20 }, on: { retrieve: () => {} }, error: 'history_qa.retrieval timed out.', threads: [],
    trace: `${RETRIEVE} kill:two-phase retain:two-phase repair-index >error ${END_CHILD} settled`,
  }],
  ['cancelled during the retrieval', {
    on: { retrieve: cancel() }, error: REASON, cancelled: true, threads: [],
    trace: `${RETRIEVE} kill:two-phase kill:two-phase >cancelled ${END_CHILD} settled`,
  }],
  // A changed library is searched again, also when the recording that was found changed.
  ...[['another recording', changeOther], ['the recording it finds', changeUsed]].flatMap(([what, change]) => [
    [`${what} changes during the sync`, {
      retrieval: NO_MATCH, on: { 'sync#1': change }, result: 'no_matching_excerpts', threads: [2], trace: `${RETRIEVE} ${AGAIN} ${NO_MATCH_SAVED}`,
    }],
    [`${what} changes during the retrieval`, {
      retrieval: NO_MATCH, on: { retrieve: once((h) => { change(h); return 'reply'; }) }, result: 'no_matching_excerpts', threads: [2],
      trace: `${RETRIEVE} ${AGAIN} ${NO_MATCH_SAVED}`,
    }],
  ]),
  ['the library keeps changing', {
    retrieval: NO_MATCH, on: { sync: changeOther }, result: 'no_matching_excerpts', threads: [2], trace: `${RETRIEVE} ${AGAIN} ${AGAIN} ${NO_MATCH_SAVED}`,
  }],

  // The answer without evidence. It never asks for the queue.
  ['nothing matches', { retrieval: NO_MATCH, result: 'no_matching_excerpts', threads: [2], trace: `${RETRIEVE} append-turn before-commit >completed settled` }],
  ['nothing matches and the save fails', {
    retrieval: NO_MATCH, on: { 'append-turn': fail('ENOSPC') }, error: 'ENOSPC', threads: [], trace: `${RETRIEVE} append-turn >error settled`,
  }],
  // The only kill of the child here is the one in cancelActiveQuestion, through the active request.
  ['nothing matches and the save is cancelled', {
    retrieval: NO_MATCH, on: { 'before-commit': cancel() }, error: REASON, cancelled: true, threads: [],
    trace: `${RETRIEVE} append-turn before-commit kill:two-phase >cancelled settled`,
  }],
  ['nothing matches and the library changes before the save', {
    retrieval: NO_MATCH, on: { 'before-commit': changeOther }, result: 'no_matching_excerpts', threads: [2],
    trace: `${RETRIEVE} ${NO_MATCH_SAVED}`,
  }],
  ['nothing matches in the separate retrieval call', {
    stdinWritable: false, retrieval: NO_MATCH, result: 'no_matching_excerpts', threads: [2],
    trace: `${SEARCH} run:two-phase run:retrieval retrieve:retrieval append-turn before-commit >completed settled`,
  }],
];

for (const [name, { ask, before, quitCommitted, setupInFlight, error, code, details, cancelled, result, event, threads, trace, ...options }] of EXITS) {
  test(`askHistory before the queue: ${name}`, async (t) => {
    const h = createChatHarness(t, options);
    Object.assign(h, { quitCommitted: Boolean(quitCommitted), setupInFlight: Boolean(setupInFlight) });
    const threadOptions = before ? await before(h) : {};
    const outcome = await h.ask({ ...threadOptions, ...ask });
    await checkExit(h, outcome, { error, code, details, cancelled, result, event, threads, trace });
  });
}

for (const stdinWritable of [true, false]) {
  test(`the retrieval has 30 seconds: ${stdinWritable ? 'two-phase' : 'separate call'}`, async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const wait = (ms, reply) => () => { t.mock.timers.tick(ms); return reply; };
    const inTime = createChatHarness(t, { stdinWritable, retrieval: NO_MATCH, on: { retrieve: wait(29_999, 'reply') } });
    assert.equal((await inTime.ask()).result.status, 'no_matching_excerpts');
    const late = createChatHarness(t, { stdinWritable, on: { retrieve: wait(30_000) } });
    assert.equal((await late.ask()).error.message, 'history_qa.retrieval timed out.');
  });
}

test('a cancelled retrieval whose child does not exit is a cancel, and is told at once', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const h = createChatHarness(t, {
    neverExits: ['two-phase'], on: { retrieve: (harness) => { cancel()(harness); t.mock.timers.tick(30 * 1000); } },
  });
  await checkExit(h, await h.ask(), {
    error: REASON,
    cancelled: true,
    threads: [],
    trace: `eligibility create-thread >retrieving sync index-lock run:two-phase retrieve:two-phase
      kill:two-phase kill:two-phase kill:two-phase retain:two-phase >cancelled abort:two-phase kill:two-phase settled`,
  });
});

test('Stop works during an index sync that takes long', async (t) => {
  let finishSync;
  const h = createChatHarness(t, {
    on: { sync: (harness) => { setImmediate(cancel(), harness); return new Promise((resolve) => { finishSync = resolve; }); } },
  });
  const outcome = await h.ask();
  finishSync();
  await nextTurn();
  await checkExit(h, outcome, { error: REASON, cancelled: true, threads: [], trace: `${THREAD} >retrieving sync >cancelled settled` });
});

test('a cancel is reported as a cancel when something else fails at the same time', async (t) => {
  for (const step of ['eligibility', 'index-lock', 'run:two-phase']) {
    const h = createChatHarness(t, { on: { [step]: (harness) => { cancel()(harness); fail('Broken')(); } } });
    assert.equal((await h.ask()).error.message, REASON, step);
    assert.equal(h.progress().at(-1).phase, 'cancelled', step);
  }
});

test('a new chat whose question fails leaves no chat, and asking again stores one', async (t) => {
  const h = createChatHarness(t, { on: { 'sync#1': fail('Index busy') } });
  assert.equal((await h.ask()).error.message, 'Index busy');
  assert.deepEqual(await h.readThreads(), []);
  const { result } = await h.ask();
  assert.deepEqual((await h.readThreads()).map((thread) => [thread.id, thread.title, thread.messages.length]), [[result.thread.id, 'When is launch?', 2]]);
});

test('an empty chat the user already had stays when its question fails', async (t) => {
  const h = createChatHarness(t, { on: { sync: fail('Index busy') } });
  const { threadId } = await inThread()(h);
  assert.equal((await h.ask({ threadId })).error.message, 'Index busy');
  assert.deepEqual((await h.readThreads()).map((thread) => [thread.id, thread.messages.length]), [[threadId, 0]]);
});

test('an eligibility check that fails after an early cancel is not an unhandled rejection', async (t) => {
  const listeners = process.listeners('unhandledRejection');
  const unhandled = [];
  process.removeAllListeners('unhandledRejection');
  process.on('unhandledRejection', (error) => { unhandled.push(error.message); });
  try {
    const h = createChatHarness(t, { on: { 'get-thread': cancel(), eligibility: fail('Manifest broken') } });
    const { threadId } = await inThread()(h);
    const { error } = await h.ask({ threadId });
    assert.equal(error.message, REASON);
    assert.deepEqual(unhandled, []);
  } finally {
    process.removeAllListeners('unhandledRejection');
    for (const listener of listeners) process.on('unhandledRejection', listener);
  }
});
