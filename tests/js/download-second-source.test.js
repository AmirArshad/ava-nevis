'use strict';

// Which failures of the first source reach the second one, and what is on disk afterwards.
//
// downloadFile keeps its real HTTPS addresses, so its scheme and host checks run as they do in the
// app. Only `https.get`, which it calls after both checks, is replaced: each owner on a host is served
// by a real HTTP server on 127.0.0.1, over real sockets. Nothing asks a name resolver.

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { downloadFile, getDownloadMetaPath } = require('../../src/ai-addon/download-helpers');
const { downloadFromSources } = require('../../src/ai-addon/model-mirrors');
const { AI_ADDON_CANCEL_CODE } = require('../../src/ai-addon/progress-events');

// Our copy and the original are on one host, as they are today; the storage behind a redirect is not.
const FIRST = 'https://huggingface.co/avanevis/model/resolve/pin/model.bin';
const SECOND = 'https://huggingface.co/author/model/resolve/pin/model.bin';
const STORAGE = 'https://cas-bridge.xethub.hf.co/bucket/model.bin';

const GOOD = Buffer.from('the pinned bytes of the model file, forty-eight!');
const WRONG = Buffer.alloc(GOOD.length, 'x');
const PIN = crypto.createHash('sha256').update(GOOD).digest('hex');

const UNREACHABLE = 'Download failed: could not connect to the download server. Check your connection and try again.';
const INTERRUPTED = 'Download failed: the connection was interrupted. Check your connection and try again.';

/** The host and the owner on it, which one server of the test stands for. */
const ownerOf = (url) => `${new URL(url).host}/${new URL(url).pathname.split('/')[1]}`;

const realHttpGet = http.get;
const realHttpsGet = https.get;

async function listen(server) {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return server.address().port;
}

async function closedPort() {
  const server = http.createServer();
  const port = await listen(server);
  await new Promise((resolve) => server.close(resolve));
  return port;
}

const sendWhole = (body, headers = {}) => (_request, response) => {
  response.writeHead(200, { 'content-length': body.length, ...headers });
  response.end(body);
};
const sendStatus = (status) => (_request, response) => {
  response.writeHead(status);
  response.end();
};
const redirectTo = (location) => (_request, response) => {
  response.writeHead(302, { location });
  response.end();
};
/** Sends the headers and the first bytes, then keeps the connection open. */
const sendHalf = (body, headers = {}) => (_request, response) => {
  response.writeHead(200, { 'content-length': body.length, ...headers });
  response.write(body.subarray(0, 20));
};

/**
 * Serve each source and return a `run` that downloads from the first and then the second. A source is
 * a request handler (a real server), 'refused' (a port without a listener), 'unknown-host' (a lookup
 * that fails as dns.lookup does), 'slow-lookup' (a lookup without an answer) or 'not-tls' (a real HTTPS request to a server without TLS).
 */
async function setUp(t, sources) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-second-source-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const warnings = [];
  t.mock.method(console, 'warn', (...args) => warnings.push(args.join(' ')));
  const destinationPath = path.join(dir, 'model.bin');
  const asked = [];
  const routes = new Map();
  const context = { dir, destinationPath, asked, warnings, onClientRequest: null, agent: false };

  const addRoute = async (url, source) => {
    const route = { source, port: 0, sockets: [] };
    if (typeof source === 'function' || source === 'not-tls') {
      const server = http.createServer((request, response) => {
        route.sockets.push(request.socket);
        if (typeof source === 'function') source(request, response);
      });
      route.port = await listen(server);
      t.after(() => new Promise((resolve) => {
        server.close(resolve);
        server.closeAllConnections();
      }));
    } else {
      route.port = await closedPort();
    }
    routes.set(ownerOf(url), route);
  };
  context.replace = addRoute;
  for (const [url, source] of [[FIRST, sources.first], [SECOND, sources.second], [STORAGE, sources.storage]]) {
    if (source) await addRoute(url, source);
  }
  context.breakConnection = (url) => routes.get(ownerOf(url)).sockets.at(-1).destroy();

  t.mock.method(https, 'get', (url, options, callback) => {
    const headers = typeof options === 'function' ? {} : options.headers;
    const onResponse = typeof options === 'function' ? options : callback;
    asked.push({ url: url.href, headers });
    const route = routes.get(ownerOf(url));
    assert.ok(route, `A request left for ${url.hostname}`);
    const get = route.source === 'not-tls' ? realHttpsGet : realHttpGet;
    const request = get({
      host: ['unknown-host', 'slow-lookup'].includes(route.source) ? url.hostname : '127.0.0.1',
      port: route.port,
      path: url.pathname,
      headers,
      agent: context.agent,
      ...(route.source === 'unknown-host' ? {
        lookup: (hostname, _options, done) => process.nextTick(done, Object.assign(
          new Error(`getaddrinfo ENOTFOUND ${hostname}`),
          { errno: -3008, code: 'ENOTFOUND', syscall: 'getaddrinfo', hostname },
        )),
      } : {}),
      ...(route.source === 'slow-lookup' ? { lookup: () => {} } : {}),
    }, onResponse);
    context.onClientRequest?.(request, url.href);
    return request;
  });

  context.run = (options = {}, downloader = downloadFile) => downloadFromSources(downloader, {
    urls: [FIRST, SECOND],
    destinationPath,
    expectedSizeBytes: GOOD.length,
    expectedSha256: PIN,
    ...options,
  });
  context.askedUrls = () => asked.map((item) => item.url);
  return context;
}

