const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  KEEP_SENTINEL,
  SANDBOX_PREFIX,
  buildSandboxEnv,
  isPidAlive,
  removeSandbox,
  signalExitCode,
  sweepStaleSandboxes,
} = require('../../scripts/run-with-test-tmp');

test('buildSandboxEnv removes mixed-case temp aliases and sets TEMP/TMP/TMPDIR', () => {
  const env = buildSandboxEnv({
    PATH: '/usr/bin',
    Temp: 'C:\\OldTemp',
    Tmp: 'C:\\OldTmp',
    TmpDir: '/old/tmpdir',
    TEMP: '/old/TEMP',
    OTHER: 'keep',
  }, '/sandbox/dir');

  assert.equal(env.TEMP, '/sandbox/dir');
  assert.equal(env.TMP, '/sandbox/dir');
  assert.equal(env.TMPDIR, '/sandbox/dir');
  assert.equal(Object.hasOwn(env, 'Temp'), false);
  assert.equal(Object.hasOwn(env, 'Tmp'), false);
  assert.equal(Object.hasOwn(env, 'TmpDir'), false);
  assert.equal(env.OTHER, 'keep');
});

test('removeSandbox with keep=true writes sentinel so subsequent sweepStaleSandboxes preserves it', () => {
  const baseTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-tmp-wrapper-test-'));
  try {
    const kept = fs.mkdtempSync(path.join(baseTmp, `${SANDBOX_PREFIX}999999-`));
    const dead = fs.mkdtempSync(path.join(baseTmp, `${SANDBOX_PREFIX}999998-`));
    const zeroPid = fs.mkdtempSync(path.join(baseTmp, `${SANDBOX_PREFIX}0-`));
    const live = fs.mkdtempSync(path.join(baseTmp, `${SANDBOX_PREFIX}424242-`));

    removeSandbox(kept, { keep: true });
    assert.equal(fs.existsSync(path.join(kept, KEEP_SENTINEL)), true);

    sweepStaleSandboxes(baseTmp, {
      checkPidAlive: (pid) => pid === 424242,
    });

    assert.equal(fs.existsSync(kept), true, 'kept sandbox must survive subsequent sweeps');
    assert.equal(fs.existsSync(live), true, 'live sandbox must not be swept');
    assert.equal(fs.existsSync(dead), false, 'dead sandbox without keep sentinel is swept');
    assert.equal(fs.existsSync(zeroPid), false, 'pid 0 is never treated as alive process group');
  } finally {
    fs.rmSync(baseTmp, { recursive: true, force: true });
  }
});

test('isPidAlive rejects non-positive pids and signalExitCode preserves POSIX 128+signum', () => {
  assert.equal(isPidAlive(0), false);
  assert.equal(isPidAlive(-1), false);
  assert.equal(isPidAlive(Number.NaN), false);
  assert.equal(signalExitCode(0, null, 'linux'), 0);
  assert.equal(signalExitCode(2, null, 'linux'), 2);
  assert.equal(signalExitCode(null, 'SIGTERM', 'linux'), 128 + os.constants.signals.SIGTERM);
  assert.equal(signalExitCode(null, 'SIGTERM', 'win32'), 1);
});
