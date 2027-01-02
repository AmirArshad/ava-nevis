'use strict';

// Downloads that go on where they stopped: real bytes over real sockets, into a real folder.

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const https = require('node:https');
const path = require('node:path');
const test = require('node:test');

const { downloadFromSources } = require('../../src/ai-addon/model-mirrors');
const parts = require('../../src/ai-addon/download-parts');
const { serveHttpsLocally } = require('./fixtures/download-server');
const { createRangeSource, sha256 } = require('./fixtures/range-source');
const { makeTempDir } = require('./temp-dir');

const LIMIT = { timeout: 8000 };
const OURS = 'https://huggingface.co/avanevis/model/resolve/pin/model.bin';
const THEIRS = 'https://huggingface.co/author/model/resolve/pin/model.bin';
const GOOD = crypto.randomBytes(400_000);
const PIN = sha256(GOOD);
const FIRST_BYTES = 150_000;

const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

async function setUp(t, source = createRangeSource(GOOD), handler = source.handler) {
  t.mock.method(console, 'warn', () => {});
  const userDataDir = makeTempDir('avanevis-parts-');
  await serveHttpsLocally(t, handler);
  const partsDir = path.join(userDataDir, 'ai-addons', 'download-parts');
  const target = path.join(userDataDir, 'staging', 'model.bin');
  fs.mkdirSync(path.dirname(target));
  const again = [];
  const file = { urls: [OURS, THEIRS], sha256: PIN, sizeBytes: GOOD.length };
  const context = {
    userDataDir, partsDir, target, source, again, file,
    options: (changes = {}) => ({
      userDataDir, url: OURS, destinationPath: target, expectedSizeBytes: GOOD.length, expectedSha256: PIN,
      onStartedAgain: (reason) => again.push(reason), ...changes,
    }),
    get: (changes) => parts.downloadKept(context.options(changes)),
    saved: (changes = {}) => parts.getSavedBytes({ userDataDir, files: [{ ...file, ...changes }] }),
    names: () => (fs.existsSync(partsDir) ? fs.readdirSync(partsDir).sort() : []),
    isSaved: (bytes) => context.names().some((name) => name.endsWith('.part') && fs.statSync(path.join(partsDir, name)).size === bytes),
    partPath: () => path.join(partsDir, context.names().find((name) => name.endsWith('.part'))),
    /** Leaves a part of `size` bytes, as a connection that broke off does. */
    async breakOff(size = FIRST_BYTES, changes = {}) {
      source.stopAt = size;
      await assert.rejects(context.get(changes), /connection was interrupted/);
      source.stopAt = null;
      source.requests.length = 0;
    },
    assertGood() {
      assert.equal(sha256(fs.readFileSync(target)), PIN);
    },
  };
  source.isSaved = context.isSaved;
  return context;
}

const rangesOf = (source) => source.requests.map(({ range }) => range);

test('after a broken connection the next download asks only for the rest', LIMIT, async (t) => {
  const context = await setUp(t);
  await context.breakOff();
  assert.equal(context.saved(), FIRST_BYTES);
  const seen = [];
  const result = await context.get({ onProgress: ({ downloaded }) => seen.push(downloaded) });
  assert.deepEqual(rangesOf(context.source), [`bytes=${FIRST_BYTES}-`]);
  assert.deepEqual(result, { verifiedSha256: PIN });
  assert.ok(seen.every((bytes) => bytes >= FIRST_BYTES), 'the progress starts at what is there');
  assert.deepEqual(context.again, []);
  context.assertGood();
});

test('a pause keeps the part, and the next press goes on from there', LIMIT, async (t) => {
  const context = await setUp(t, createRangeSource(GOOD, { holdAt: FIRST_BYTES }));
  const controller = new AbortController();
  const paused = assert.rejects(context.get({ cancelSignal: controller.signal }), { code: 'AI_ADDON_SETUP_CANCELLED' });
  // Not by the progress: it is told at most every 250 ms, so the last bytes before the pause can go untold.
  while (!context.isSaved(FIRST_BYTES)) await sleep(20);
  controller.abort();
  await paused;
  const saved = context.saved();
  assert.ok(saved > 0 && saved <= FIRST_BYTES);
  assert.equal(fs.existsSync(context.target), false, 'nothing unfinished is in the place of the file');
  context.source.holdAt = null;
  await context.get();
  assert.equal(rangesOf(context.source).at(-1), `bytes=${saved}-`);
  context.assertGood();
});

