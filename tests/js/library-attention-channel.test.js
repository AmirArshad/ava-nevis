'use strict';

/** The channel behind "Needs attention": when it asks Python, and what main adds to the answer. */

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { EventEmitter } = require('node:events');

const { createMeetingManagerClient } = require('../../src/main/meeting-manager-client');
const { until } = require('./library-client-helpers');

const REPLY = {
  folderUnreadable: false, damagedList: null, missingAudio: [], keptInDoubt: null, leftOut: [],
  captures: [{ kind: 'recoverable', folderName: 'a.capture' }, { kind: 'recoverable', folderName: 'b.capture' }],
};
const tick = () => new Promise((resolve) => { setImmediate(resolve); });

function open(deps = {}) {
  const runs = [];
  const channels = new Map();
  const client = createMeetingManagerClient({
    app: { getPath: () => path.join('/tmp', 'avanevis-attention') },
    path,
    spawnTrackedPython(args) {
      const proc = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), kill() {} });
      runs.push({
        command: args[args.length - 1],
        end: async (reply, code = 0) => { proc.stdout.emit('data', JSON.stringify(reply)); proc.emit('close', code); await tick(); },
      });
      return proc;
    },
    pythonConfig: { backendPath: '/tmp/backend' },
    getBackendModuleArgs: (moduleName, args) => [moduleName, ...args],
    collectPythonProcessOutput(python) {
      let stdout = '';
      python.stdout.on('data', (data) => { stdout += data; });
      return { getStdout: () => stdout, getStderr: () => 'boom', assertStdoutWithinLimit() {} };
    },
    appendSpawnLogBuffer: (buffer) => buffer,
    assertTrustedRendererSender(event) { if (!event.trusted) throw new Error('untrusted'); },
    ...deps,
  });
  client.registerIpc({ handle: (channel, handler) => channels.set(channel, handler) });
  return { client, runs, ask: (event = { trusted: true }) => channels.get('get-library-attention')(event) };
}

test('the answer of Python comes with the reason of each failed recovery', async () => {
  const failure = { code: 'RECOVERY_FAILED', message: 'broken' };
  const { runs, ask } = open({ getRecoveryFailures: () => ({ 'b.capture': failure, 'gone.capture': failure }) });
  const asked = ask();
  await tick();
  assert.deepEqual(runs.map((run) => run.command), ['attention']);
  await runs[0].end(REPLY);
  assert.deepEqual(await asked, {
    ...REPLY,
    captures: [{ kind: 'recoverable', folderName: 'a.capture' }, { kind: 'recoverable', folderName: 'b.capture', failure }],
    scanFailure: null,
  });
});

test('only the page of the app may ask', async () => {
  const { runs, ask } = open();
  await assert.rejects(ask({}), /untrusted/);
  assert.equal(runs.length, 0);
});

test('a failed scan is told until a scan succeeds, and a refused one is no failure', async () => {
  let busy = false;
  const { client, runs, ask } = open({ isRecorderBusy: () => busy });
  const scan = async (code) => {
    const before = runs.length;
    const scanned = client.scanRecordings();
    await until(() => runs.length > before);
    void runs.at(-1).end({ added: 0 }, code);
    return scanned;
  };
  const answer = async () => {
    const asked = ask();
    await tick();
    await runs.at(-1).end(REPLY);
    return (await asked).scanFailure;
  };
  await assert.rejects(scan(1));
  assert.deepEqual(await answer(), { message: 'Failed to scan recordings: boom' });
  busy = true;
  await assert.rejects(client.scanRecordings(), { code: 'RECORDING_IN_PROGRESS' });
  busy = false;
  assert.deepEqual(await answer(), { message: 'Failed to scan recordings: boom' });
  await scan(0);
  assert.equal(await answer(), null);
  busy = true;
  await assert.rejects(client.scanRecordings());
  busy = false;
  assert.equal(await answer(), null);
});

test('it waits for a running scan and never blocks one', async () => {
  const { client, runs, ask } = open();
  const scanned = client.scanRecordings();
  await until(() => runs.length > 0); // The disk is asked first.
  const asked = ask();
  await tick();
  assert.deepEqual(runs.map((run) => run.command), ['scan']);
  await runs[0].end({ added: 1 });
  await scanned;
  await until(() => runs.length > 1);
  assert.deepEqual(runs.map((run) => run.command), ['scan', 'attention']);
  await runs[1].end(REPLY);
  await asked;
});

test('a change that comes in between makes it ask again, and it stops after three times', async () => {
  const { client, runs, ask } = open();
  const asked = ask();
  await tick();
  for (let time = 1; time <= 3; time += 1) {
    const change = client.excludeIncompleteTranscription('m1');
    await tick();
    await runs.filter((run) => run.command === 'attention').at(-1).end({ ...REPLY, leftOut: [time] });
    assert.equal(runs.filter((run) => run.command === 'attention').length, time);
    await runs.filter((run) => run.command === 'm1').at(-1).end({ id: 'm1' });
    await change;
    await tick();
  }
  assert.deepEqual((await asked).leftOut, [3]);
});

test('two questions at the same time are one', async () => {
  const { runs, ask } = open();
  const both = Promise.all([ask(), ask()]);
  await tick();
  assert.equal(runs.length, 1);
  await runs[0].end(REPLY);
  const [first, second] = await both;
  assert.deepEqual(first, second);
  void ask();
  await tick();
  assert.equal(runs.length, 2);
});

test('a question that Python cannot answer fails', async () => {
  const { runs, ask } = open();
  const asked = ask();
  await tick();
  void runs[0].end({}, 1);
  await assert.rejects(asked, /boom/);
});
