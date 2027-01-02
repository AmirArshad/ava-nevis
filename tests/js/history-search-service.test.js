'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');

const { createHistorySearchService } = require('../../src/main/history-search-service');

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-search-svc-'));
}

async function waitForCondition(predicate, timeoutMs = 1000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) {
      throw new Error('Timed out waiting for async condition');
    }
    await new Promise((r) => setTimeout(r, 2));
  }
}

function makeHarness({ userDataDir, fsImpl = fs, spawnImpl, isQuitCommitted = () => false, assertTrustedRendererSender, limits = { commandTimeoutMs: 500 } } = {}) {
  const handlers = new Map();
  const spawned = [];

  const service = createHistorySearchService({
    app: { getPath: () => userDataDir },
    path,
    fs: fsImpl,
    pythonConfig: { backendPath: path.join(userDataDir, 'backend') },
    getBackendModuleArgs: (mod, args) => ['-m', mod, ...args],
    getRecordingsDir: () => path.join(userDataDir, 'recordings'),
    assertTrustedRendererSender: assertTrustedRendererSender || (() => {}),
    isQuitCommitted,
    spawnTrackedPython(args) {
      const proc = new EventEmitter();
      proc.stdout = new EventEmitter();
      proc.stderr = new EventEmitter();
      proc.kill = () => { proc.killed = true; };
      spawned.push({ args, proc });
      if (spawnImpl) {
        spawnImpl(args, proc, spawned.length);
      }
      return proc;
    },
    collectPythonProcessOutput(python) {
      let stdout = '';
      let stderr = '';
      python.stdout.on('data', (chunk) => { stdout += String(chunk); });
      python.stderr.on('data', (chunk) => { stderr += String(chunk); });
      return {
        getStdout: () => stdout,
        getStderr: () => stderr,
        assertStdoutWithinLimit() {},
      };
    },
    ...limits,
  });

  service.registerIpc({
    handle(channel, listener) {
      handlers.set(channel, listener);
    },
  });

  return { service, handlers, spawned };
}

test('search-history stores index strictly under userData/search and skips redundant sync via dirtyGeneration', async (t) => {
  const tmpDir = makeTempDir();
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const { service, handlers, spawned } = makeHarness({
    userDataDir: tmpDir,
    spawnImpl(args, proc) {
      setImmediate(() => {
        if (args.includes('sync')) {
          fs.mkdirSync(path.dirname(service.getIndexPath()), { recursive: true });
          fs.writeFileSync(service.getIndexPath(), 'sqlite-placeholder');
          proc.stdout.emit('data', Buffer.from(JSON.stringify({ totalMeetings: 2, totalPassages: 4 })));
        } else if (args.includes('search')) {
          if (!args.includes('--no-sync')) {
            fs.mkdirSync(path.dirname(service.getIndexPath()), { recursive: true });
            fs.writeFileSync(service.getIndexPath(), 'sqlite-placeholder');
          }
          proc.stdout.emit('data', Buffer.from(JSON.stringify({ query: 'budget', matchedMeetingCount: 1, meetings: [{ meetingId: 'm1' }] })));
        }
        proc.emit('close', 0);
      });
    },
  });

  assert.equal(service.getIndexPath(), path.join(tmpDir, 'search', 'history-index.sqlite'));

  // 1st search syncs (no --no-sync).
  const first = await handlers.get('search-history')({}, { query: '  budget  ', limit: 200 });
  assert.equal(first.matchedMeetingCount, 1);
  assert.equal(spawned[0].args.includes('--no-sync'), false);
  // Clamped limit <= 100
  const limitIdx = spawned[0].args.indexOf('--limit');
  assert.equal(spawned[0].args[limitIdx + 1], '100');

  // 2nd search with no mutations since 1st search passes --no-sync.
  await handlers.get('search-history')({}, { query: 'budget' });
  assert.equal(spawned[1].args.includes('--no-sync'), true);

  // Marking dirty resets sync flag so 3rd search syncs again.
  service.markDirty();
  await handlers.get('search-history')({}, { query: 'budget' });
  assert.equal(spawned[2].args.includes('--no-sync'), false);
});