test('a pause while the finished file is checked keeps all of it', LIMIT, async (t) => {
  const context = await setUp(t);
  const controller = new AbortController();
  await assert.rejects(context.get({
    cancelSignal: controller.signal,
    onProgress: ({ downloaded }) => { if (downloaded === GOOD.length) controller.abort(); },
  }), { code: 'AI_ADDON_SETUP_CANCELLED' });
  context.source.requests.length = 0;
  await context.get();
  assert.ok(rangesOf(context.source).every(Boolean), 'it never starts at zero');
  context.assertGood();
});

test('a process that is killed leaves a part that another process continues', LIMIT, async (t) => {
  const context = await setUp(t, createRangeSource(GOOD, { holdAt: FIRST_BYTES }));
  const port = await new Promise((resolve) => {
    https.get(new URL(OURS), (response) => { resolve(response.socket.remotePort); response.destroy(); });
  });
  const { onStartedAgain, ...options } = context.options();
  const child = () => {
    const started = spawn(process.execPath, [path.join(__dirname, 'fixtures', 'download-parts-child.js'), port, JSON.stringify(options)], { stdio: ['ignore', 'pipe', 'inherit'] });
    t.after(() => started.kill('SIGKILL'));
    return started;
  };
  const first = child();
  first.stdout.resume();
  while (context.saved() < FIRST_BYTES) {
    assert.equal(first.exitCode, null, 'it ended too early');
    await sleep(20);
  }
  first.kill('SIGKILL');
  await new Promise((resolve) => { first.on('close', resolve); });
  context.source.holdAt = null;
  context.source.requests.length = 0;
  const second = child();
  second.stdout.resume();
  assert.equal(await new Promise((resolve) => { second.on('close', resolve); }), 0);
  assert.deepEqual(rangesOf(context.source), [`bytes=${FIRST_BYTES}-`]);
  context.assertGood();
});

test('a file that changed at the source starts again, whatever the source does with If-Range', LIMIT, async (t) => {
  for (const checksIfRange of [true, false]) {
    await t.test(checksIfRange ? 'it sends the whole file' : 'it sends the range all the same', async (inner) => {
      const context = await setUp(inner, createRangeSource(crypto.randomBytes(GOOD.length), { checksIfRange }));
      await context.breakOff();
      Object.assign(context.source, { body: GOOD, etag: '"new"' });
      await context.get();
      assert.deepEqual(context.again, ['changed']);
      assert.equal(rangesOf(context.source).at(checksIfRange ? 0 : 1), checksIfRange ? `bytes=${FIRST_BYTES}-` : null);
      assert.ok(context.source.requests.length <= 2);
      context.assertGood();
    });
  }
});

test('an answer that does not fit the part starts again once', LIMIT, async (t) => {
  const wrongRange = (response) => {
    response.writeHead(206, { etag: '"x"', 'content-range': `bytes 10-${GOOD.length - 1}/${GOOD.length}` });
    response.end(GOOD.subarray(10));
  };
  const refusedRange = (response) => { response.writeHead(416, { 'content-range': `bytes */${GOOD.length}` }); response.end(); };
  const wholeFile = (etag) => (response) => { response.writeHead(200, { etag, 'content-length': GOOD.length }); response.end(GOOD); };
  for (const [label, answer] of [['206 with another range', wrongRange], ['416', refusedRange], ['no ranges at all', wholeFile(createRangeSource(GOOD).etag)]]) {
    await t.test(label, async (inner) => {
      const context = await setUp(inner);
      await context.breakOff();
      context.source.answer = (response, request) => (request.headers.range ? answer(response) : wholeFile('"x"')(response));
      await context.get();
      assert.deepEqual(context.again, ['unusable']);
      assert.ok(context.source.requests.length <= 2);
      context.assertGood();
    });
  }
});

