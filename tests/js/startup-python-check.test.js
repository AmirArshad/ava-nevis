'use strict';

/** The check of Python at the start: which failure closes the app and which does not. */

const test = require('node:test');
const assert = require('node:assert/strict');
const childProcess = require('node:child_process');
const { EventEmitter } = require('node:events');
const path = require('node:path');

const { appendCappedSpawnLogBuffer } = require('../../src/main-process/recorder-output-helpers');

let child = null;
const realSpawn = childProcess.spawn;
let spawnedWith = null;
childProcess.spawn = (_command, _args, options) => { spawnedWith = options; return child(); };
const { createStartupDiagnostics } = require('../../src/main/startup-diagnostics');
childProcess.spawn = realSpawn;

function started(then = () => {}) {
  const proc = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), kill() { proc.killed = true; } });
  setImmediate(() => then(proc));
  return proc;
}

function startApp(t, { pythonExe = process.execPath, buildPythonEnv = () => ({ OF: 'the app' }) } = {}) {
  for (const method of ['log', 'warn', 'error']) t.mock.method(console, method, () => {});
  const seen = { boxes: [], quits: 0 };
  const diagnostics = createStartupDiagnostics({
    app: { isPackaged: true, quit: () => { seen.quits += 1; } },
    dialog: { showErrorBox: (title, text) => seen.boxes.push(`${title}: ${text}`) },
    appState: {}, pythonConfig: { pythonExe }, buildPythonEnv, buildPythonProcessArgs: (args) => args,
    appendSpawnLogBuffer: appendCappedSpawnLogBuffer,
  });
  return { ...diagnostics, seen };
}

test('a slow first start of Python does not close the app', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let slow;
  child = () => { slow = started(); return slow; };
  const app = startApp(t);
  const checked = app.runStartupPythonCheck();
  t.mock.timers.tick(10_000);
  assert.equal(await checked, true);
  assert.deepEqual(app.seen, { boxes: [], quits: 0 });
  assert.equal(slow.killed, true);
});

test('a Python that answers lets the app go on', async (t) => {
  child = () => started((proc) => { proc.stdout.emit('data', 'Python 3.14.11\n'); proc.emit('close', 0); });
  const app = startApp(t);
  assert.equal(await app.runStartupPythonCheck(), true);
  assert.deepEqual(app.seen, { boxes: [], quits: 0 });
  assert.deepEqual(spawnedWith.env, { OF: 'the app' });
});

test('the app goes on when the environment of the Python check cannot be made', async (t) => {
  child = () => started((proc) => { proc.stdout.emit('data', 'Python 3.14.11\n'); proc.emit('close', 0); });
  const app = startApp(t, { buildPythonEnv: () => { throw new Error('x'); } });
  assert.equal(await app.runStartupPythonCheck(), true);
  assert.deepEqual(app.seen, { boxes: [], quits: 0 });
});

const BROKEN = {
  'is missing': { pythonExe: path.join(__dirname, 'no-python-here') },
  'ends with an error': { spawn: () => started((proc) => proc.emit('close', 1)) },
  // Node gives no streams and then one `error` event, as with too many open files.
  'cannot start': {
    spawn: () => {
      const proc = Object.assign(new EventEmitter(), { kill() {} });
      setImmediate(() => proc.emit('error', new Error('spawn EMFILE')));
      return proc;
    },
  },
};
for (const [what, { pythonExe, spawn }] of Object.entries(BROKEN)) {
  test(`a Python that ${what} closes the app with a message`, async (t) => {
    child = spawn;
    const app = startApp(t, { pythonExe });
    assert.equal(await app.runStartupPythonCheck(), false);
    // Its late `error` event must have a listener, or it ends the test like the app.
    await new Promise((resolve) => { setTimeout(resolve, 5); });
    assert.equal(app.seen.quits, 1);
    assert.match(app.seen.boxes[0], /^Installation Error: /);
  });
}