function assertOnlyTheGoodFile({ dir, destinationPath }) {
  assert.deepEqual(fs.readdirSync(dir), ['model.bin']);
  assert.deepEqual(fs.readFileSync(destinationPath), GOOD);
}

const failsWith = (message) => (error) => {
  assert.equal(error.message, message);
  return true;
};
const isCancel = (error) => {
  assert.equal(error.code, AI_ADDON_CANCEL_CODE);
  assert.doesNotMatch(error.message, /could not connect/);
  return true;
};

test('a first source that refuses, has no address or answers that it cannot serve leads to the second', async (t) => {
  for (const [label, first] of [
    ['refused connection', 'refused'],
    ['unknown host', 'unknown-host'],
    ...[401, 403, 404, 410, 500, 503].map((status) => [`HTTP ${status}`, sendStatus(status)]),
  ]) {
    await t.test(label, async (t2) => {
      const context = await setUp(t2, { first, second: sendWhole(GOOD) });
      assert.deepEqual(await context.run(), { verifiedSha256: PIN });
      assert.deepEqual(context.askedUrls(), [FIRST, SECOND]);
      assertOnlyTheGoodFile(context);
    });
  }
});

test('a first source that accepts and never answers leads to the second', async (t) => {
  const context = await setUp(t, { first: () => {}, second: sendWhole(GOOD) });
  giveUpOnOurCopySoon(context);
  await context.run();
  assert.deepEqual(context.askedUrls(), [FIRST, SECOND]);
  assert.match(context.warnings[0], /Timed out waiting for data on an open connection\.$/);
  assertOnlyTheGoodFile(context);
});

test('the limit of the agent also ends a connection that is never made, and the log says that', async (t) => {
  // The app uses Node's default agent, whose sockets time out by themselves while they are connecting.
  // An agent with a shorter limit takes the same way; the download keeps its own long limit.
  assert.ok(https.globalAgent.options.timeout > 0);
  const context = await setUp(t, { first: 'slow-lookup', second: sendWhole(GOOD) });
  context.agent = new http.Agent({ keepAlive: true, timeout: 100 });
  t.after(() => context.agent.destroy());
  await context.run();
  assert.deepEqual(context.askedUrls(), [FIRST, SECOND]);
  assert.equal(context.warnings.length, 1);
  assert.match(context.warnings[0], /Timed out before a connection was made\.$/);
  assertOnlyTheGoodFile(context);
});

/** Gives only our copy a short no-data timeout, so that a silent one is given up quickly. */
function giveUpOnOurCopySoon(context) {
  context.onClientRequest = (request, url) => {
    const setRequestTimeout = request.setTimeout.bind(request);
    request.setTimeout = (ms, onTimeout) => setRequestTimeout(ownerOf(url) === ownerOf(FIRST) ? 150 : ms, onTimeout);
  };
}

