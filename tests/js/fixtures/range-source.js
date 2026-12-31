'use strict';

const crypto = require('node:crypto');

const sha256 = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');

/**
 * A handler for serveHttpsLocally that serves `body` as the real sources do: with a strong ETag and ranges. The big
 * hosts ignore an If-Range that no longer fits and answer 206 all the same, so that is the default. `state` can be
 * changed between requests: `stopAt` breaks the connection off after so many bytes of the file, `holdAt` keeps it open
 * there, `answer` replaces the whole answer. `requests` lists what was asked: { url, range }.
 */
function createRangeSource(body, changes = {}) {
  const state = {
    body, etag: `"${sha256(body).slice(0, 12)}"`, checksIfRange: false, stopAt: null, holdAt: null, answer: null, requests: [], ...changes,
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
        if (state.stopAt !== null) setTimeout(() => response.destroy(), 20);
      });
    }
  };
  return state;
}

module.exports = { createRangeSource, sha256 };
