'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { makeTempDir } = require('./temp-dir');
const { createChatThreadStore, DEFAULT_THREAD_TITLE } = require('../../src/main/chat-thread-store');

function makeStore(tmpDir) {
  return createChatThreadStore({
    app: { getPath: () => tmpDir },
    path,
    fs,
  });
}

test('chat thread store persists atomically under userData/chat and supports full CRUD + auto-title', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-chat-store-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const store = makeStore(tmpDir);
  assert.equal(store.getThreadsPath(), path.join(tmpDir, 'chat', 'threads.json'));
  assert.deepEqual(await store.listThreads(), []);

  const created = await store.createThread({
    scope: { type: 'selected_meetings', meetingIds: ['m1', 'm1', 'm2'], dateFrom: '2026-11-01' },
  });
  assert.equal(created.title, DEFAULT_THREAD_TITLE);
  assert.deepEqual(created.scope, {
    type: 'selected_meetings',
    meetingIds: ['m1', 'm2'],
    dateFrom: '2026-11-01',
    dateTo: null,
    tags: [],
  });

  const turned = await store.appendTurn(created.id, {
    question: 'What did Alice decide about December launch budgets and hiring?',
    status: 'answered',
    answerMarkdown: 'Budget approved [E1].',
    citations: [
      {
        evidenceId: 'E1',
        meetingId: 'm1',
        meetingTitle: 'Budget Sync',
        meetingDate: '2026-11-10T10:00:00',
        startSec: 90,
        endSec: 110,
        speaker: 'Alice',
        excerpt: 'Approved budget.',
        sourceTranscriptHash: 'sha256:aaa',
      },
    ],
    searchedMeetingCount: 2,
    evidenceCount: 1,
  });
  assert.match(turned.thread.title, /^What did Alice decide/);
  assert.equal(turned.thread.messages.length, 2);

  const renamed = await store.renameThread(created.id, '  Q4 Budget Thread  ');
  assert.equal(renamed.title, 'Q4 Budget Thread');

  const scoped = await store.updateThreadScope(created.id, { type: 'all' });
  assert.deepEqual(scoped.scope, {
    type: 'all',
    meetingIds: [],
    dateFrom: null,
    dateTo: null,
    tags: [],
  });

  const fetched = await store.getThread(created.id);
  assert.equal(fetched.title, 'Q4 Budget Thread');
  assert.equal(fetched.messages.length, 2);

  const listed = await store.listThreads();
  assert.equal(listed.length, 1);
  assert.equal(listed[0].messageCount, 2);

  // Re-instantiate store from disk to verify persistence.
  const reloadedStore = makeStore(tmpDir);
  assert.equal((await reloadedStore.listThreads()).length, 1);

  const del = await reloadedStore.deleteThread(created.id);
  assert.equal(del.deleted, true);
  assert.deepEqual(await reloadedStore.listThreads(), []);
});

test('chat thread store backs up corrupt threads.json and serializes concurrent writes', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-chat-corrupt-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const store = makeStore(tmpDir);
  fs.mkdirSync(store.getChatDir(), { recursive: true });
  fs.writeFileSync(store.getThreadsPath(), '{broken json!!!', 'utf8');

  assert.equal(await store.listThreads({ readOnly: true }), null);
  assert.deepEqual(fs.readdirSync(store.getChatDir()), ['threads.json']);
  assert.equal(fs.readFileSync(store.getThreadsPath(), 'utf8'), '{broken json!!!');
  assert.deepEqual(await store.listThreads(), []);
  const files = fs.readdirSync(store.getChatDir());
  assert.ok(files.some((name) => /^threads\.corrupt\.\d+\.json$/.test(name)));

  const created = await Promise.all([
    store.createThread({ title: 'First' }),
    store.createThread({ title: 'Second' }),
    store.createThread({ title: 'Third' }),
  ]);
  assert.equal(created.length, 3);
  assert.equal((await store.listThreads()).length, 3);
});

test('invalid scope is rejected and legacy invalid scope retains history but matches nothing', async () => {
  const tmpDir = makeTempDir('avanevis-chat-scope-');
  const store = createChatThreadStore({ app: { getPath: () => tmpDir }, path, fs });
  assert.throws(() => store.sanitizeScope({ type: 'unknown' }), /scope/);
  await assert.rejects(store.createThread({ scope: { type: 'unknown' } }), /scope/);
  fs.mkdirSync(path.join(tmpDir, 'chat'), { recursive: true });
  fs.writeFileSync(store.getThreadsPath(), JSON.stringify({ threads: [{ id: 'old', scope: { type: 'unknown' }, messages: [{ role: 'user', content: 'kept' }] }] }));
  const thread = await store.getThread('old');
  assert.equal(thread.messages[0].content, 'kept');
  assert.deepEqual(thread.scope.meetingIds, []);
  assert.equal(thread.scope.type, 'selected_meetings');
});