test('a wrong hash after continuing starts again once, and a wrong file from zero is an error', LIMIT, async (t) => {
  await t.test('the part had wrong bytes', async (inner) => {
    const context = await setUp(inner);
    await context.breakOff();
    const fd = fs.openSync(context.partPath(), 'r+');
    fs.writeSync(fd, Buffer.alloc(100, 1), 0, 100, 500);
    fs.closeSync(fd);
    await context.get();
    assert.deepEqual(context.again, ['unusable']);
    assert.deepEqual(rangesOf(context.source), [`bytes=${FIRST_BYTES}-`, null]);
    context.assertGood();
  });
  await t.test('a complete part had wrong bytes', async (inner) => {
    const context = await setUp(inner);
    await context.breakOff();
    fs.writeFileSync(context.partPath(), crypto.randomBytes(GOOD.length));
    await context.get();
    assert.deepEqual(rangesOf(context.source), [null]);
    context.assertGood();
  });
  await t.test('the source never has the pinned bytes', async (inner) => {
    const context = await setUp(inner, createRangeSource(crypto.randomBytes(GOOD.length)));
    await context.breakOff();
    await assert.rejects(context.get(), { code: 'CHECKSUM_MISMATCH' });
    assert.deepEqual(rangesOf(context.source), [`bytes=${FIRST_BYTES}-`, null], 'once, not in a loop');
    assert.deepEqual(context.names(), []);
    assert.equal(fs.existsSync(context.target), false);
    context.source.requests.length = 0;
    await assert.rejects(context.get(), { code: 'CHECKSUM_MISMATCH' });
    assert.deepEqual(rangesOf(context.source), [null], 'from zero there is no second try');
  });
});

test('a damaged part starts again without being continued', LIMIT, async (t) => {
  const damages = {
    'half a .meta': (partPath) => fs.writeFileSync(`${partPath}.meta.json`, '{"url":"https://hugg'),
    'no .meta': (partPath) => fs.rmSync(`${partPath}.meta.json`),
    'a .meta without a validator': (partPath) => fs.writeFileSync(`${partPath}.meta.json`, JSON.stringify({ url: OURS, totalBytes: GOOD.length })),
    'longer than the file': (partPath) => fs.appendFileSync(partPath, Buffer.alloc(GOOD.length)),
    'empty': (partPath) => fs.writeFileSync(partPath, ''),
    'a second name of another file': (partPath) => fs.linkSync(partPath, `${partPath}.other`),
  };
  for (const [label, damage] of Object.entries(damages)) {
    await t.test(label, async (inner) => {
      const context = await setUp(inner);
      await context.breakOff();
      damage(context.partPath());
      assert.equal(context.saved(), 0);
      const other = `${context.partPath()}.other`;
      const before = fs.existsSync(other) ? sha256(fs.readFileSync(other)) : null;
      await context.get();
      assert.deepEqual(rangesOf(context.source), [null]);
      if (before) assert.equal(sha256(fs.readFileSync(other)), before, 'the other file is as it was');
      context.assertGood();
    });
  }
});

test('a part never goes to another source, and the source with the most is asked first', LIMIT, async (t) => {
  const ours = createRangeSource(GOOD);
  const theirs = createRangeSource(GOOD);
  const context = await setUp(t, ours, (url, ...rest) => (url.href === OURS ? ours : theirs).handler(url, ...rest));
  const run = () => downloadFromSources(parts.downloadKept, { ...context.options(), url: undefined, urls: [OURS, THEIRS], unreachableSources: new Set() });
  const gone = (response) => { response.writeHead(503); response.end(); };

  await context.breakOff(50_000);
  ours.answer = gone;
  Object.assign(theirs, { stopAt: 200_000, isSaved: context.isSaved });
  await assert.rejects(run(), /interrupted/);
  assert.deepEqual(rangesOf(theirs), [null], 'the original starts at zero');
  assert.equal(context.names().filter((name) => name.endsWith('.part')).length, 2);
  assert.equal(context.saved(), 200_000);

  ours.answer = null;
  ours.requests.length = 0;
  Object.assign(theirs, { stopAt: null });
  await run();
  assert.deepEqual(ours.requests, []);
  assert.equal(rangesOf(theirs).at(-1), 'bytes=200000-');
  context.assertGood();
  parts.forgetParts({ userDataDir: context.userDataDir, files: [context.file] });
  assert.deepEqual(context.names(), []);
});