test('a first source that goes silent after its response started stops the download', async (t) => {
  const context = await setUp(t, { first: sendHalf(GOOD), second: sendWhole(GOOD) });
  // The test fires the request's own timeout once bytes arrived, so no clock decides.
  let fireTimeout = null;
  context.onClientRequest = (request) => {
    request.setTimeout = (_ms, onTimeout) => { fireTimeout = onTimeout; };
  };
  await assert.rejects(context.run({ onProgress: () => setImmediate(fireTimeout) }), (error) => {
    assert.equal(error.cause.message, 'Timed out waiting for data on an open connection.');
    return failsWith(INTERRUPTED)(error);
  });
  assert.deepEqual(context.askedUrls(), [FIRST]);
  assert.deepEqual(fs.readdirSync(context.dir), []);
});

test('a transfer that breaks after its response started stops the download', async (t) => {
  const context = await setUp(t, { first: sendHalf(GOOD), second: sendWhole(GOOD) });
  await assert.rejects(context.run({ onProgress: () => context.breakConnection(FIRST) }), failsWith(INTERRUPTED));
  assert.deepEqual(context.askedUrls(), [FIRST]);
  assert.deepEqual(fs.readdirSync(context.dir), []);
});

test('failures that are not "cannot be reached" stop at the first source and leave no file', async (t) => {
  const checksum = 'Download failed: the file checksum does not match the expected value. Try again.';
  const tooLarge = 'Download failed: the file is larger than expected. Try again later.';
  for (const [label, first, message] of [
    ['wrong bytes', sendWhole(WRONG), checksum],
    ['too short, with a length that says so', sendWhole(GOOD.subarray(0, 20)), checksum],
    ['too large', sendWhole(Buffer.alloc(GOOD.length * 2, 'x')), tooLarge],
    ['reset before the headers', (request) => request.socket.resetAndDestroy(), UNREACHABLE],
    ['closed before the headers', (request) => request.socket.destroy(), UNREACHABLE],
    ['no TLS', 'not-tls', UNREACHABLE],
    ['HTTP 400', sendStatus(400), 'Download failed: huggingface.co returned HTTP 400. Try again later.'],
    ['HTTP 429', sendStatus(429), 'Download failed: huggingface.co returned HTTP 429. Try again later.'],
    ['redirect to a host that is not on the list', redirectTo('https://example.com/model.bin'),
      'Download failed: example.com is not an approved download source.'],
    ['redirect to plain HTTP', redirectTo('http://huggingface.co/model.bin'),
      'Download failed: the download source does not use HTTPS.'],
  ]) {
    await t.test(label, async (t2) => {
      const context = await setUp(t2, { first, second: sendWhole(GOOD) });
      await assert.rejects(context.run(), failsWith(message));
      assert.deepEqual(context.askedUrls(), [FIRST]);
      assert.deepEqual(fs.readdirSync(context.dir), []);
    });
  }
});

test('a certificate that is refused stops the download', async (t) => {
  // A stand-in: a real certificate failure needs a private key in the repository.
  const context = await setUp(t, { first: 'refused', second: sendWhole(GOOD) });
  context.onClientRequest = (request) => request.destroy(
    Object.assign(new Error('self-signed certificate'), { code: 'DEPTH_ZERO_SELF_SIGNED_CERT' }),
  );
  await assert.rejects(context.run(), failsWith(UNREACHABLE));
  assert.deepEqual(context.askedUrls(), [FIRST]);
});

test('a file that cannot be written stops the download', async (t) => {
  const context = await setUp(t, { first: sendWhole(GOOD), second: sendWhole(GOOD) });
  fs.mkdirSync(context.destinationPath);
  await assert.rejects(context.run(), failsWith(
    'Download failed: could not save the file. Check free disk space and folder permissions, then try again.',
  ));
  assert.deepEqual(context.askedUrls(), [FIRST]);
});

test('the second source is held to the same size and SHA-256', async (t) => {
  for (const [label, second, message] of [
    ['wrong bytes', sendWhole(WRONG), /checksum does not match/],
    ['too large', sendWhole(Buffer.alloc(GOOD.length * 2, 'x')), /larger than expected/],
  ]) {
    await t.test(label, async (t2) => {
      const context = await setUp(t2, { first: 'refused', second });
      await assert.rejects(context.run(), message);
      assert.deepEqual(context.askedUrls(), [FIRST, SECOND]);
      assert.deepEqual(fs.readdirSync(context.dir), []);
    });
  }
});