test('read and quarantine failures preserve the original store', async () => {
  const tmpDir = makeTempDir('avanevis-chat-io-');
  const dir = path.join(tmpDir, 'chat');
  fs.mkdirSync(dir);
  const target = path.join(dir, 'threads.json');
  fs.writeFileSync(target, 'broken');
  const fakeFs = { ...fs, promises: { ...fs.promises, rename: async () => { throw new Error('denied'); } } };
  const store = createChatThreadStore({ app: { getPath: () => tmpDir }, path, fs: fakeFs });
  await assert.rejects(store.createThread(), /denied/);
  assert.equal(fs.readFileSync(target, 'utf8'), 'broken');
  fakeFs.promises.readFile = async () => { throw new Error('read denied'); };
  await assert.rejects(store.createThread(), /read denied/);
  assert.equal(fs.readFileSync(target, 'utf8'), 'broken');
});

test('appendTurn rejects stale evidence before committing and removes its temp file', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'chat-stale-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const store = createChatThreadStore({ app: { getPath: () => tmpDir }, path, fs });
  const thread = await store.createThread();
  await assert.rejects(store.appendTurn(thread.id, { question: 'q', answerMarkdown: 'old' }, {
    beforeCommit() { throw new Error('stale'); },
  }), /stale/);
  assert.equal((await store.getThread(thread.id)).messages.length, 0);
  assert.deepEqual(fs.readdirSync(path.join(tmpDir, 'chat')), ['threads.json']);
});


test('a new thread is stored with its first answer, and a later turn finds it there', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chat-new-thread-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = createChatThreadStore({ app: { getPath: () => dir }, path, fs });
  const newThread = store.buildThread({ scope: { type: 'none' }, modelId: 'gemma-4-e4b' });
  await assert.rejects(store.appendTurn(newThread.id, { question: 'q', answerMarkdown: 'a' }, {
    newThread, beforeCommit() { throw new Error('stopped'); },
  }), /stopped/);
  assert.deepEqual(await store.listThreads(), []);
  await assert.rejects(store.appendTurn('another-id', { question: 'q', answerMarkdown: 'a' }, { newThread }), /not found/);
  await Promise.all([1, 2].map((n) => store.appendTurn(newThread.id, { question: `q${n}`, answerMarkdown: `a${n}` }, { newThread })));
  const threads = await store.listThreads();
  assert.deepEqual(threads.map((thread) => [thread.id, thread.title, thread.messageCount, thread.modelId]), [[newThread.id, 'q1', 4, 'gemma-4-e4b']]);
  assert.deepEqual(newThread.messages, []);
});

test('chat thread store preserves extended v3.1 failure statuses, inspectedSources, and citation tag/kind', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-chat-v31-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const store = makeStore(tmpDir);
  const thread = await store.createThread();

  const noMatch = await store.appendTurn(thread.id, {
    question: 'What happened on 05/09/2026?',
    status: 'no_matching_excerpts',
    failureReason: 'no_matching_excerpts',
    detectedDateFilter: '2026-09-05',
    retrievalMode: 'targeted',
    answerMarkdown: 'No matching excerpts were found for 2026-09-05.',
    citations: [],
    searchedMeetingCount: 4,
    evidenceCount: 0,
  });
  assert.equal(noMatch.assistantMessage.status, 'no_matching_excerpts');
  assert.equal(noMatch.assistantMessage.detectedDateFilter, '2026-09-05');
  assert.equal(noMatch.assistantMessage.retrievalMode, 'targeted');

  assert.equal('ignorePeriod' in noMatch.assistantMessage, false);

  const verFail = await store.appendTurn(thread.id, {
    question: 'Summarize points',
    status: 'verification_failed',
    failureReason: 'missing_citations',
    retrievalMode: 'overview',
    answerMarkdown: 'Unverified',
    citations: [],
    inspectedSources: [
      {
        evidenceId: 'E1',
        meetingId: 'm1',
        meetingTitle: 'Sync',
        tag: 'interview',
        kind: 'summary',
        excerpt: 'Key point',
      },
    ],
    searchedMeetingCount: 1,
    evidenceCount: 1,
  });
  assert.equal(verFail.assistantMessage.status, 'verification_failed');
  assert.equal(verFail.assistantMessage.failureReason, 'missing_citations');
  assert.equal(verFail.assistantMessage.inspectedSources[0].tag, 'interview');
  assert.equal(verFail.assistantMessage.inspectedSources[0].kind, 'summary');

  const reloaded = await makeStore(tmpDir).getThread(thread.id);
  assert.equal(reloaded.messages[1].status, 'no_matching_excerpts');
  assert.equal(reloaded.messages[3].status, 'verification_failed');
  assert.equal(reloaded.messages[3].inspectedSources[0].tag, 'interview');
});