test('when the source with the part does not answer, the page hears that it starts again, and the space is checked anew', LIMIT, async (t) => {
  const ours = createRangeSource(GOOD);
  const theirs = createRangeSource(GOOD);
  const context = await setUp(t, ours, (url, ...rest) => (url.href === OURS ? ours : theirs).handler(url, ...rest));
  const run = (changes = {}) => downloadFromSources(parts.downloadKept, {
    ...context.options(changes), url: undefined, urls: [OURS, THEIRS], unreachableSources: changes.unreachableSources || new Set(),
  });
  await context.breakOff();
  ours.answer = (response) => { response.writeHead(503); response.end(); };

  const tooFull = Object.create(fs);
  tooFull.statfsSync = () => ({ bsize: 1, bavail: GOOD.length - 1 });
  await assert.rejects(run({ fsModule: tooFull }), { code: 'INSUFFICIENT_DISK_SPACE', requiredBytes: GOOD.length, availableBytes: GOOD.length - 1 });
  assert.deepEqual([theirs.requests, context.saved()], [[], FIRST_BYTES]);

  // An earlier file of the set-up can have found out that the source is gone. Then it is not asked first.
  context.again.length = 0;
  ours.requests.length = 0;
  await run({ unreachableSources: new Set(['https://huggingface.co/avanevis']) });
  assert.deepEqual([ours.requests, context.again], [[], ['unusable']]);
  context.assertGood();
});