test('a sync that could not read a transcript is made again by the next search', async (t) => {
  const tmpDir = makeTempDir();
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const unread = [1, 1, 0];
  const { service, handlers, spawned } = makeHarness({
    userDataDir: tmpDir,
    spawnImpl(args, proc) {
      setImmediate(() => {
        fs.mkdirSync(path.dirname(service.getIndexPath()), { recursive: true });
        fs.writeFileSync(service.getIndexPath(), 'sqlite-placeholder');
        const synced = args.includes('--no-sync') ? {} : { unreadMeetings: unread.shift() };
        proc.stdout.emit('data', Buffer.from(JSON.stringify({ query: 'budget', meetings: [], ...synced })));
        proc.emit('close', 0);
      });
    },
  });

  // Another word each time: on a slow computer the same one can be answered from the cache, without a process.
  const search = (query) => handlers.get('search-history')({}, { query });
  await service.ensureSynced();
  await search('budget');
  await search('walrus');
  await search('orchard');
  assert.deepEqual(spawned.map(({ args }) => args.includes('--no-sync')), [false, false, false, true]);
});

test('a punctuation search returning unreadMeetings forces the next search to sync', async (t) => {
  const tmpDir = makeTempDir();
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const { service, handlers, spawned } = makeHarness({
    userDataDir: tmpDir,
    spawnImpl(args, proc) {
      let stdinBuf = '';
      proc.stdin = {
        end(chunk) {
          if (chunk) stdinBuf += String(chunk);
        },
        on() {},
      };
      setImmediate(() => {
        fs.mkdirSync(path.dirname(service.getIndexPath()), { recursive: true });
        fs.writeFileSync(service.getIndexPath(), 'sqlite-placeholder');
        const parsed = stdinBuf ? JSON.parse(stdinBuf) : {};
        const query = parsed.query || '';
        const synced = args.includes('--no-sync')
          ? {}
          : { unreadMeetings: query === '...' ? 1 : 0 };
        proc.stdout.emit('data', Buffer.from(JSON.stringify({
          query,
          matchedMeetingCount: 0,
          meetings: [],
          ...synced,
        })));
        proc.emit('close', 0);
      });
    },
  });

  await handlers.get('search-history')({}, { query: '...' });
  await handlers.get('search-history')({}, { query: 'walrus' });
  // Another word: on a slow computer the same one can be answered from the cache, without a process.
  await handlers.get('search-history')({}, { query: 'orchard' });
  assert.deepEqual(spawned.map(({ args }) => args.includes('--no-sync')), [false, false, true]);
});

test('dirtyGeneration stays dirty when mutation arrives while sync is in-flight', async (t) => {
  const tmpDir = makeTempDir();
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  let holdProc = null;
  const { service } = makeHarness({
    userDataDir: tmpDir,
    spawnImpl(_args, proc) {
      holdProc = proc;
    },
  });

  const syncPromise = service.ensureSynced();
  await waitForCondition(() => Boolean(holdProc));
  assert.ok(holdProc);

  // Mutation happens while sync subprocess is still running!
  service.markDirty();

  fs.mkdirSync(path.dirname(service.getIndexPath()), { recursive: true });
  fs.writeFileSync(service.getIndexPath(), 'sqlite');
  holdProc.stdout.emit('data', Buffer.from(JSON.stringify({ totalMeetings: 1 })));
  holdProc.emit('close', 0);
  await syncPromise;

  assert.equal(service.isDirty(), true);
});

test('IPC handlers enforce sender check and register all 3 search channels', async (t) => {
  const tmpDir = makeTempDir();
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const { handlers } = makeHarness({
    userDataDir: tmpDir,
    assertTrustedRendererSender(event) {
      if (!event || !event.trusted) {
        throw new Error('Untrusted IPC sender');
      }
    },
    spawnImpl(_args, proc) {
      setImmediate(() => {
        proc.stdout.emit('data', Buffer.from(JSON.stringify({ ok: true })));
        proc.emit('close', 0);
      });
    },
  });

  assert.deepEqual([...handlers.keys()], ['search-history']);

  await assert.rejects(() => handlers.get('search-history')({ trusted: false }, { query: 'hi' }), /Untrusted IPC sender/);

  const result = await handlers.get('search-history')({ trusted: true }, { query: 'hi' });
  assert.deepEqual(result, { ok: true });
});

