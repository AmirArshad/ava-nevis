'use strict';

const http = require('node:http');
const https = require('node:https');

/**
 * Answers every https.get() of a test from a local server, over real sockets. `handler` gets the
 * address that was asked for, as a URL. Returns the list of those addresses.
 */
async function serveHttpsLocally(t, handler) {
  const requested = [];
  const server = http.createServer((request, response) => {
    const url = new URL(decodeURIComponent(request.url.slice(1)));
    requested.push(url.href);
    handler(url, response);
  });
  await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  const { port } = server.address();
  t.mock.method(https, 'get', (url, options, callback) =>
    http.get(`http://127.0.0.1:${port}/${encodeURIComponent(url)}`, { ...options, agent: false }, callback));
  t.after(() => new Promise((resolve) => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  return requested;
}

module.exports = { serveHttpsLocally };
