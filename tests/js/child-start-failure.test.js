'use strict';

/**
 * A program that could not start, as with too many open files: Node gives a process without pid and streams,
 * and one `error` event right after that. Without a listener it ends the test, as it opens an error window in the app.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');

const { createDeviceIpc } = require('../../src/main/device-ipc');
const { createPythonRuntime } = require('../../src/main/python-runtime');
const { createCaptureRecovery } = require('../../src/main/recorder/capture-recovery');

function failToStart() {
  const proc = new EventEmitter();
  proc.kill = () => false;
  process.nextTick(() => proc.emit('error', Object.assign(new Error('spawn python EMFILE'), { code: 'EMFILE' })));
  return proc;
}

test('a Python process that could not start is no longer counted as running, also when nobody listens', async (t) => {
  t.mock.method(console, 'warn', () => {});
  const runtime = createPythonRuntime({
    app: { isPackaged: false }, spawn: failToStart, path, fs, dirname: path.join(__dirname, '../../src'),
  });
  runtime.spawnTrackedPython(['-V']);
  await new Promise((resolve) => { setImmediate(resolve); });
  assert.deepEqual([...runtime.getActiveProcesses()], []);
});

test('the checks of the devices and permissions answer when their process could not start', async (t) => {
  for (const method of ['warn', 'error', 'log']) t.mock.method(console, method, () => {});
  const service = createDeviceIpc({
    app: { getPath: () => '/tmp' }, path, fs, spawn: failToStart, spawnTrackedPython: failToStart,
    pythonConfig: { backendPath: '/tmp' }, getBackendModuleArgs: (name, extra = []) => ['-m', name, ...extra],
    appendSpawnLogBuffer: (current, data) => current + data,
    buildMacOSPermissionCheckFailureStatus: (message) => ({ message }),
    MACOS_PERMISSION_CHECK_TIMEOUT_MS: 1000, platform: 'darwin',
  });
  assert.equal((await service.validateSelectedDevices({ micId: 0, loopbackId: 1 })).valid, true);
  assert.deepEqual(await service.checkAudioOutputSupport(), { supported: true, warning: null });
  assert.deepEqual(await service.getMacOSPermissionStatus(), {
    message: 'Could not run macOS permission checks before recording.',
  });
});

test('a recovery whose process could not start says why', async () => {
  const recorderState = {};
  const { runCaptureRecoveryPython } = createCaptureRecovery({
    recorderState, spawnTrackedPython: failToStart, pythonConfig: { backendPath: '/tmp' }, getRecordingsDir: () => '/tmp',
    getBackendModuleArgs: (name, extra = []) => ['-m', name, ...extra],
    collectPythonProcessOutput: (python) => { python.stdout.on('data', () => {}); },
  });
  await assert.rejects(runCaptureRecoveryPython([]), { code: 'EMFILE' });
  assert.equal(recorderState.recoveryProcess, null);
});

test('a recovery whose process closes without stdout rejects cleanly instead of throwing', async () => {
  const recorderState = {};
  const { runCaptureRecoveryPython } = createCaptureRecovery({
    recorderState,
    spawnTrackedPython: () => {
      const proc = new EventEmitter();
      proc.kill = () => false;
      process.nextTick(() => proc.emit('close', 1));
      return proc;
    },
    pythonConfig: { backendPath: '/tmp' },
    getRecordingsDir: () => '/tmp',
    getBackendModuleArgs: (name, extra = []) => ['-m', name, ...extra],
    collectPythonProcessOutput: () => {
      throw new Error('should not collect without stdout');
    },
  });
  await assert.rejects(runCaptureRecoveryPython([]), /without stdout/);
  assert.equal(recorderState.recoveryProcess, null);
});

test('a recovery whose process emits error then close without stdout settles with the original error', async () => {
  const recorderState = {};
  let proc = null;
  const { runCaptureRecoveryPython } = createCaptureRecovery({
    recorderState,
    spawnTrackedPython: () => {
      proc = new EventEmitter();
      proc.kill = () => false;
      process.nextTick(() => {
        proc.emit('error', Object.assign(new Error('spawn python ENOENT'), { code: 'ENOENT' }));
        proc.emit('close', null);
      });
      return proc;
    },
    pythonConfig: { backendPath: '/tmp' },
    getRecordingsDir: () => '/tmp',
    getBackendModuleArgs: (name, extra = []) => ['-m', name, ...extra],
    collectPythonProcessOutput: () => {
      throw new Error('should not collect without stdout');
    },
  });
  await assert.rejects(runCaptureRecoveryPython([]), { code: 'ENOENT' });
  assert.equal(recorderState.recoveryProcess, null);
});
