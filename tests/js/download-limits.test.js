'use strict';

// The limits of one download, over real sockets: how much it may take, how often it may be sent on,
// and what it may write to.

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { downloadFile } = require('../../src/ai-addon/download-helpers');
const { serveHttpsLocally } = require('./fixtures/download-server');

const URL_OF_FILE = 'https://huggingface.co/example/model/resolve/1/model.bin';
const CONTENTS = 'the pinned bytes of a model';
const sha256 = crypto.createHash('sha256').update(CONTENTS).digest('hex');
const LIMIT = { timeout: 8000 };

function setUp(t) {
  t.mock.method(console, 'warn', () => {});
  t.mock.method(console, 'error', () => {});
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-download-limits-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return { dir, target: path.join(dir, 'model.bin') };
}

const download = (destinationPath, options = {}) => downloadFile({
  url: URL_OF_FILE, destinationPath, expectedSizeBytes: CONTENTS.length, expectedSha256: sha256, ...options,
});
const putPart = (target, text, totalBytes = CONTENTS.length) => {
  fs.writeFileSync(target, text);
  fs.writeFileSync(`${target}.meta.json`, JSON.stringify({ url: URL_OF_FILE, etag: '"one"', totalBytes }));
};

for (const ends of [true, false]) {
  test(`a source that gives no length and ${ends ? 'sends too much' : 'never stops'} is stopped at the size limit`, LIMIT, async (t) => {
    const { dir, target } = setUp(t);
    let sent = 0;
    await serveHttpsLocally(t, (_url, response) => {
      response.writeHead(200);
      if (ends) {
        response.write(Buffer.alloc(3000));
        response.end(Buffer.alloc(3000));
        return;
      }
      const timer = setInterval(() => { sent += 1000; response.write(Buffer.alloc(1000)); }, 5);
      response.on('close', () => clearInterval(timer));
    });
    await assert.rejects(download(target, { expectedSizeBytes: 2000 }), /larger than expected/);
    assert.ok(sent < 200000, `${sent} bytes sent`);
    assert.deepEqual(fs.readdirSync(dir), []);
  });
}

test('a part that would grow over the size limit is refused, whether the source says so or not', LIMIT, async (t) => {
  for (const total of ['9000', '*']) {
    const { dir, target } = setUp(t);
    putPart(target, 'x'.repeat(100), 0);
    const mock = await serveHttpsLocally(t, (_url, response) => {
      response.writeHead(206, { 'Content-Range': `bytes 100-${total === '*' ? 5999 : 8999}/${total}`, ETag: '"one"' });
      response.write(Buffer.alloc(4000));
      response.end(Buffer.alloc(1900));
    });
    await assert.rejects(download(target, { expectedSizeBytes: 2000 }), /larger than expected/);
    assert.equal(mock.length, 1);
    assert.deepEqual(fs.readdirSync(dir), []);
    t.mock.restoreAll();
  }
});

test('a source that sends the request on for ever is refused', LIMIT, async (t) => {
  const { dir, target } = setUp(t);
  const asked = await serveHttpsLocally(t, (url, response) => {
    if (asked.length > 30) response.destroy();
    else response.writeHead(302, { Location: `${url.origin}/example/model/resolve/1/${asked.length}` }).end();
  });
  await assert.rejects(download(target), /redirected too many times/);
  assert.ok(asked.length <= 10, `${asked.length} requests`);
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('an answer that starts at another byte is not put behind the part', LIMIT, async (t) => {
  const { target } = setUp(t);
  putPart(target, CONTENTS.slice(0, 10));
  const answers = [];
  await serveHttpsLocally(t, (_url, response) => {
    answers.push(response.req.headers.range || 'whole');
    if (answers.length === 1) {
      response.writeHead(206, { 'Content-Range': `bytes 5-${CONTENTS.length - 1}/${CONTENTS.length}`, ETag: '"one"' }).end(CONTENTS.slice(5));
    } else {
      response.end(CONTENTS);
    }
  });
  await download(target);
  assert.equal(fs.readFileSync(target, 'utf8'), CONTENTS);
  assert.deepEqual(answers, ['bytes=10-', 'whole']);
});

test('a download never continues or writes through a link', { ...LIMIT, skip: process.platform === 'win32' }, async (t) => {
  const { dir, target } = setUp(t);
  const outside = path.join(dir, 'a file of somebody else');
  putPart(outside, CONTENTS.slice(0, 10));
  fs.renameSync(`${outside}.meta.json`, `${target}.meta.json`);
  fs.symlinkSync(outside, target);
  const ranges = [];
  await serveHttpsLocally(t, (_url, response) => {
    ranges.push(response.req.headers.range || 'whole');
    response.writeHead(200, { ETag: '"one"' }).end(CONTENTS);
  });
  await download(target);
  assert.deepEqual(ranges, ['whole']);
  assert.equal(fs.readFileSync(outside, 'utf8'), CONTENTS.slice(0, 10));
  assert.equal(fs.lstatSync(target).isSymbolicLink(), false);
  assert.equal(fs.readFileSync(target, 'utf8'), CONTENTS);
});

test('a folder that cannot be made ends the download with a plain sentence', LIMIT, async (t) => {
  const { dir } = setUp(t);
  fs.writeFileSync(path.join(dir, 'not a folder'), '');
  await serveHttpsLocally(t, (_url, response) => response.end(CONTENTS));
  const uncaught = [];
  const listener = (error) => uncaught.push(error);
  process.on('uncaughtException', listener);
  t.after(() => process.off('uncaughtException', listener));
  await assert.rejects(
    Promise.race([
      download(path.join(dir, 'not a folder', 'model.bin')),
      new Promise((resolve) => { setTimeout(resolve, 3000, 'waits for ever').unref(); }),
    ]),
    /could not save the file/i,
  );
  assert.deepEqual(uncaught, []);
});
