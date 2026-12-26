'use strict';

/** What main tells the page after a delete. Python ends with 0 only when the recording is gone. */

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { EventEmitter } = require('node:events');

const { createMeetingManagerClient } = require('../../src/main/meeting-manager-client');

async function remove({ stdout = '', stderr = '', code = 0, tooLong = false }) {
  const channels = new Map();
  const mutations = [];
  const proc = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), kill() {} });
  const client = createMeetingManagerClient({
    app: { getPath: () => path.join('/tmp', 'avanevis-delete') },
    path,
    spawnTrackedPython: (args) => { proc.args = args; return proc; },
    pythonConfig: { backendPath: '/tmp/backend' },
    getBackendModuleArgs: (moduleName, args) => [moduleName, ...args],
    collectPythonProcessOutput: () => ({
      getStdout: () => stdout, getStderr: () => stderr,
      assertStdoutWithinLimit() { if (tooLong) throw new Error('Process output exceeded'); },
    }),
    assertTrustedRendererSender() {},
    beforeDeleteMeeting: async () => {},
    afterDeleteMeeting: async () => {},
    onMeetingsMutated: (change) => mutations.push(change),
  });
  client.registerIpc({ handle: (channel, handler) => channels.set(channel, handler) });
  const reply = channels.get('delete-meeting')({}, ' m1 ');
  await new Promise((resolve) => { setImmediate(resolve); });
  proc.emit('close', code);
  return { reply: await reply, args: proc.args.slice(-2) };
}

test('the counts of Python reach the page', async () => {
  const stdout = JSON.stringify({ deleted: true, filesLeft: 1, filesKept: 0, filesShared: 2 });
  assert.deepEqual(await remove({ stdout }), {
    reply: { success: true, filesLeft: 1, filesKept: 0, filesShared: 2 }, args: ['delete', 'm1'],
  });
});

test('an answer that cannot be read is still a delete, and the counts are not known', async () => {
  const unknown = { success: true, filesLeft: null, filesKept: null, filesShared: null };
  for (const answer of [{ stdout: '' }, { stdout: 'null' }, { stdout: '{"filesLeft": "many"}' }, { stdout: '{"filesLeft": 1}', tooLong: true }]) {
    assert.deepEqual((await remove(answer)).reply, unknown);
  }
});

test('a delete that was undone is an error with the text of Python', async () => {
  await assert.rejects(remove({ code: 1, stderr: 'File locked\nRuntimeError: [WinError 32] in use\n' }), /Failed to delete meeting: File locked\nRuntimeError: \[WinError 32\] in use$/);
  await assert.rejects(remove({ code: 1 }), /Unknown error/);
});