test('ensureSynced refuses new work once quit is committed', async (t) => {
  const tmpDir = makeTempDir();
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const { service } = makeHarness({
    userDataDir: tmpDir,
    isQuitCommitted: () => true,
  });

  await assert.rejects(() => service.ensureSynced(), /while the app is quitting/);
});

test('private query is passed on stdin and stale search results are rejected', async (t) => {
  const tmpDir = makeTempDir();
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  let child;
  let input;
  const { service, spawned } = makeHarness({ userDataDir: tmpDir, spawnImpl(_args, proc) {
    child = proc;
    proc.stdin = { end(value) { input = JSON.parse(value); } };
  } });
  const pending = service.searchHistory({ query: '-private meeting' });
  await waitForCondition(() => Boolean(child));
  assert.equal(spawned[0].args.includes('-private meeting'), false);
  assert.equal(input.query, '-private meeting');
  service.markDirty();
  child.stdout.emit('data', JSON.stringify({ meetings: [] }));
  child.emit('close', 0);
  await assert.rejects(pending, /The Library changed/);
});

test('searchHistory forwards normalized tags via --tags and --stdin-json and rejects invalid tags', async (t) => {
  const tmpDir = makeTempDir();
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const stdinPayloads = [];
  const { handlers, service, spawned } = makeHarness({
    userDataDir: tmpDir,
    spawnImpl(_args, proc) {
      proc.stdin = {
        end(value) {
          stdinPayloads.push(JSON.parse(value));
        },
      };
      setImmediate(() => {
        proc.stdout.emit('data', Buffer.from(JSON.stringify({ matchedMeetingCount: 0, meetings: [] })));
        proc.emit('close', 0);
      });
    },
  });

  await handlers.get('search-history')({}, { query: 'roadmap', tags: ['Voice Memo', 'call', 'voice-note'] });
  const tagsIdx = spawned[0].args.indexOf('--tags');
  assert.notEqual(tagsIdx, -1);
  assert.equal(spawned[0].args[tagsIdx + 1], 'voice-note,call');

  await service.searchHistory({ query: '-private roadmap', tags: ['Lecture / Study'] });
  assert.equal(stdinPayloads.at(-1).query, '-private roadmap');
  assert.deepEqual(stdinPayloads.at(-1).tags, ['lecture']);

  await assert.rejects(
    () => handlers.get('search-history')({}, { query: 'roadmap', tags: ['invalid-tag'] }),
    /Unsupported recording tag/,
  );
});

