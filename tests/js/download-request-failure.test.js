'use strict';

const assert = require('node:assert/strict');
const http = require('node:http');
const https = require('node:https');
const test = require('node:test');

const { createNoDataTimeoutError, isUnreachableCause } = require('../../src/ai-addon/download-request-failure');

const withCode = (code) => Object.assign(new Error(code), { code });

/** A server on 127.0.0.1 that the test closes, with every socket it still holds. */
async function startServer(t, onRequest) {
  const server = http.createServer(onRequest);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  return server.address().port;
}

/** A port that was free a moment ago and has no listener now. */
async function closedPort() {
  const server = http.createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

function requestError(options, client = http) {
  return new Promise((resolve, reject) => {
    const request = client.get({ host: '127.0.0.1', agent: false, ...options }, (response) => {
      response.resume();
      reject(new Error('The request was answered.'));
    });
    request.on('error', resolve);
    options.onRequest?.(request);
  });
}

test('only the listed codes mean that a source cannot be reached', () => {
  for (const code of [
    'ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH', 'ETIMEDOUT', 'ERR_SOCKET_CONNECTION_TIMEOUT',
  ]) {
    assert.equal(isUnreachableCause(withCode(code)), true, code);
  }
  for (const code of [
    // Something answers in the source's name, but not with a certificate we accept.
    'CERT_HAS_EXPIRED', 'DEPTH_ZERO_SELF_SIGNED_CERT', 'SELF_SIGNED_CERT_IN_CHAIN', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
    'UNABLE_TO_GET_ISSUER_CERT_LOCALLY', 'ERR_TLS_CERT_ALTNAME_INVALID', 'EPROTO', 'ERR_SSL_WRONG_VERSION_NUMBER',
    // Broken connections, local failures, cancels and anything unknown.
    'ECONNRESET', 'ECONNABORTED', 'EPIPE', 'ERR_PROXY_TUNNEL', 'EADDRNOTAVAIL', 'EACCES', 'EPERM', 'EMFILE',
    'ENOSPC', 'ENOENT', 'AI_ADDON_SETUP_CANCELLED', 'ABORT_ERR', 'CHECKSUM_MISMATCH', 'CONNECTION_FAILED', 'SOMETHING_NEW',
  ]) {
    assert.equal(isUnreachableCause(withCode(code)), false, code);
  }
});

test('the words of a failure never decide', () => {
  for (const cause of [
    new Error('connect ECONNREFUSED 127.0.0.1:443'), new Error('getaddrinfo ENOTFOUND huggingface.co'),
    new Error('No data received for 300000 ms.'), 'ENOTFOUND', null, undefined, {},
  ]) {
    assert.equal(isUnreachableCause(cause), false);
  }
});

test('a no-data timeout keeps its text for the log and is recognised by its code', () => {
  const error = createNoDataTimeoutError(1500);
  assert.equal(error.message, 'No data received for 1500 ms.');
  assert.equal(isUnreachableCause(error), true);
});

test('real socket errors: a refused connection cannot be reached, a reset and a TLS failure are something else', async (t) => {
  const refused = await requestError({ port: await closedPort() });
  assert.equal(refused.code, 'ECONNREFUSED');
  assert.equal(isUnreachableCause(refused), true);

  const resetPort = await startServer(t, (request) => request.socket.resetAndDestroy());
  const reset = await requestError({ port: resetPort });
  assert.equal(reset.code, 'ECONNRESET');
  assert.equal(isUnreachableCause(reset), false);

  // An HTTPS request to a server that does not speak TLS: a real handshake failure.
  const plainPort = await startServer(t, (_request, response) => response.end());
  const tls = await requestError({ port: plainPort }, https);
  assert.match(tls.code, /^(EPROTO|ERR_SSL_)/);
  assert.equal(isUnreachableCause(tls), false);
});

test('a host with several addresses that all refuse cannot be reached', async () => {
  const error = await requestError({
    host: 'model-copy.invalid',
    port: await closedPort(),
    autoSelectFamily: true,
    // Answers like dns.lookup, without a resolver.
    lookup: (_hostname, options, callback) => process.nextTick(callback, null, [
      { address: '127.0.0.1', family: 4 }, { address: '::1', family: 6 },
    ]),
  });
  assert.equal(error.errors.length, 2);
  assert.equal(isUnreachableCause(error), true);
});
