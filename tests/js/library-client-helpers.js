'use strict';

/** The real recordings client with a stand-in for Python: a test ends each run by hand. */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');

const { createMeetingManagerClient } = require('../../src/main/meeting-manager-client');

const PAGE = { trusted: true };
const settle = () => new Promise((resolve) => { setImmediate(() => setImmediate(resolve)); });

/** Until `isThere` holds, such as a run that starts after the disk was asked. Fails when it never does. */
async function until(isThere) {
  // A number of turns says nothing about time: a slow disk needs more of them. Tests may replace Date, not this clock.
  const giveUpAt = process.hrtime.bigint() + 10_000_000_000n;
  while (process.hrtime.bigint() < giveUpAt) {
    if (isThere()) return;
    // eslint-disable-next-line no-await-in-loop
    await settle();
  }
  throw new Error('It did not happen in time');
}

/** `deps` go to the client. `runs` holds every Python run: its command, its arguments and `end`. */
function openLibrary(t, deps = {}) {
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-library-'));
  t.after(() => fs.rmSync(userData, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const recentlyDeletedDir = path.join(userData, 'recently-deleted');
  const runs = [];
  const mutations = [];
  const channels = new Map();
  const client = createMeetingManagerClient({
    app: { getPath: () => userData },
    path,
    spawnTrackedPython(args) {
      const proc = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), kill() {} });
      const [, , recordingsDir, command, ...rest] = args;
      runs.push({
        module: args[0], recordingsDir, command, args: rest, proc,
        async end(reply, code = 0, stderr = '') {
          proc.stdout.emit('data', typeof reply === 'string' ? reply : JSON.stringify(reply));
          proc.stderr.emit('data', stderr);
          proc.emit('close', code);
          await settle();
        },
      });
      return proc;
    },
    pythonConfig: { backendPath: '/tmp/backend' },
    getBackendModuleArgs: (moduleName, args) => [moduleName, ...args],
    collectPythonProcessOutput(python) {
      let stdout = '';
      let stderr = '';
      python.stdout.on('data', (data) => { stdout += data; });
      python.stderr.on('data', (data) => { stderr += data; });
      return { getStdout: () => stdout, getStderr: () => stderr, assertStdoutWithinLimit() {} };
    },
    assertTrustedRendererSender(event) { if (event !== PAGE) throw new Error('untrusted'); },
    onMeetingsMutated: (change) => mutations.push(change),
    ...deps,
  });
  client.registerIpc({ handle: (channel, handler) => channels.set(channel, handler) });
  return {
    client, runs, mutations, userData, recentlyDeletedDir,
    commands: () => runs.map((run) => run.command),
    addEntries: (...names) => names.forEach((name) => fs.mkdirSync(path.join(recentlyDeletedDir, name), { recursive: true })),
    /** Asks as the page does. The answer is `{ value }` or `{ error }` once it is there. */
    ask(channel, ...args) {
      const answer = {};
      answer.done = channels.get(channel)(PAGE, ...args)
        .then((value) => { answer.value = value; }, (error) => { answer.error = error; });
      return answer;
    },
    askFrom: (event, channel, ...args) => channels.get(channel)(event, ...args),
  };
}

module.exports = { PAGE, openLibrary, settle, until };