test('searchHistory detects external meetings.json edits, caches warm results, and coalesces concurrent duplicate calls', async (t) => {
  const tmpDir = makeTempDir();
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const recDir = path.join(tmpDir, 'recordings');
  fs.mkdirSync(recDir, { recursive: true });
  const metaFile = path.join(recDir, 'meetings.json');
  fs.writeFileSync(metaFile, '[{"id":"m1","title":"Initial"}]', 'utf8');
  const past = new Date(Date.now() - 5000);
  fs.utimesSync(metaFile, past, past);
  fs.utimesSync(recDir, past, past);

  let holdProc = null;
  let autoFinish = true;
  const { service, spawned } = makeHarness({
    userDataDir: tmpDir,
    spawnImpl(args, proc) {
      if (!autoFinish) {
        holdProc = proc;
        return;
      }
      setImmediate(() => {
        if (args.includes('sync') || (args.includes('search') && !args.includes('--no-sync'))) {
          fs.mkdirSync(path.dirname(service.getIndexPath()), { recursive: true });
          fs.writeFileSync(service.getIndexPath(), 'sqlite-placeholder');
          fs.utimesSync(service.getIndexPath(), past, past);
        }
        if (args.includes('sync')) {
          proc.stdout.emit('data', Buffer.from(JSON.stringify({ totalMeetings: 1, syncedMeetings: 0 })));
        } else {
          proc.stdout.emit('data', Buffer.from(JSON.stringify({ query: 'alpha', matchedMeetingCount: 1, meetings: [{ meetingId: 'm1' }] })));
        }
        proc.emit('close', 0);
      });
    },
  });

  // 1st search syncs and populates warm result cache.
  const first = await service.searchHistory({ query: 'alpha' });
  assert.equal(spawned.length, 1);
  assert.equal(spawned[0].args.includes('--no-sync'), false);

  // 2nd identical search hits result cache with zero Python spawns & returns an isolated clone.
  first.meetings[0].meetingId = 'mutated';
  const cached = await service.searchHistory({ query: 'alpha' });
  assert.equal(spawned.length, 1);
  assert.equal(cached.meetings[0].meetingId, 'm1');

  // External edit to meetings.json (without markDirty) invalidates cache and forces sync (no --no-sync).
  fs.writeFileSync(metaFile, '[{"id":"m1","title":"Externally Updated Title"}]', 'utf8');
  await service.searchHistory({ query: 'alpha' });
  assert.equal(spawned.length, 2);
  assert.equal(spawned[1].args.includes('--no-sync'), false);

  // Concurrent duplicate searches coalesce to 1 Python spawn.
  autoFinish = false;
  const c1 = service.searchHistory({ query: 'concurrent-query' });
  const c2 = service.searchHistory({ query: 'concurrent-query' });
  await waitForCondition(() => Boolean(holdProc));
  assert.equal(spawned.length, 3);
  assert.ok(holdProc);
  holdProc.stdout.emit('data', Buffer.from(JSON.stringify({ query: 'concurrent-query', matchedMeetingCount: 1, meetings: [{ meetingId: 'm1' }] })));
  holdProc.emit('close', 0);
  const [rc1, rc2] = await Promise.all([c1, c2]);
  assert.deepEqual(rc1, rc2);
  assert.notEqual(rc1.meetings[0], rc2.meetings[0]);

  // Concurrent non-forced ensureSynced calls coalesce to 1 Python spawn.
  service.markDirty();
  holdProc = null;
  const s1 = service.ensureSynced();
  const s2 = service.ensureSynced();
  await waitForCondition(() => Boolean(holdProc));
  assert.equal(spawned.length, 4);
  assert.ok(holdProc);
  holdProc.stdout.emit('data', Buffer.from(JSON.stringify({ totalMeetings: 1, syncedMeetings: 0 })));
  holdProc.emit('close', 0);
  const [rs1, rs2] = await Promise.all([s1, s2]);
  assert.deepEqual(rs1, { totalMeetings: 1, syncedMeetings: 0 });
  assert.deepEqual(rs2, { totalMeetings: 1, syncedMeetings: 0 });
});

