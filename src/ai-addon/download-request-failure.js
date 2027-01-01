'use strict';

// What a failed request says about its source: only "cannot be reached" may lead to the next source.

/**
 * `failureCode` of a download error whose source could not be reached. It is not in `error.code`,
 * because setup flows pass that on to the page, where it picks the text and the next step.
 */
const SOURCE_UNREACHABLE = 'SOURCE_UNREACHABLE';

/**
 * `failureCode` when something between here and the source lets this connection not through: a reset before any answer,
 * or a redirect to a host that is not on the list. No other source is asked because of it, but the helper of the
 * summary models is, which uses the proxy of the system and follows the source by itself.
 */
const SOURCE_BLOCKED = 'SOURCE_BLOCKED';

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

/**
 * The cause of a request that timed out, for the log. It names no limit: Node's default agent has a
 * shorter one of its own that ends a connection attempt.
 */
function createTimeoutError({ connected }) {
  const message = connected ? 'Timed out waiting for data on an open connection.' : 'Timed out before a connection was made.';
  return Object.assign(new Error(message), { code: NO_DATA_TIMEOUT });
}

/**
 * True when a request that got no response failed because its source cannot be reached. The caller
 * must know that no response started: the same codes can also end a transfer. When all addresses of a
 * host fail, Node reports one error with the failure of each in `errors`, and the code of the first on
 * itself. Every one must then be on the list, so that the order of the addresses does not decide.
 */
function isUnreachableCause(cause) {
  const failures = Array.isArray(cause?.errors) && cause.errors.length > 0 ? cause.errors : [cause];
  return failures.every((failure) => UNREACHABLE_CAUSE_CODES.has(failure?.code));
}

module.exports = {
  SOURCE_BLOCKED,
  SOURCE_UNREACHABLE,
  createTimeoutError,
  isUnreachableCause,
};