test('without a connection the message is about the connection and not about the disk', LIMIT, async (t) => {
  const context = await setUp(t);
  await context.breakOff();
  const tooFull = Object.create(fs);
  tooFull.statfsSync = () => ({ bsize: 1, bavail: GOOD.length - 1 });
  t.mock.method(https, 'get', () => {
    const request = new EventEmitter();
    request.setTimeout = () => request;
    request.destroy = () => request;
    setImmediate(() => request.emit('error', Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' })));
    return request;
  });
  const run = downloadFromSources(parts.downloadKept, { ...context.options({ fsModule: tooFull }), url: undefined, urls: [OURS, THEIRS], unreachableSources: new Set() });
  await assert.rejects(run, { failureCode: 'SOURCE_UNREACHABLE' });
  assert.deepEqual([context.saved(), context.again], [FIRST_BYTES, []]);
});

test('nothing says "started again" when the source with the part serves after all', LIMIT, async (t) => {
  const ours = createRangeSource(GOOD);
  const theirs = createRangeSource(GOOD, { answer: (response) => { response.writeHead(503); response.end(); } });
  const context = await setUp(t, ours, (url, ...rest) => (url.href === OURS ? ours : theirs).handler(url, ...rest));
  await context.breakOff();
  await downloadFromSources(parts.downloadKept, {
    ...context.options(), url: undefined, urls: [OURS, THEIRS], unreachableSources: new Set(['https://huggingface.co/avanevis']),
  });
  assert.deepEqual([theirs.requests.length, rangesOf(ours), context.again], [1, [`bytes=${FIRST_BYTES}-`], []]);
  context.assertGood();
});

test('the old answer ends when a download starts again', LIMIT, async (t) => {
  const context = await setUp(t);
  await context.breakOff();
  const old = {};
  let isFirst = true;
  const { handler } = context.source;
  context.source.answer = (response, request, url) => {
    if (!isFirst) {
      context.source.answer = null;
      handler(url, response, request);
      return;
    }
    isFirst = false;
    old.closed = new Promise((resolve) => { response.on('close', () => resolve('closed')); });
    response.writeHead(206, { etag: '"another"', 'content-length': GOOD.length - FIRST_BYTES, 'content-range': `bytes ${FIRST_BYTES}-${GOOD.length - 1}/${GOOD.length}` });
    response.write(GOOD.subarray(FIRST_BYTES, FIRST_BYTES + 10));
  };
  await context.get();
  assert.deepEqual(context.again, ['changed']);
  assert.equal(await Promise.race([old.closed, sleep(2000)]), 'closed');
  context.assertGood();
});

test('a folder without rights keeps nothing and stops no download', { ...LIMIT, skip: process.platform === 'win32' || process.getuid?.() === 0 }, async (t) => {
  const context = await setUp(t);
  fs.mkdirSync(context.partsDir, { recursive: true });
  fs.chmodSync(context.partsDir, 0o555);
  t.after(() => fs.chmodSync(context.partsDir, 0o755));
  const silent = Object.create(fs);
  silent.accessSync = () => {};
  for (const fsModule of [fs, silent]) {
    await context.get({ fsModule });
    context.assertGood();
    assert.deepEqual(context.names(), [], 'also where the system does not tell the rights, as on Windows');
  }
});

test('the note beside a part is not written again, and never into a second name of it', { ...LIMIT, skip: process.platform === 'win32' }, async (t) => {
  const context = await setUp(t);
  await context.breakOff();
  const outside = path.join(context.userDataDir, 'outside.json');
  const note = `${context.partPath()}.meta.json`;
  fs.linkSync(note, outside);
  const before = fs.readFileSync(outside, 'utf8');
  context.source.stopAt = 200_000;
  await assert.rejects(context.get(), /interrupted/);
  assert.equal(fs.readFileSync(outside, 'utf8'), before);
  // The source sends the whole file now, so there is a new note.
  Object.assign(context.source, { checksIfRange: true, etag: '"new"', stopAt: 100_000 });
  await assert.rejects(context.get(), /interrupted/);
  assert.match(fs.readFileSync(note, 'utf8'), /new/);
  assert.equal(fs.readFileSync(outside, 'utf8'), before);
});

test('a source that refuses for a while does not cost the part', LIMIT, async (t) => {
  for (const status of [403, 404, 429, 503]) {
    await t.test(String(status), async (inner) => {
      const context = await setUp(inner);
      await context.breakOff();
      context.source.answer = (response) => { response.writeHead(status); response.end(); };
      await assert.rejects(context.get(), new RegExp(`HTTP ${status}`));
      assert.equal(context.saved(), FIRST_BYTES);
    });
  }
});

test('nothing is written or read through a link', { ...LIMIT, skip: process.platform === 'win32' }, async (t) => {
  await t.test('a part that is a link', async (inner) => {
    const context = await setUp(inner);
    await context.breakOff();
    const outside = path.join(context.userDataDir, 'private.txt');
    fs.writeFileSync(outside, 'private');
    fs.rmSync(context.partPath());
    const name = context.names()[0].replace('.meta.json', '');
    fs.symlinkSync(outside, path.join(context.partsDir, name));
    assert.equal(context.saved(), 0);
    await context.get();
    assert.equal(fs.readFileSync(outside, 'utf8'), 'private');
    assert.deepEqual(rangesOf(context.source), [null]);
    context.assertGood();
  });
  await t.test('a folder that is a link: the download works and keeps nothing', async (inner) => {
    const context = await setUp(inner);
    const outside = makeTempDir('avanevis-parts-outside-');
    fs.mkdirSync(path.dirname(context.partsDir));
    fs.symlinkSync(outside, context.partsDir);
    await context.get();
    context.assertGood();
    assert.equal(context.saved(), 0);
    fs.writeFileSync(path.join(outside, `${PIN}-0123456789abcdef.part`), 'x');
    parts.forgetParts({ userDataDir: context.userDataDir, files: [context.file] });
    await parts.cleanUpParts({ userDataDir: context.userDataDir, knownSha256s: new Set() });
    assert.equal(fs.readdirSync(outside).length, 1, 'nothing behind the link is removed');
  });
});

test('a full disk keeps what is there and says so in numbers', LIMIT, async (t) => {
  const context = await setUp(t);
  const full = Object.create(fs);
  full.createWriteStream = (target, options) => {
    const stream = fs.createWriteStream(target, options);
    const write = stream._write.bind(stream);
    let written = 0;
    stream._writev = null;
    stream._write = (chunk, encoding, done) => {
      written += chunk.length;
      if (written > 200_000) done(Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' }));
      else write(chunk, encoding, done);
    };
    return stream;
  };
  full.statfsSync = () => ({ bsize: 1000, bavail: 7 });
  await assert.rejects(context.get({ fsModule: full }), (error) => {
    assert.equal(error.code, 'INSUFFICIENT_DISK_SPACE');
    assert.equal(error.availableBytes, 7000);
    const { describeAddonError } = require('../../src/renderer/ai-addon-error-helpers');
    assert.match(describeAddonError(error, { feature: 'summary', action: 'setup' }).message, /Not enough free space on this computer\. Free \d+ KB and try again\./);
    assert.equal(error.requiredBytes, GOOD.length - context.saved());
    return true;
  });
  const saved = context.saved();
  assert.ok(saved > 0);
  await context.get();
  assert.equal(rangesOf(context.source).at(-1), `bytes=${saved}-`);
  context.assertGood();
});

test('two set-ups that want the same file download it once', LIMIT, async (t) => {
  const context = await setUp(t, createRangeSource(GOOD, { holdAt: FIRST_BYTES }));
  const second = path.join(context.userDataDir, 'staging', 'second.bin');
  const controller = new AbortController();
  const one = context.get({ cancelSignal: controller.signal });
  const two = context.get({ destinationPath: second });
  const three = new AbortController();
  const waiting = context.get({ destinationPath: `${second}.3`, cancelSignal: three.signal });
  await sleep(150);
  while (!context.isSaved(FIRST_BYTES)) await sleep(20);
  three.abort();
  await assert.rejects(waiting, { code: 'AI_ADDON_SETUP_CANCELLED' }, 'one that waits can be stopped');
  parts.forgetParts({ userDataDir: context.userDataDir, files: [context.file] });
  assert.equal(context.names().length, 2, 'a part in use is not removed');
  assert.equal(context.source.requests.length, 1);
  context.source.holdAt = null;
  controller.abort();
  await assert.rejects(one, { code: 'AI_ADDON_SETUP_CANCELLED' });
  await two;
  assert.equal(rangesOf(context.source).at(-1), `bytes=${FIRST_BYTES}-`);
  assert.equal(sha256(fs.readFileSync(second)), PIN);
});

test('a finished file stays until the set-up is done, also when its copy in the set-up is gone', LIMIT, async (t) => {
  const context = await setUp(t);
  await context.get();
  fs.rmSync(context.target);
  assert.equal(context.saved(), GOOD.length);
  context.source.requests.length = 0;
  await context.get();
  assert.deepEqual(context.source.requests, []);
  context.assertGood();
  parts.forgetParts({ userDataDir: context.userDataDir, files: [context.file] });
  assert.deepEqual(context.names(), []);
  context.assertGood();
});

test('where files cannot have two names, the file moves out of the parts', LIMIT, async (t) => {
  const context = await setUp(t);
  const noLinks = Object.create(fs);
  noLinks.linkSync = () => { throw Object.assign(new Error('not supported'), { code: 'EPERM' }); };
  await context.get({ fsModule: noLinks });
  context.assertGood();
  assert.deepEqual(context.names(), []);
});

test('the clean-up removes what nobody wants and leaves the rest', LIMIT, async (t) => {
  const context = await setUp(t);
  await context.breakOff();
  const { userDataDir, partsDir } = context;
  const clean = (changes) => parts.cleanUpParts({ userDataDir, knownSha256s: new Set([PIN]), ...changes });
  fs.writeFileSync(path.join(partsDir, 'notes.txt'), 'not ours');
  await clean();
  assert.equal(context.saved(), FIRST_BYTES);
  await clean({ shouldContinue: () => false, knownSha256s: new Set() });
  assert.equal(context.saved(), FIRST_BYTES);

  const day = 24 * 60 * 60 * 1000;
  await clean({ now: Date.now() + 29 * day });
  assert.equal(context.saved(), FIRST_BYTES);
  await clean({ now: Date.now() + 31 * day });
  assert.deepEqual(context.names(), ['notes.txt']);

  await context.breakOff();
  await clean({ knownSha256s: new Set(['0'.repeat(64)]) });
  assert.deepEqual(context.names(), ['notes.txt'], 'a pin that an update changed');
  fs.writeFileSync(path.join(partsDir, `${PIN}-0123456789abcdef.part.meta.json`), '{}');
  await clean();
  assert.deepEqual(context.names(), ['notes.txt'], 'a .meta without its part');
});

test('a pin or an address that is not one never becomes a path', LIMIT, async (t) => {
  const context = await setUp(t);
  for (const expectedSha256 of [null, '../../outside', 'A'.repeat(63)]) {
    await assert.rejects(async () => {
      await context.get({ expectedSha256 });
      throw new Error('done');
    });
    assert.deepEqual(context.names(), []);
  }
});

test('the report of a set-up starts at what is saved and says why it began again', () => {
  const events = [];
  const report = parts.createResumeReport({ savedBytes: 268, emit: (event) => events.push(event) });
  report.emit({ phase: 'downloading', downloadedBytes: 0, percent: 0 });
  report.emit({ phase: 'downloading', downloadedBytes: 334, percent: 50 });
  report.emit({ phase: 'verifying', downloadedBytes: 0 });
  report.onStartedAgain('changed');
  report.emit({ phase: 'downloading-model', downloadedBytes: 12, percent: 2 });
  assert.deepEqual(events, [
    { phase: 'downloading', downloadedBytes: 268, continuedFromBytes: 268 },
    { phase: 'downloading', downloadedBytes: 334, percent: 50, continuedFromBytes: 268 },
    { phase: 'verifying', downloadedBytes: 0 },
    { phase: 'downloading-model', downloadedBytes: 12, percent: 2, startedAgain: 'changed' },
  ]);
});

test('the pins that the clean-up keeps are those of every model and engine of this version', () => {
  const { listKnownSha256s } = require('../../src/main-process/download-parts-cleanup');
  const known = listKnownSha256s();
  const { AI_MODEL_CATALOG } = require('../../src/ai-addon-state');
  const catalog = require('../../src/main/transcription-engine-catalog');
  const plans = [
    ...Object.values(catalog.ADAPTERS).flatMap((id) => require('../../src/main/parakeet-setup').downloadPlan(catalog.getAdapterSpec(id).lock)),
    ...require('../../src/main/qwen3-asr-setup').downloadPlan(),
    ...require('../../src/main/tinyasr-setup').downloadPlan(),
    ...AI_MODEL_CATALOG.summary.models.flatMap(({ artifact }) => artifact.files || [artifact]),
    ...AI_MODEL_CATALOG.diarization.models.flatMap(({ packArtifacts }) => Object.values(packArtifacts).flat().flatMap(({ files }) => files || [])),
  ];
  assert.ok(plans.length > 40);
  assert.deepEqual(plans.filter(({ sha256: pin }) => !known.has(pin)), []);
});

test('the storage figures count a part as a temporary file, and clearing those removes it', LIMIT, async (t) => {
  const context = await setUp(t);
  await context.breakOff();
  const { createStorageExportService } = require('../../src/main/storage-export-service');
  const service = createStorageExportService({
    app: { getPath: () => context.userDataDir }, dialog: {}, shell: {}, homeDir: context.userDataDir,
  });
  const usage = await service.getStorageUsage();
  assert.ok(usage.transientCaches.bytes >= FIRST_BYTES && usage.transientCaches.fileCount === 2);
  await service.clearTransientCaches();
  assert.deepEqual(context.names(), []);
  await context.get();
  context.assertGood();
});