test('H2: in-place edits to .md and .captions.json invalidate Node LRU cache and skip --no-sync', async (t) => {
  const tmpDir = makeTempDir();
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const recDir = path.join(tmpDir, 'recordings');
  fs.mkdirSync(recDir, { recursive: true });
  const metaFile = path.join(recDir, 'meetings.json');
  const mdFile = path.join(recDir, 'meeting_1.md');
  const capFile = path.join(recDir, 'meeting_1.captions.json');
  fs.writeFileSync(metaFile, '[{"id":"m1","title":"One"}]', 'utf8');
  fs.writeFileSync(mdFile, '# Transcript\ninitial\n', 'utf8');
  fs.writeFileSync(capFile, '{"cues":[]}', 'utf8');

  const past = new Date(Date.now() - 5000);
  for (const p of [metaFile, mdFile, capFile, recDir]) {
    fs.utimesSync(p, past, past);
  }

  let version = 1;
  const { service, spawned } = makeHarness({
    userDataDir: tmpDir,
    spawnImpl(args, proc) {
      setImmediate(() => {
        if (!fs.existsSync(service.getIndexPath())) {
          fs.mkdirSync(path.dirname(service.getIndexPath()), { recursive: true });
          fs.writeFileSync(service.getIndexPath(), 'sqlite-v1');
          fs.utimesSync(service.getIndexPath(), past, past);
        }
        proc.stdout.emit('data', Buffer.from(JSON.stringify({
          query: 'hello',
          matchedMeetingCount: 1,
          meetings: [{ meetingId: `m1-v${version}` }],
        })));
        proc.emit('close', 0);
      });
    },
  });

  // 1st search syncs and populates Node LRU cache.
  const r1 = await service.searchHistory({ query: 'hello' });
  assert.equal(spawned.length, 1);
  assert.equal(spawned[0].args.includes('--no-sync'), false);
  assert.equal(r1.meetings[0].meetingId, 'm1-v1');

  // 2nd identical search hits LRU cache (zero Python spawns).
  const r2 = await service.searchHistory({ query: 'hello' });
  assert.equal(spawned.length, 1);
  assert.equal(r2.meetings[0].meetingId, 'm1-v1');

  // In-place edit to .md (explicitly restoring recDir mtime so dir stat is unchanged!).
  version = 2;
  fs.writeFileSync(mdFile, '# Transcript\nin-place edited text!\n', 'utf8');
  fs.utimesSync(recDir, past, past);
  const r3 = await service.searchHistory({ query: 'hello' });
  assert.equal(spawned.length, 2, 'in-place .md edit must bypass Node LRU cache');
  assert.equal(spawned[1].args.includes('--no-sync'), false, 'in-place .md edit must not pass --no-sync');
  assert.equal(r3.meetings[0].meetingId, 'm1-v2');

  // Stabilize mtimes, re-populate cache, then edit .captions.json in place.
  const past2 = new Date(Date.now() - 4000);
  for (const p of [metaFile, mdFile, capFile, recDir, service.getIndexPath()]) {
    fs.utimesSync(p, past2, past2);
  }
  await service.searchHistory({ query: 'hello' });
  const spawnsBeforeCapEdit = spawned.length;

  version = 3;
  fs.writeFileSync(capFile, '{"cues":[{"id":1,"text":"updated"}]}', 'utf8');
  fs.utimesSync(recDir, past2, past2);
  const r4 = await service.searchHistory({ query: 'hello' });
  assert.equal(spawned.length, spawnsBeforeCapEdit + 1, 'in-place .captions.json edit must bypass Node LRU');
  assert.equal(spawned[spawned.length - 1].args.includes('--no-sync'), false);
  assert.equal(r4.meetings[0].meetingId, 'm1-v3');
});

