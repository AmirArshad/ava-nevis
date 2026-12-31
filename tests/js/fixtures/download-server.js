'use strict';

const http = require('node:http');
const https = require('node:https');

/**
 * Answers every https.get() of a test from a local server, over real sockets. `handler` gets the
 * address that was asked for, as a URL, the answer and the request. Returns the list of those addresses.
 *
 * The test runs without the download cache. Hosted jobs set one for the real build: it would answer
 * in place of the server, and made-up files would land in it.
 */
async function serveHttpsLocally(t, handler) {
  const cacheDir = process.env.AVANEVIS_DOWNLOAD_CACHE_DIR;
  delete process.env.AVANEVIS_DOWNLOAD_CACHE_DIR;
  t.after(() => {
    if (cacheDir !== undefined) process.env.AVANEVIS_DOWNLOAD_CACHE_DIR = cacheDir;
  });

  const requested = [];
  const server = http.createServer((request, response) => {
    const url = new URL(decodeURIComponent(request.url.slice(1)));
    requested.push(url.href);
    handler(url, response, request);
  });
  await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  const { port } = server.address();
  // Like https.get(), also without options.
  t.mock.method(https, 'get', (url, ...rest) => {
    const callback = rest.pop();
    return http.get(`http://127.0.0.1:${port}/${encodeURIComponent(url)}`, { ...rest[0], agent: false }, callback);
  });
  t.after(() => new Promise((resolve) => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  return requested;
}

module.exports = { serveHttpsLocally };
