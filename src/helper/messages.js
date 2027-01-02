'use strict';

/**
 * The line between the window of v0.6.0 and this helper: one JSON object on each line of standard input and output.
 * The contract is in docs/development/contracts/ipc.md ("The helper of the new window").
 */

/** Above the largest answer, the library with all its search texts. A longer line means that something is broken. */
const MAX_LINE_BYTES = 64 * 1024 * 1024;

/**
 * JSON would turn these numbers into `null` without a word, and "empty" would arrive in place of a number. Half of a
 * letter, from a text that was cut inside an emoji, is no text outside of JavaScript, and would end the line.
 */
function checkForJson(key, value) {
  if (typeof value === 'string') return value.toWellFormed();
  if (typeof value === 'number' && !Number.isFinite(value)) throw new TypeError(`"${key}" is ${value}, which cannot be sent.`);
  return value;
}

/**
 * @param {NodeJS.ReadableStream} input
 * @param {object} on
 * @param {(message: object) => void} on.message
 * @param {(reason: string) => void} on.end Once: the other side is gone, or what it sends cannot be read.
 */
function readMessages(input, { message, end }) {
  let parts = [];
  let length = 0;
  let hasEnded = false;
  const finish = (reason) => {
    if (hasEnded) return;
    hasEnded = true;
    end(reason);
  };
  const readLine = (line) => {
    if (line.length === 0) return;
    let parsed;
    try {
      parsed = JSON.parse(line.toString('utf8'));
    } catch {
      return finish('a line is not JSON');
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return finish('a line is not an object');
    message(parsed);
  };
  input.on('data', (chunk) => {
    let from = 0;
    while (!hasEnded) {
      const at = chunk.indexOf(0x0a, from);
      const part = chunk.subarray(from, at < 0 ? chunk.length : at);
      length += part.length;
      if (length > MAX_LINE_BYTES) return finish('a line is too long');
      parts.push(part);
      if (at < 0) return;
      const line = Buffer.concat(parts, length);
      parts = [];
      length = 0;
      from = at + 1;
      readLine(line);
    }
  });
  input.on('end', () => finish('closed'));
  input.on('close', () => finish('closed'));
  input.on('error', () => finish('closed'));
}

/** Returns `send(message)`, which throws for what JSON cannot carry, and `whenSent()`. */
function createSender(output) {
  let isGone = false;
  // The window can die at any moment. Its end is noticed on the input.
  output.on('error', () => { isGone = true; });
  function send(message) {
    const line = `${JSON.stringify(message, checkForJson)}\n`;
    if (Buffer.byteLength(line) > MAX_LINE_BYTES) throw new RangeError('The answer is too large to be sent.');
    if (!isGone) output.write(line);
  }
  const whenSent = () => new Promise((resolve) => {
    if (isGone) resolve();
    else output.write('', resolve);
  });
  return { send, whenSent };
}

module.exports = { MAX_LINE_BYTES, readMessages, createSender };