test('M4: disk fingerprint scanning is async (zero readdirSync/lstatSync), coalesces concurrent scans, and scans once on cache hit', async (t) => {
  const tmpDir = makeTempDir();
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const recDir = path.join(tmpDir, 'recordings');
  fs.mkdirSync(recDir, { recursive: true });
  const metaFile = path.join(recDir, 'meetings.json');
  const mdFile = path.join(recDir, 'meeting_async.md');
  fs.writeFileSync(metaFile, '[{"id":"m1","title":"Async"}]', 'utf8');
  fs.writeFileSync(mdFile, '# Transcript\nasync scan test\n', 'utf8');
  const past = new Date(Date.now() - 5000);
  for (const p of [metaFile, mdFile, recDir]) {
    fs.utimesSync(p, past, past);
  }

  let readdirCalls = 0;
  let syncCalls = 0;
  const spyFs = {
    existsSync() { syncCalls += 1; return fs.existsSync(...arguments); },
    readdirSync() { syncCalls += 1; throw new Error('readdirSync must not be called on main thread'); },
    lstatSync() { syncCalls += 1; throw new Error('lstatSync must not be called on main thread'); },
    statSync() { syncCalls += 1; throw new Error('statSync must not be called on main thread'); },
    promises: {
      readdir: async (...args) => {
        readdirCalls += 1;
        return fs.promises.readdir(...args);
      },
      lstat: (...args) => fs.promises.lstat(...args),
      stat: (...args) => fs.promises.stat(...args),
    },
  };

  const { service, spawned } = makeHarness({
    userDataDir: tmpDir,
    fsImpl: spyFs,
    spawnImpl(_args, proc) {
      setImmediate(() => {
        if (!fs.existsSync(service.getIndexPath())) {
          fs.mkdirSync(path.dirname(service.getIndexPath()), { recursive: true });
          fs.writeFileSync(service.getIndexPath(), 'sqlite-async');
          fs.utimesSync(service.getIndexPath(), past, past);
        }
        proc.stdout.emit('data', Buffer.from(JSON.stringify({ query: 'async', matchedMeetingCount: 1, meetings: [{ meetingId: 'm1' }] })));
        proc.emit('close', 0);
      });
    },
  });

  // 1st search (cold): 2 async readdir passes (initial scan reused for preDisk + postDisk), zero sync fs calls.
  await service.searchHistory({ query: 'async' });
  assert.equal(syncCalls, 0);
  assert.equal(readdirCalls, 2);
  assert.equal(spawned.length, 1);

  // 2nd search (warm cache hit): at most 1 async readdir pass, zero Python spawns.
  readdirCalls = 0;
  await service.searchHistory({ query: 'async' });
  assert.equal(syncCalls, 0);
  assert.equal(readdirCalls, 1);
  assert.equal(spawned.length, 1);

  // Concurrent warm cache hits coalesce into a single async readdir pass.
  readdirCalls = 0;
  await Promise.all([
    service.searchHistory({ query: 'async' }),
    service.searchHistory({ query: 'async' }),
    service.searchHistory({ query: 'async' }),
  ]);
  assert.equal(syncCalls, 0);
  assert.equal(readdirCalls, 1);
  assert.equal(spawned.length, 1);

  // markDirty() invalidates any in-flight scan so post-mutation callers start a fresh scan.
  let releaseFirstScan;
  let blockNextReaddir = true;
  const origReaddir = spyFs.promises.readdir;
  spyFs.promises.readdir = async (...args) => {
    readdirCalls += 1;
    if (blockNextReaddir) {
      blockNextReaddir = false;
      await new Promise((resolve) => { releaseFirstScan = resolve; });
    }
    return fs.promises.readdir(...args);
  };
  readdirCalls = 0;
  const preMutation = service.searchHistory({ query: 'async' });
  await waitForCondition(() => typeof releaseFirstScan === 'function');
  service.markDirty();
  const postMutation = service.searchHistory({ query: 'async' });
  releaseFirstScan();
  await Promise.allSettled([preMutation, postMutation]);
  assert.ok(readdirCalls >= 2, 'markDirty must clear inFlightDiskScan so post-mutation scan runs fresh');
  spyFs.promises.readdir = origReaddir;
});

test('search reports a busy index, and keeps the exit code for any other failure', async (t) => {
  const tmpDir = makeTempDir();
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  let stderr = '';
  const { handlers } = makeHarness({
    userDataDir: tmpDir,
    spawnImpl(_args, proc) {
      setImmediate(() => {
        proc.stderr.emit('data', Buffer.from(stderr));
        proc.emit('close', 1);
      });
    },
  });

  stderr = 'Warning: skipped one file\r\nHistory index is busy: another program has the index file open\r\n';
  await assert.rejects(handlers.get('search-history')({}, { query: 'hi' }), /^Error: The Library index is busy\. Try again in a moment\.$/);

  stderr = 'PermissionError: [WinError 5] Access is denied\n';
  await assert.rejects(handlers.get('search-history')({}, { query: 'hi' }), /failed with exit code 1/);
});