test('a question without a match keeps whether its scope had a filter, also when the scope changes later', async () => {
  const store = makeStore(makeTempDir('avanevis-chat-scope-'));
  const created = await store.createThread({ scope: { type: 'all', tags: ['call'] } });
  const ask = (scope, status = 'no_matching_excerpts') => store.appendTurn(created.id, { question: 'Q', status, answerMarkdown: 'A', scope });
  await ask(null);
  await ask({ type: 'all' });
  await ask({ type: 'all', dateFrom: '2026-12-01' });
  await ask({ type: 'all' }, 'answered');
  await store.updateThreadScope(created.id, { type: 'all' });
  const { messages } = await store.getThread(created.id);
  assert.deepEqual(messages.filter(({ role }) => role === 'assistant').map(({ scopeFiltered }) => scopeFiltered), [true, false, true, undefined]);
});

test('a question about three periods keeps all of them', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-chat-periods-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const store = makeStore(tmpDir);
  const thread = await store.createThread();
  // Only 64 characters were kept before.
  const periods = '2026-09-01 – 2026-09-05 / 2026-10-01 – 2026-10-05 / 2026-11-01 – 2026-11-05';
  await store.appendTurn(thread.id, { question: 'q', detectedDateFilter: periods });
  assert.equal((await store.getThread(thread.id)).messages.at(-1).detectedDateFilter, periods);
});

test('chat thread store normalizes, dedupes, persists, and validates scope.tags', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-chat-tags-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const store = makeStore(tmpDir);
  const created = await store.createThread({
    scope: { type: 'all', tags: ['Voice Note', 'call', 'voice-note'] },
  });
  assert.deepEqual(created.scope.tags, ['voice-note', 'call']);

  const updated = await store.updateThreadScope(created.id, {
    type: 'selected_meetings',
    meetingIds: ['m1'],
    tags: ['Lecture / Study', 'music'],
  });
  assert.deepEqual(updated.scope, {
    type: 'selected_meetings',
    meetingIds: ['m1'],
    dateFrom: null,
    dateTo: null,
    tags: ['lecture', 'music'],
  });

  const reloaded = await makeStore(tmpDir).getThread(created.id);
  assert.deepEqual(reloaded.scope.tags, ['lecture', 'music']);

  await assert.rejects(
    store.createThread({ scope: { type: 'all', tags: ['not-a-tag'] } }),
    /Invalid chat scope tags/,
  );
  assert.throws(
    () => store.updateThreadScope(created.id, { type: 'all', tags: ['invalid'] }),
    /Invalid chat scope tags/,
  );
});

test('model preference and answer provenance survive reload independently', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-chat-model-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const store = makeStore(tmpDir);
  const thread = await store.createThread();
  assert.equal(thread.modelId, null);
  await store.updateThreadModel(thread.id, 'qwen3.5-4b-q4-k-m');
  await store.appendTurn(thread.id, {
    question: 'What happened?', answerMarkdown: 'An answer.',
    modelId: 'qwen3.5-4b-q4-k-m', modelName: 'Qwen 4B',
  });
  await store.updateThreadModel(thread.id, null);
  const reloaded = await makeStore(tmpDir).getThread(thread.id);
  assert.equal(reloaded.modelId, null);
  assert.equal(reloaded.messages[1].modelId, 'qwen3.5-4b-q4-k-m');
  assert.equal(reloaded.messages[1].modelName, 'Qwen 4B');

  const withOverride = await store.createThread({ title: 'Override', modelId: 'gemma-4-e4b' });
  assert.equal(withOverride.modelId, 'gemma-4-e4b');
  const reloadedOverride = await makeStore(tmpDir).getThread(withOverride.id);
  assert.equal(reloadedOverride.modelId, 'gemma-4-e4b');
});