test('behind a redirect, an unreachable storage host is an unreachable source', async (t) => {
  await t.test('refused storage host', async (t2) => {
    const context = await setUp(t2, { first: redirectTo(STORAGE), storage: 'refused', second: sendWhole(GOOD) });
    await context.run();
    assert.deepEqual(context.askedUrls(), [FIRST, STORAGE, SECOND]);
    assertOnlyTheGoodFile(context);
  });
  await t.test('storage host that breaks off', async (t2) => {
    const context = await setUp(t2, { first: redirectTo(STORAGE), storage: sendHalf(GOOD), second: sendWhole(GOOD) });
    await assert.rejects(context.run({ onProgress: () => context.breakConnection(STORAGE) }), failsWith(INTERRUPTED));
    assert.deepEqual(context.askedUrls(), [FIRST, STORAGE]);
  });
  await t.test('storage host with wrong bytes', async (t2) => {
    const context = await setUp(t2, { first: redirectTo(STORAGE), storage: sendWhole(WRONG), second: sendWhole(GOOD) });
    await assert.rejects(context.run(), /checksum does not match/);
    assert.deepEqual(context.askedUrls(), [FIRST, STORAGE]);
  });
});

test('offline, the person reads one plain sentence', async (t) => {
  const context = await setUp(t, { first: 'unknown-host', second: 'unknown-host' });
  await assert.rejects(context.run(), failsWith(UNREACHABLE));
  assert.deepEqual(context.askedUrls(), [FIRST, SECOND]);
  assert.deepEqual(fs.readdirSync(context.dir), []);
});

/** Leaves 20 wrong bytes of the first source on disk, as a broken earlier attempt does. */
async function leavePartialOfFirstSource(context) {
  await assert.rejects(context.run({ onProgress: () => context.breakConnection(FIRST) }), failsWith(INTERRUPTED));
  assert.deepEqual(fs.readFileSync(context.destinationPath), WRONG.subarray(0, 20));
  assert.equal(JSON.parse(fs.readFileSync(getDownloadMetaPath(context.destinationPath), 'utf8')).url, FIRST);
  context.asked.length = 0;
}

test('a partial file of the first source is never continued with the second', async (t) => {
  // The same validator from both servers: only the recorded address can tell them apart.
  const etag = { etag: '"same-tag"' };

  await t.test('the second source sends the whole file', async (t2) => {
    const context = await setUp(t2, { first: sendHalf(WRONG, etag), second: sendWhole(GOOD, etag) });
    await leavePartialOfFirstSource(context);
    await context.replace(FIRST, 'refused');
    await context.run();
    assert.deepEqual(context.askedUrls(), [FIRST, SECOND]);
    assert.equal(context.asked[0].headers.Range, 'bytes=20-');
    assert.equal(context.asked[1].headers.Range, undefined);
    assertOnlyTheGoodFile(context);
  });

  await t.test('the second source breaks off, and its part belongs to it alone', async (t2) => {
    const context = await setUp(t2, { first: sendHalf(WRONG, etag), second: sendHalf(GOOD, etag) });
    await leavePartialOfFirstSource(context);
    await context.replace(FIRST, 'refused');
    await assert.rejects(context.run({ onProgress: () => context.breakConnection(SECOND) }), failsWith(INTERRUPTED));
    assert.deepEqual(fs.readFileSync(context.destinationPath), GOOD.subarray(0, 20));
    assert.equal(JSON.parse(fs.readFileSync(getDownloadMetaPath(context.destinationPath), 'utf8')).url, SECOND);

    // The first source is back: it starts from zero and does not continue the second one's part.
    await context.replace(FIRST, sendWhole(GOOD, etag));
    context.asked.length = 0;
    await context.run();
    assert.deepEqual(context.askedUrls(), [FIRST]);
    assert.equal(context.asked[0].headers.Range, undefined);
    assertOnlyTheGoodFile(context);
  });
});

