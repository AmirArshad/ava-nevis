'use strict';

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const path = require('node:path');
const test = require('node:test');
const { createElectronTestLaunch } = require('./electron-test-helpers');

test('sandboxed preload invokes IPC and subscribes and unsubscribes from progress', { timeout: 30000 }, async (t) => {
  const fixture = path.join(__dirname, '..', 'fixtures', 'electron', 'preload-smoke.js');
  const launch = createElectronTestLaunch(fixture, { prefix: 'avanevis-preload-smoke-' });
  t.after(() => launch.cleanup());
  const output = await new Promise((resolve, reject) => {
    const child = spawn(launch.electronBinary, launch.args, { env: launch.env, windowsHide: true });
    const onAbort = () => {
      try { child.kill(); } catch (_err) {}
    };
    t.signal?.addEventListener('abort', onAbort, { once: true });
    const finish = (fn, value) => {
      t.signal?.removeEventListener('abort', onAbort);
      fn(value);
    };
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', (err) => finish(reject, err));
    child.on('close', (code) => (
      code === 0 ? finish(resolve, stdout) : finish(reject, new Error(`Electron exited ${code}: ${stderr}`))
    ));
  });
  const line = output.split(/\r?\n/).find((entry) => entry.startsWith('PRELOAD_SMOKE '));
  assert.ok(line, `Missing preload result: ${output}`);
  const result = JSON.parse(line.slice('PRELOAD_SMOKE '.length));
  assert.equal(result.electron, require('electron/package.json').version);
  assert.deepEqual(result.state, { state: 'recording', sessionId: 'fixture' });
  assert.deepEqual(result.first, [{ phase: 'audio_encoding' }]);
  assert.equal(result.count, 1);
});