test('chat thread store supports scope.type = none, chatMode, direct_full, and passageKey while keeping corrupt scope fail-closed', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-chat-general-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const store = makeStore(tmpDir);
  assert.deepEqual(store.sanitizeScope({ type: 'none' }), {
    type: 'none',
    meetingIds: [],
    dateFrom: null,
    dateTo: null,
    tags: [],
  });
  assert.deepEqual(store.sanitizeScope({ type: 'NONE', meetingIds: ['m1'], tags: ['call'], dateFrom: '2026-11-01' }), {
    type: 'none',
    meetingIds: [],
    dateFrom: null,
    dateTo: null,
    tags: [],
  });

  const generalThread = await store.createThread({ scope: { type: 'none' } });
  assert.deepEqual(generalThread.scope, {
    type: 'none',
    meetingIds: [],
    dateFrom: null,
    dateTo: null,
    tags: [],
  });

  const generalTurn = await store.appendTurn(generalThread.id, {
    question: 'Explain Python decorators',
    status: 'answered',
    chatMode: 'general',
    answerMarkdown: 'A decorator wraps a function.',
    citations: [],
    searchedMeetingCount: 0,
    evidenceCount: 0,
  });
  assert.equal(generalTurn.assistantMessage.chatMode, 'general');

  const groundedTurn = await store.appendTurn(generalThread.id, {
    question: 'Summarize the sync',
    status: 'answered',
    chatMode: 'grounded',
    retrievalMode: 'direct_full',
    answerMarkdown: 'Shipped v3.2 [E1].',
    citations: [
      {
        evidenceId: 'E1',
        meetingId: 'm1',
        meetingTitle: 'Release Sync',
        passageKey: 'm1:4',
        speaker: 'Alice',
        kind: 'transcript',
      },
    ],
    searchedMeetingCount: 1,
    evidenceCount: 1,
    scope: { type: 'all' },
  });
  assert.equal(groundedTurn.assistantMessage.chatMode, 'grounded');
  assert.equal(groundedTurn.assistantMessage.retrievalMode, 'direct_full');
  assert.equal(groundedTurn.assistantMessage.citations[0].passageKey, 'm1:4');
  assert.equal(groundedTurn.thread.scope.type, 'all');

  const cleared = await store.updateThreadScope(generalThread.id, { type: 'none' });
  assert.equal(cleared.scope.type, 'none');

  const reloaded = await makeStore(tmpDir).getThread(generalThread.id);
  assert.equal(reloaded.scope.type, 'none');
  assert.equal(reloaded.messages[1].chatMode, 'general');
  assert.equal(reloaded.messages[3].chatMode, 'grounded');
  assert.equal(reloaded.messages[3].retrievalMode, 'direct_full');
  assert.equal(reloaded.messages[3].citations[0].passageKey, 'm1:4');

  // Corrupt saved scope must still fail closed to selected_meetings [] (never elevate to 'none').
  const storePath = store.getThreadsPath();
  const disk = JSON.parse(fs.readFileSync(storePath, 'utf8'));
  disk.threads.push({ id: 'corrupt-thread', scope: { type: 'bogus_mode' }, messages: [] });
  fs.writeFileSync(storePath, JSON.stringify(disk), 'utf8');
  const recovered = await makeStore(tmpDir).getThread('corrupt-thread');
  assert.deepEqual(recovered.scope, {
    type: 'selected_meetings',
    meetingIds: [],
    dateFrom: null,
    dateTo: null,
    tags: [],
  });
});

test('the list of chats says which recordings each one cites', async () => {
  const store = makeStore(makeTempDir('avanevis-chat-cited-'));
  const citation = (evidenceId, meetingId) => ({ evidenceId, meetingId, excerpt: 'words' });
  const cited = await store.createThread({});
  await store.appendTurn(cited.id, { question: 'One?', answerMarkdown: 'Yes [E1].', citations: [citation('E1', 'm1'), citation('E2', 'm2')] });
  await store.appendTurn(cited.id, { question: 'Two?', answerMarkdown: 'Yes [E1].', citations: [citation('E1', 'm1')] });
  const asked = await store.createThread({ scope: { type: 'selected_meetings', meetingIds: ['m3'] } });
  await store.appendTurn(asked.id, { question: 'Three?', status: 'insufficient_evidence', answerMarkdown: 'No.', inspectedSources: [citation('E1', 'm3')] });
  const listed = Object.fromEntries((await store.listThreads()).map((thread) => [thread.id, thread.citedMeetingIds]));
  assert.deepEqual(listed, { [cited.id]: ['m1', 'm2'], [asked.id]: [] });
});

/** A file system whose calls can be replaced one by one, on the real one. */
function changedFs(changes, promises = {}) {
  return { ...fs, ...changes, promises: { ...fs.promises, ...promises } };
}

