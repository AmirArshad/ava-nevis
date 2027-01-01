'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { serveHttpsLocally } = require('./download-server');

const sha256 = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');

/**
 * A handler for serveHttpsLocally that serves `body` as the real sources do: with a strong ETag and ranges. The big
 * hosts ignore an If-Range that no longer fits and answer 206 all the same, so that is the default. `state` can be
 * changed between requests: `stopAt` breaks the connection off after so many bytes of the file, `holdAt` keeps it open
 * there, `isSaved(bytes)` says that so much is on the disk and the connection may break, `answer` replaces the whole answer. `requests` lists what was asked: { url, range }.
 */
function createRangeSource(body, changes = {}) {
  const state = {
    body, etag: `"${sha256(body).slice(0, 12)}"`, checksIfRange: false, stopAt: null, isSaved: null, holdAt: null, answer: null, requests: [], ...changes,
  };
  state.handler = (url, response, request) => {
    const { range } = request.headers;
    state.requests.push({ url: url.href, range: range || null });
    if (state.answer) {
      state.answer(response, request, url);
      return;
    }
    const asked = range && (!state.checksIfRange || request.headers['if-range'] === state.etag) ? Number(/^bytes=(\d+)-$/.exec(range)[1]) : null;
    const headers = state.etag ? { etag: state.etag } : {};
    if (asked !== null && asked >= state.body.length) {
      response.writeHead(416, { ...headers, 'content-range': `bytes */${state.body.length}` });
      response.end();
      return;
    }
    const start = asked ?? 0;
    response.writeHead(asked === null ? 200 : 206, {
      ...headers,
      'content-length': state.body.length - start,
      ...(asked === null ? {} : { 'content-range': `bytes ${start}-${state.body.length - 1}/${state.body.length}` }),
    });
    const end = state.stopAt ?? state.holdAt;
    if (end === null) {
      response.end(state.body.subarray(start));
    } else {
      response.write(state.body.subarray(start, end), () => {
        if (state.stopAt === null) return;
        // Bytes that arrived and are not written yet are lost with the connection, so a slow computer would save less.
        const latest = Date.now() + 1500;
        const cut = () => {
          if (state.isSaved?.(end) === false && Date.now() < latest) setTimeout(cut, 10);
          else response.destroy();
        };
        setTimeout(cut, 20);
      });
    }
  };
  return state;
}

/**
 * Serves the files of a set-up: `files` maps the end of an address to the bytes. `pauseAt(name, bytes)` answers a
 * signal that is aborted when so much of that file has arrived; `ask()` gives what was asked since the last time, as
 * "name" or "name from <byte>", and lets every file through again.
 */
async function serveFiles(t, files) {
  const asked = [];
  const sources = Object.entries(files).map(([name, body]) => [name, createRangeSource(Buffer.from(body))]);
  await serveHttpsLocally(t, (url, response, request) => {
    const [name, source] = sources.find(([ending]) => decodeURIComponent(url.href).endsWith(ending));
    source.handler(url, response, request);
    const from = source.requests.at(-1).range;
    asked.push(from ? `${name} from ${/\d+/.exec(from)[0]}` : name);
    if (source.holdAt !== null) setTimeout(() => source.controller.abort(), 60);
  });
  return {
    pauseAt(name, bytes) {
      const [, source] = sources.find(([ending]) => ending === name);
      Object.assign(source, { holdAt: bytes, controller: new AbortController() });
      return source.controller.signal;
    },
    ask() {
      for (const [, source] of sources) source.holdAt = null;
      return asked.splice(0);
    },
  };
}

/** The names in the folder of the parts. */
function listParts(userDataDir) {
  const folder = path.join(userDataDir, 'ai-addons', 'download-parts');
  return fs.existsSync(folder) ? fs.readdirSync(folder) : [];
}

module.exports = { createRangeSource, listParts, serveFiles, sha256 };