test('a cancel around the switch ends as a cancel and leaves no file', async (t) => {
  await t.test('after the first source failed, before the second is asked', async (t2) => {
    const context = await setUp(t2, { first: sendHalf(WRONG, { etag: '"tag"' }), second: sendWhole(GOOD) });
    await leavePartialOfFirstSource(context);
    await context.replace(FIRST, 'refused');
    const controller = new AbortController();
    const cancelAfterFailure = (options) => downloadFile(options).catch((error) => {
      assert.equal(error.message, UNREACHABLE);
      controller.abort();
      throw error;
    });
    await assert.rejects(context.run({ cancelSignal: controller.signal }, cancelAfterFailure), isCancel);
    assert.deepEqual(context.askedUrls(), [FIRST]);
    assert.deepEqual(fs.readdirSync(context.dir), []);
  });

  await t.test('after the last source failed', async (t2) => {
    const context = await setUp(t2, { first: 'refused', second: 'refused' });
    const controller = new AbortController();
    const cancelAfterSecond = (options) => downloadFile(options).catch((error) => {
      if (options.url === SECOND) controller.abort();
      throw error;
    });
    await assert.rejects(context.run({ cancelSignal: controller.signal }, cancelAfterSecond), isCancel);
    assert.deepEqual(fs.readdirSync(context.dir), []);
  });

  await t.test('while the second source is asked', async (t2) => {
    const controller = new AbortController();
    const context = await setUp(t2, { first: 'refused', second: () => controller.abort() });
    await assert.rejects(context.run({ cancelSignal: controller.signal }), isCancel);
    assert.deepEqual(context.askedUrls(), [FIRST, SECOND]);
    assert.deepEqual(fs.readdirSync(context.dir), []);
  });

  await t.test('while the first source is asked', async (t2) => {
    const controller = new AbortController();
    const context = await setUp(t2, { first: () => controller.abort(), second: sendWhole(GOOD) });
    await assert.rejects(context.run({ cancelSignal: controller.signal }), isCancel);
    assert.deepEqual(context.askedUrls(), [FIRST]);
    assert.deepEqual(fs.readdirSync(context.dir), []);
  });

  await t.test('while the second source sends the file', async (t2) => {
    const controller = new AbortController();
    const context = await setUp(t2, { first: 'refused', second: sendHalf(GOOD, { etag: '"tag"' }) });
    await assert.rejects(
      context.run({ cancelSignal: controller.signal, onProgress: () => controller.abort() }), isCancel,
    );
    assert.deepEqual(fs.readdirSync(context.dir), []);
  });
});

// ---------------------------------------------------------------------------
// One set-up with several files: a source that could not be reached is not asked first again
// ---------------------------------------------------------------------------

/** The addresses of one file. Every file has its own repository, as models and the VAD do. */
const ours = (name) => `https://huggingface.co/avanevis/${name}/resolve/pin/${name}.bin`;
const original = (name) => `https://huggingface.co/author/${name}/resolve/pin/${name}.bin`;

/** Downloads the files one after the other, as a set-up does, with one memory unless `options` has another. */
async function runSetup(context, names, options = {}) {
  const unreachableSources = new Set();
  for (const name of names) {
    await context.run({
      urls: [ours(name), original(name)],
      destinationPath: path.join(context.dir, `${name}.bin`),
      unreachableSources,
      ...options,
    });
  }
}

function assertGoodFiles(context, names) {
  assert.deepEqual(fs.readdirSync(context.dir).sort(), names.map((name) => `${name}.bin`).sort());
  for (const name of names) assert.deepEqual(fs.readFileSync(path.join(context.dir, `${name}.bin`)), GOOD);
}

test('within one set-up, a source that could not be reached is asked first only once', async (t) => {
  for (const [label, first] of [['never answers', () => {}], ['refuses', 'refused']]) {
    await t.test(label, async (t2) => {
      const context = await setUp(t2, { first, second: sendWhole(GOOD) });
      giveUpOnOurCopySoon(context);
      await runSetup(context, ['a', 'b', 'c']);
      assert.deepEqual(context.askedUrls(), [ours('a'), original('a'), original('b'), original('c')]);
      assertGoodFiles(context, ['a', 'b', 'c']);
    });
  }
});

test('an answer that a source cannot serve one file is not remembered', async (t) => {
  for (const status of [404, 503]) {
    await t.test(`HTTP ${status}`, async (t2) => {
      const first = (request, response) => (
        request.url.startsWith('/avanevis/a/') ? sendStatus(status) : sendWhole(GOOD))(request, response);
      const context = await setUp(t2, { first, second: sendWhole(GOOD) });
      await runSetup(context, ['a', 'b']);
      assert.deepEqual(context.askedUrls(), [ours('a'), original('a'), ours('b')]);
      assertGoodFiles(context, ['a', 'b']);
    });
  }
});

