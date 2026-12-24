'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { createModelDownloader, isModelDownloadUrl, isTemporaryDownloadError } = require('../../scripts/lib/model-download');
const { ensurePinnedFile } = require('../../scripts/run-speakrs-cpu-smoke');
const { verifyArtifactDownload } = require('../../scripts/verify-speakrs-packaging');
const { serveHttpsLocally } = require('./fixtures/download-server');

const CONTENTS = 'pinned model bytes';
const SOURCE = 'https://huggingface.co/example/model/resolve/1/model.bin';
const CDN = 'https://us.aws.cdn.hf.co/model.bin?sig=secret';
const PIN = {
  path: 'nested/model.bin',
  fileName: 'model.bin',
  downloadUrl: SOURCE,
  sizeBytes: CONTENTS.length,
  sha256: crypto.createHash('sha256').update(CONTENTS).digest('hex'),
};
// Both users of the download, each with its own check of the finished file.
const CALLERS = { 'release check': verifyArtifactDownload, 'CPU smoke test': ensurePinnedFile };

const good = (response) => response.end(CONTENTS);
const status = (code) => (response) => response.writeHead(code).end('no');
const drop = (response) => response.destroy();
const dropHalfway = (response) => {
  response.writeHead(200, { 'Content-Length': CONTENTS.length });
  response.write(CONTENTS.slice(0, 7), () => response.destroy());
};
const silence = () => {};
const stall = (response) => response.write(CONTENTS.slice(0, 7));

/** The source redirects to the CDN, which gives one of `answers` per try; the last one repeats. */
async function setUp(t, answers, options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-model-download-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const state = { dir, clock: 0, waits: [], lines: [], tries: 0 };
  await serveHttpsLocally(t, (url, response) => {
    if (url.hostname === 'huggingface.co') {
      response.writeHead(302, { Location: CDN }).end();
      return;
    }
    const answer = answers[Math.min(state.tries, answers.length - 1)];
    state.tries += 1;
    answer(response, state);
  });
  state.download = createModelDownloader({
    now: () => state.clock,
    wait: async (ms) => { state.waits.push(ms); state.clock += ms; },
    log: (line) => state.lines.push(line),
    ...options,
  });
  state.files = () => fs.readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile()).map((entry) => entry.name);
  return state;
}

for (const [name, ensure] of Object.entries(CALLERS)) {
  test(`${name}: a timeout, a dropped connection and a server error are tried again with a growing wait`, async (t) => {
    const state = await setUp(t, [status(503), dropHalfway, status(429), drop, good]);
    const file = await ensure(PIN, state.dir, state.download);
    assert.equal(fs.readFileSync(file, 'utf8'), CONTENTS);
    assert.deepEqual(state.files(), ['model.bin']);
    assert.equal(state.tries, 5);
    assert.deepEqual(state.waits, [5000, 15000, 45000, 120000]);
    assert.match(state.lines[0], /HTTP 503 from us\.aws\.cdn\.hf\.co\. Try 1 of 5 failed; trying again in 5 seconds\.$/);
    assert.doesNotMatch(state.lines.join('\n'), /secret/);
  });

  test(`${name}: when it does not get better, it fails with the reason and leaves no file`, async (t) => {
    const state = await setUp(t, [status(500)]);
    await assert.rejects(ensure(PIN, state.dir, state.download), /HTTP 500 from us\.aws\.cdn\.hf\.co \(tried 5 times\)/);
    assert.equal(state.tries, 5);
    assert.deepEqual(state.files(), []);
  });

  test(`${name}: nothing else is tried again`, async (t) => {
    for (const [answer, message] of [
      [status(401), /HTTP 401/],
      [status(403), /HTTP 403/],
      [status(404), /HTTP 404/],
      [(response) => response.end('x'.repeat(CONTENTS.length)), /mismatch/i],
      [(response) => response.end(CONTENTS.slice(0, 7)), /mismatch/i],
      [(response) => response.writeHead(302, { Location: 'https://example.org/model.bin' }).end(), /Refusing redirect to https:\/\/example\.org/],
      [(response) => response.writeHead(302, { Location: 'https://huggingface.co:444/model.bin' }).end(), /Refusing redirect to https:\/\/huggingface\.co/],
    ]) {
      await t.test(String(message), async (inner) => {
        const state = await setUp(inner, [answer, good]);
        await assert.rejects(ensure(PIN, state.dir, state.download), message);
        assert.equal(state.tries, 1);
        assert.deepEqual(state.waits, []);
        assert.deepEqual(state.files(), []);
      });
    }
  });
}

test('a host that does not answer and a download that stalls count as timeouts', async (t) => {
  for (const [answer, limits, reason] of [
    [silence, { connectTimeoutMs: 500 }, /timed out after 500ms connecting to us\.aws\.cdn\.hf\.co\. Try 1/],
    [stall, { idleTimeoutMs: 50 }, /stalled after 50ms with no data from us\.aws\.cdn\.hf\.co\. Try 1/],
  ]) {
    await t.test(String(reason), async (inner) => {
      const state = await setUp(inner, [answer, good], limits);
      const file = path.join(state.dir, 'model.bin');
      await state.download(SOURCE, file);
      assert.equal(fs.readFileSync(file, 'utf8'), CONTENTS);
      assert.match(state.lines[0], reason);
    });
  }
});

test('all files of a run share one time limit, also while a download is still moving', async (t) => {
  const tooLate = await setUp(t, [good, (response, state) => { state.clock += 70000; status(502)(response); }], { totalLimitMs: 120000 });
  await tooLate.download(SOURCE, path.join(tooLate.dir, 'first'));
  await assert.rejects(
    tooLate.download(SOURCE, path.join(tooLate.dir, 'second')),
    /reached their limit of 2 minutes at https:\/\/huggingface\.co\/.*Last failure: .*HTTP 502/,
  );
  assert.deepEqual(tooLate.waits, [5000]);
});

test('a download that never ends is stopped at the limit', async (t) => {
  const state = await setUp(t, [stall], { totalLimitMs: 100 });
  await assert.rejects(state.download(SOURCE, path.join(state.dir, 'model.bin')), /reached their limit/);
  assert.equal(state.tries, 1);
});

test('faults of this computer and refused addresses are not temporary', () => {
  for (const code of ['ENOSPC', 'EACCES', 'EEXIST', 'ENOTFOUND', 'ECONNREFUSED', 'CERT_HAS_EXPIRED', undefined]) {
    assert.equal(isTemporaryDownloadError(Object.assign(new Error('x'), { code })), false, code);
  }
  const several = new AggregateError([{ code: 'ENETUNREACH' }, { code: 'ETIMEDOUT' }]);
  assert.equal(isTemporaryDownloadError(several), true);
  for (const url of [SOURCE, CDN, 'https://us.gcp.cdn.hf.co/x', 'https://europe-west4.us.gcp.cdn.hf.co/x']) {
    assert.equal(isModelDownloadUrl(url), true, url);
  }
  for (const url of ['http://us.gcp.cdn.hf.co/x', 'https://evil.cdn.hf.co/x', 'https://example.org/x']) {
    assert.equal(isModelDownloadUrl(url), false, url);
  }
  // One host the app knows as well, and one that is only in the list of this helper.
  for (const host of ['huggingface.co', 'us.gcp.cdn.hf.co']) {
    assert.equal(isModelDownloadUrl(`https://${host}:443/x`), true, host);
    for (const url of [`https://${host}:444/x`, `https://user@${host}/x`, `https://:secret@${host}/x`]) {
      assert.equal(isModelDownloadUrl(url), false, url);
    }
  }
});
