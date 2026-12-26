'use strict';

// What a failed request says about its source: only "cannot be reached" may lead to the next source.

/**
 * `failureCode` of a download error whose source could not be reached. It is not in `error.code`,
 * because setup flows pass that on to the page, where it picks the text and the next step.
 */
const SOURCE_UNREACHABLE = 'SOURCE_UNREACHABLE';

const NO_DATA_TIMEOUT = 'DOWNLOAD_NO_DATA_TIMEOUT';

// The whole allowance. Any other failure stops the download: a certificate or TLS failure means that
// something answers in the source's name, and a reset means that something was there.
const UNREACHABLE_CAUSE_CODES = new Set([
  'ECONNREFUSED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ETIMEDOUT',
  // Node's own connect timeout, when a host has several addresses.
  'ERR_SOCKET_CONNECTION_TIMEOUT',
  NO_DATA_TIMEOUT,
]);

function createNoDataTimeoutError(timeoutMs) {
  return Object.assign(new Error(`No data received for ${timeoutMs} ms.`), { code: NO_DATA_TIMEOUT });
}

/**
 * True when a request that got no response failed because its source cannot be reached. The caller
 * must know that no response started: the same codes can also end a transfer. When all addresses of a
 * host fail, Node reports an AggregateError with the code of the first one.
 */
function isUnreachableCause(cause) {
  return Boolean(cause) && UNREACHABLE_CAUSE_CODES.has(cause.code);
}

module.exports = {
  SOURCE_UNREACHABLE,
  createNoDataTimeoutError,
  isUnreachableCause,
};