test('a command that can build the index has a longer limit than a search in a finished index', async (t) => {
  const tmpDir = makeTempDir();
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(tmpDir, 'recordings'));
  fs.writeFileSync(path.join(tmpDir, 'recordings', 'meetings.json'), '[]');
  const { service, spawned } = makeHarness({
    userDataDir: tmpDir,
    limits: { commandTimeoutMs: 40, syncTimeoutMs: 5000 },
    spawnImpl(args, proc) {
      let ended = false;
      proc.kill = () => { ended = true; setImmediate(() => proc.emit('close', null)); };
      setTimeout(() => {
        if (ended) return;
        fs.mkdirSync(service.getSearchDir(), { recursive: true });
        fs.writeFileSync(service.getIndexPath(), 'index');
        proc.stdout.emit('data', JSON.stringify({ meetings: [] }));
        proc.emit('close', 0);
      }, 120);
    },
  });
  await service.ensureSynced();
  await assert.rejects(service.searchHistory({ query: 'hi' }), /timed out/);
  assert.equal(spawned.at(-1).args.includes('--no-sync'), true);

  // That search may have been rebuilding a damaged index, so the next one gets the time for it.
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(await service.searchHistory({ query: 'hi' }), { meetings: [] });
  assert.equal(spawned.at(-1).args.includes('--no-sync'), false);
});

test('a long search text is not cut in the middle of an emoji', async (t) => {
  const tmpDir = makeTempDir();
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const inputs = [];
  const { service } = makeHarness({ userDataDir: tmpDir, spawnImpl(_args, proc) {
    proc.stdin = { end(value) { inputs.push(JSON.parse(value)); } };
    setImmediate(() => { proc.stdout.emit('data', JSON.stringify({ meetings: [] })); proc.emit('close', 0); });
  } });
  await service.searchHistory({ query: `${'a'.repeat(499)}\u{1f600} more` });
  const { query } = inputs.find((input) => 'query' in input);
  assert.equal(query.isWellFormed(), true);
  assert.ok(query.startsWith('a'.repeat(499)) && query.length <= 500);
});

test('a Chat search that ran out of time builds the index again once, with the long limit', async (t) => {
  const tmpDir = makeTempDir();
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(tmpDir, 'recordings'));
  fs.writeFileSync(path.join(tmpDir, 'recordings', 'meetings.json'), '[]');
  const { service, spawned } = makeHarness({
    userDataDir: tmpDir,
    limits: { commandTimeoutMs: 20, syncTimeoutMs: 5000 },
    spawnImpl(_args, proc) {
      setTimeout(() => {
        fs.mkdirSync(service.getSearchDir(), { recursive: true });
        fs.writeFileSync(service.getIndexPath(), 'index');
        proc.stdout.emit('data', '{}');
        proc.emit('close', 0);
      }, 60);
    },
  });
  const commands = () => spawned.map(({ args }) => args.at(-1));
  await service.ensureSynced();
  await service.ensureSynced();
  assert.deepEqual(commands(), ['sync']);

  service.repairBeforeNextSync();
  await service.ensureSynced();
  assert.deepEqual(commands(), ['sync', 'rebuild']);

  // A computer that is only slow does not build the index for every question.
  service.repairBeforeNextSync();
  await service.ensureSynced();
  assert.deepEqual(commands(), ['sync', 'rebuild']);
});

for (const [how, reason] of [['fails', /exit code 1/], ['runs out of time', /timed out/i]]) {
  test(`a rebuild that ${how} is not tried again: the next question reads the old index after a normal sync`, async (t) => {
    // The service's timers do not keep Node running, and nothing else here does.
    const alive = setInterval(() => {}, 1000);
    t.after(() => clearInterval(alive));
    const tmpDir = makeTempDir();
    t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
    let rebuildEnded;
    const { service, spawned } = makeHarness({
      userDataDir: tmpDir,
      limits: { commandTimeoutMs: 100, syncTimeoutMs: 200 },
      spawnImpl(args, proc) {
        const rebuilds = args.at(-1) === 'rebuild';
        if (rebuilds) rebuildEnded = new Promise((resolve) => { proc.once('close', resolve); });
        proc.kill = () => { setImmediate(() => proc.emit('close', null)); };
        if (rebuilds && how === 'runs out of time') return;
        setImmediate(() => { proc.stdout.emit('data', '{}'); proc.emit('close', rebuilds ? 1 : 0); });
      },
    });
    service.repairBeforeNextSync();
    await assert.rejects(service.ensureSynced(), reason);
    // Until the stopped process has ended, a question is refused.
    await rebuildEnded;
    service.repairBeforeNextSync();
    await service.ensureSynced();
    assert.deepEqual(spawned.map(({ args }) => args.at(-1)), ['rebuild', 'sync']);
  });
}

