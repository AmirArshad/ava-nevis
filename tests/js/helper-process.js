'use strict';

/** Starts the helper of the new window, or src/main.js as Electron has it, on a new profile. For tests. */

const { fork, spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const readline = require('node:readline');
const { pythonCommand } = require('./python-command');

const ROOT = path.join(__dirname, '../..');
const HELPER = path.join(ROOT, 'src/helper/start.js');
const AS_ELECTRON = path.join(ROOT, 'tests/fixtures/helper/as-electron.js');

const atEnd = new WeakMap();

/** As `t.after`, but the last one runs first: Windows deletes no folder that a running helper still uses. */
function whenDone(t, job) {
  if (!atEnd.has(t)) {
    atEnd.set(t, []);
    t.after(async () => { for (const next of atEnd.get(t).reverse()) await next(); });
  }
  atEnd.get(t).push(job);
}

function newProfile(t) {
  const folder = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-helper-')));
  whenDone(t, () => fs.rmSync(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  return folder;
}

const startMessage = (userData) => ({
  protocol: 1, userData, dataFolder: userData, resources: path.join(ROOT, 'build/resources'), isPackaged: false, version: '0.6.0', languages: ['en'],
});

/**
 * @returns `call(channel, ...args)` gives the whole answer, `next(test)` waits for a message that is no answer,
 *   `send` writes a message, `ended` is the exit code.
 */
function startOwner(t, userData, { asElectron = false, env = {}, start = startMessage(userData) } = {}) {
  const [python, ...pythonArgs] = pythonCommand();
  const options = {
    env: { ...process.env, ...(pythonArgs.length === 0 && { AVANEVIS_PYTHON: python }), ...env }, windowsHide: true,
  };
  const child = asElectron
    ? fork(AS_ELECTRON, { ...options, serialization: 'advanced', silent: true })
    : spawn(process.execPath, [HELPER], { ...options, stdio: ['pipe', 'pipe', 'pipe'] });
  let log = '';
  child.stderr.on('data', (data) => { log += data; });
  const ended = new Promise((resolve) => { child.once('close', (code, signal) => resolve(code ?? signal)); });
  whenDone(t, async () => { child.kill('SIGKILL'); await ended; });

  const waiting = new Map();
  const others = [];
  let lookers = [];
  const receive = (message) => {
    if (message.id) {
      waiting.get(message.id)(message);
      waiting.delete(message.id);
      return;
    }
    others.push(message);
    lookers = lookers.filter((look) => !look());
  };
  if (asElectron) child.on('message', receive);
  else {
    child.stdin.on('error', () => {});
    readline.createInterface({ input: child.stdout }).on('line', (line) => receive(JSON.parse(line)));
  }
  const send = (message) => (asElectron ? child.send(message) : child.stdin.write(`${JSON.stringify(message)}\n`));
  const next = (isIt) => new Promise((resolve) => {
    const look = () => {
      const at = others.findIndex(isIt);
      if (at < 0) return false;
      resolve(others.splice(at, 1)[0]);
      return true;
    };
    if (!look()) lookers.push(look);
  });
  let lastId = 0;
  const call = (channel, ...args) => new Promise((resolve) => {
    lastId += 1;
    waiting.set(lastId, resolve);
    send({ id: lastId, call: channel, args });
  });
  if (start) send({ start });
  const whenStarted = () => Promise.race([
    next((message) => message.tell === 'started'),
    ended.then((code) => { throw new Error(`It ended with ${code} before it had started:\n${log}`); }),
  ]);
  return { child, call, next, send, ended, getLog: () => log, whenStarted };
}

module.exports = { newProfile, startMessage, startOwner };