test('a remembered source is still asked when the other cannot serve a file', async (t) => {
  const missingB = (request, response) => (
    request.url.startsWith('/author/b/') ? sendStatus(404) : sendWhole(GOOD))(request, response);

  await t.test('it is back', async (t2) => {
    const context = await setUp(t2, { first: 'refused', second: missingB });
    const unreachableSources = new Set();
    await runSetup(context, ['a'], { unreachableSources });
    await context.replace(FIRST, sendWhole(GOOD));
    await runSetup(context, ['b', 'c'], { unreachableSources });
    assert.deepEqual(context.askedUrls(), [ours('a'), original('a'), original('b'), ours('b'), original('c')]);
    assertGoodFiles(context, ['a', 'b', 'c']);
  });

  await t.test('it is still unreachable: its error, and no third try', async (t2) => {
    const context = await setUp(t2, { first: 'refused', second: missingB });
    await assert.rejects(runSetup(context, ['a', 'b', 'c']), failsWith(UNREACHABLE));
    assert.deepEqual(context.askedUrls(), [ours('a'), original('a'), original('b'), ours('b')]);
    assertGoodFiles(context, ['a']);
  });
});

test('a stop is a stop at whichever source it happens, also in the turned order', async (t) => {
  for (const [label, second, message] of [
    ['wrong bytes', sendWhole(WRONG), /checksum does not match/],
    ['reset before the headers', (request) => request.socket.resetAndDestroy(), failsWith(UNREACHABLE)],
    ['redirect to a host that is not on the list', redirectTo('https://example.com/model.bin'), /not an approved download source/],
  ]) {
    await t.test(label, async (t2) => {
      const context = await setUp(t2, { first: 'refused', second: sendWhole(GOOD) });
      const unreachableSources = new Set();
      await runSetup(context, ['a'], { unreachableSources });
      await context.replace(FIRST, sendWhole(GOOD));
      await context.replace(SECOND, second);
      await assert.rejects(runSetup(context, ['b'], { unreachableSources }), message);
      assert.deepEqual(context.askedUrls(), [ours('a'), original('a'), original('b')]);
      assertGoodFiles(context, ['a']);
    });
  }
});

test('a new set-up asks our copy first again, and so does a download without a memory', async (t) => {
  const context = await setUp(t, { first: 'refused', second: sendWhole(GOOD) });
  await runSetup(context, ['a']);
  await runSetup(context, ['b']);
  await runSetup(context, ['c', 'd'], { unreachableSources: undefined });
  assert.deepEqual(context.askedUrls(), ['a', 'b', 'c', 'd'].flatMap((name) => [ours(name), original(name)]));
});

test('a file with one address is asked there, remembered or not', async (t) => {
  const context = await setUp(t, { first: 'refused', second: sendWhole(GOOD) });
  const unreachableSources = new Set();
  await runSetup(context, ['a'], { unreachableSources });
  await context.replace(FIRST, sendWhole(GOOD));
  await runSetup(context, ['b'], { unreachableSources, urls: [ours('b')] });
  assert.deepEqual(context.askedUrls(), [ours('a'), original('a'), ours('b')]);
});

test('a cancel in the turned order ends as a cancel and leaves no file', async (t) => {
  const controller = new AbortController();
  const second = (request, response) => {
    if (request.url.startsWith('/author/b/')) controller.abort();
    else sendWhole(GOOD)(request, response);
  };
  const context = await setUp(t, { first: 'refused', second });
  await assert.rejects(runSetup(context, ['a', 'b'], { cancelSignal: controller.signal }), isCancel);
  assert.deepEqual(context.askedUrls(), [ours('a'), original('a'), original('b')]);
  assertGoodFiles(context, ['a']);
});

test('the turned order never continues a part of the other source', async (t) => {
  const etag = { etag: '"same-tag"' };
  const context = await setUp(t, { first: sendHalf(WRONG, etag), second: sendWhole(GOOD, etag) });
  await leavePartialOfFirstSource(context);
  // Another file finds our copy unreachable; then the file with the part is asked at the original first.
  await context.replace(FIRST, 'refused');
  const unreachableSources = new Set();
  await runSetup(context, ['a'], { unreachableSources });
  context.asked.length = 0;
  await context.run({ unreachableSources });
  assert.deepEqual(context.askedUrls(), [SECOND]);
  assert.equal(context.asked[0].headers.Range, undefined);
  assert.deepEqual(fs.readFileSync(context.destinationPath), GOOD);
  assert.equal(fs.existsSync(getDownloadMetaPath(context.destinationPath)), false);
});