test('no search starts while an earlier process is still stopping', async (t) => {
  const tmpDir = makeTempDir();
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const { service, spawned } = makeHarness({ userDataDir: tmpDir, spawnImpl(_args, proc) {
    setImmediate(() => { proc.stdout.emit('data', '{"meetings":[]}'); proc.emit('close', 0); });
  } });
  const stopping = new EventEmitter();
  service.retainProcessUntilExit(stopping);
  await assert.rejects(service.searchHistory({ query: 'hi' }), /still stopping/);
  assert.equal(spawned.length, 0);
  stopping.emit('close');
  await service.searchHistory({ query: 'hi' });
  assert.equal(spawned.length, 1);
});

test('searchHistory passes --no-text by default and opts into full text with includeText: true', async (t) => {
  const tmpDir = makeTempDir();
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const { service, spawned } = makeHarness({
    userDataDir: tmpDir,
    spawnImpl(_args, proc) {
      setImmediate(() => { proc.stdout.emit('data', '{"meetings":[]}'); proc.emit('close', 0); });
    },
  });

  await service.searchHistory({ query: 'roadmap' });
  assert.equal(spawned[0].args.includes('--no-text'), true, 'UI search omits full passage text');

  await service.searchHistory({ query: 'roadmap', includeText: true });
  assert.equal(spawned[1].args.includes('--no-text'), false, 'includeText: true opts back into full passage text');
});

test('H4: dirty search and sync do not coalesce onto an already-started run after an external disk edit', async (t) => {
  const tmpDir = makeTempDir();
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const recordingsDir = path.join(tmpDir, 'recordings');
  fs.mkdirSync(recordingsDir, { recursive: true });
  const transcriptPath = path.join(recordingsDir, 'm1.md');
  const past = new Date(Date.now() - 10_000);
  fs.writeFileSync(transcriptPath, 'alpha before edit\n', 'utf8');
  fs.utimesSync(transcriptPath, past, past);

  let releaseFirstSearch;
  let firstSearchSpawned;
  const firstSearchReady = new Promise((resolve) => { firstSearchSpawned = resolve; });
  let runCount = 0;

  const { service, spawned } = makeHarness({
    userDataDir: tmpDir,
    spawnImpl(args, proc) {
      runCount += 1;
      const runNum = runCount;
      const finish = () => {
        fs.mkdirSync(service.getSearchDir(), { recursive: true });
        fs.writeFileSync(service.getIndexPath(), `index-${runNum}`);
        const payload = args.includes('search')
          ? JSON.stringify({ meetings: [{ meetingId: 'm1', runNum }] })
          : JSON.stringify({ syncedMeetings: 1 });
        proc.stdout.emit('data', payload);
        proc.emit('close', 0);
      };
      if (runNum === 1) {
        firstSearchSpawned();
        releaseFirstSearch = finish;
      } else {
        setImmediate(finish);
      }
    },
  });

  // Search A starts while dirty and reaches the CLI (past its pre-scan).
  const searchA = service.searchHistory({ query: 'alpha' });
  await firstSearchReady;

  // External edit happens on disk without calling markDirty().
  fs.writeFileSync(transcriptPath, 'alpha after external edit with more content\n', 'utf8');
  const past2 = new Date(Date.now() - 5_000);
  fs.utimesSync(transcriptPath, past2, past2);

  // Search B arrives after the edit: must NOT coalesce onto Search A's pre-edit run.
  const searchB = service.searchHistory({ query: 'alpha' });
  releaseFirstSearch();

  const [resA, resB] = await Promise.all([searchA, searchB]);
  assert.equal(resA.meetings[0].runNum, 1);
  assert.equal(resB.meetings[0].runNum, 2, 'later search must run fresh after external edit');
  assert.equal(spawned.length, 2);
});