function storeOn(t, fsModule) {
  const dir = makeTempDir('avanevis-chat-save-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const make = (usedFs) => createChatThreadStore({ app: { getPath: () => dir }, path, fs: usedFs });
  return { chatDir: path.join(dir, 'chat'), store: make(fsModule), plainStore: make(fs) };
}

test('a short lock on the chat file loses no answer', async (t) => {
  let locks = 0;
  const lockedFs = changedFs({
    renameSync(from, to) {
      if (locks > 0) {
        locks -= 1;
        throw Object.assign(new Error('locked'), { code: 'EPERM' });
      }
      fs.renameSync(from, to);
    },
  });
  const { chatDir, store } = storeOn(t, lockedFs);
  locks = 2;
  const thread = await store.createThread();
  locks = 2;
  await store.appendTurn(thread.id, { question: 'q', answerMarkdown: 'the answer' }, { beforeCommit() {} });
  assert.equal(locks, 0);
  assert.equal((await store.getThread(thread.id)).messages[1].content, 'the answer');
  assert.deepEqual(fs.readdirSync(chatDir), ['threads.json']);
});

test('nothing runs between the last check of an answer and its save, also while the file is locked', async (t) => {
  let locks = 0;
  const events = [];
  const { store } = storeOn(t, changedFs({
    renameSync(from, to) {
      events.push(locks > 0 ? 'locked' : 'saved');
      if (locks > 0) {
        locks -= 1;
        throw Object.assign(new Error('locked'), { code: 'EBUSY' });
      }
      fs.renameSync(from, to);
    },
  }));
  const thread = await store.createThread();
  events.length = 0;
  locks = 1;
  await store.appendTurn(thread.id, { question: 'q', answerMarkdown: 'a' }, {
    beforeCommit() {
      events.push('checked');
      queueMicrotask(() => events.push('something else'));
      setImmediate(() => events.push('something else'));
    },
  });
  assert.deepEqual(events.slice(0, 3), ['checked', 'locked', 'saved']);
});

test('a save that fails leaves no text of the chats behind', async (t) => {
  const { chatDir, store } = storeOn(t, changedFs({}, {
    async open(...args) {
      const handle = await fs.promises.open(...args);
      return {
        async writeFile(body) {
          await handle.writeFile(body.slice(0, 20));
          throw Object.assign(new Error('no space'), { code: 'ENOSPC' });
        },
        sync: () => handle.sync(),
        close: () => handle.close(),
      };
    },
  }));
  await assert.rejects(store.createThread(), /no space/);
  assert.deepEqual(fs.readdirSync(chatDir), []);
});

test('the first save after a start removes what a stopped save left, and nothing else', async (t) => {
  const { chatDir, plainStore: store } = storeOn(t, fs);
  fs.mkdirSync(chatDir);
  const others = ['.threads.1.tmp', 'threads.corrupt.5.json', 'notes.tmp', '.threads.12.99.tmp.txt'];
  for (const name of ['.threads.12.99.tmp', '.threads.7.100.tmp', ...others]) fs.writeFileSync(path.join(chatDir, name), 'text');
  await store.listThreads();
  assert.equal(fs.readdirSync(chatDir).length, 6);
  await store.createThread();
  assert.deepEqual(fs.readdirSync(chatDir).sort(), [...others, 'threads.json'].sort());
});

test('the chats are on the disk before they replace the old file, and only the owner can read them', async (t) => {
  const events = [];
  const { store } = storeOn(t, changedFs({
    renameSync(from, to) {
      events.push('rename');
      if (process.platform !== 'win32') assert.equal(fs.statSync(from).mode & 0o777, 0o600);
      fs.renameSync(from, to);
    },
  }, {
    async open(...args) {
      const handle = await fs.promises.open(...args);
      return {
        writeFile: async (...rest) => { await handle.writeFile(...rest); events.push('write'); },
        sync: async () => { await handle.sync(); events.push('sync'); },
        close: () => handle.close(),
      };
    },
  }));
  await store.createThread();
  assert.deepEqual(events, ['write', 'sync', 'rename']);
});

test('a chat keeps every selected recording, and refuses more than it can use', async (t) => {
  const { store } = storeOn(t, fs);
  const ids = Array.from({ length: 5001 }, (_, index) => `recording_${index}`);
  const scope = { type: 'selected_meetings', meetingIds: ids.slice(0, 5000) };
  const thread = await store.createThread({ scope });
  assert.deepEqual((await store.getThread(thread.id)).scope.meetingIds, scope.meetingIds);
  await assert.rejects(
    async () => store.updateThreadScope(thread.id, { type: 'selected_meetings', meetingIds: ids }),
    /^Error: A chat can use at most 5,000 selected recordings\./,
  );
});
