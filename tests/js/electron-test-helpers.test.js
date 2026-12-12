'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');

const {
  assertElectronCanLaunch,
  buildElectronTestEnv,
  createElectronTestLaunch,
  isSandboxedMacOS,
} = require('./electron-test-helpers');

test('isSandboxedMacOS returns false off darwin and respects AVANEVIS_ALLOW_SANDBOXED_ELECTRON=1', () => {
  assert.equal(isSandboxedMacOS({ platform: 'linux', probe: () => true }), false);
  assert.equal(isSandboxedMacOS({ platform: 'win32', probe: () => true }), false);
  assert.equal(isSandboxedMacOS({ platform: 'darwin', probe: () => true }), true);
  assert.equal(isSandboxedMacOS({ platform: 'darwin', probe: () => false }), false);
  assert.equal(
    isSandboxedMacOS({
      platform: 'darwin',
      env: { AVANEVIS_ALLOW_SANDBOXED_ELECTRON: '1' },
      probe: () => true,
    }),
    false,
  );
});

test('assertElectronCanLaunch fails fast with a clear message before spawning Electron inside a macOS sandbox', () => {
  assert.throws(
    () => assertElectronCanLaunch({ platform: 'darwin', probe: () => true }),
    /restricted macOS sandbox.*CrashReporter/i,
  );
  assert.doesNotThrow(() => assertElectronCanLaunch({ platform: 'darwin', probe: () => false }));
  assert.doesNotThrow(() => assertElectronCanLaunch({ platform: 'linux', probe: () => true }));
});

test('createElectronTestLaunch isolates user-data-dir, disables crash reporters, and strips ELECTRON_RUN_AS_NODE', () => {
  const macLaunch = createElectronTestLaunch('/tmp/fixture.js', {
    platform: 'darwin',
    probe: () => false,
    env: { ELECTRON_RUN_AS_NODE: '1', electron_run_as_node: '1', KEEP: 'ok' },
  });
  try {
    assert.ok(fs.existsSync(macLaunch.userDataDir));
    assert.ok(macLaunch.args.includes('--disable-crash-reporter'));
    assert.ok(macLaunch.args.includes('--disable-breakpad'));
    assert.ok(macLaunch.args.includes(`/tmp/fixture.js`));
    assert.ok(macLaunch.args.includes(`--user-data-dir=${macLaunch.userDataDir}`));
    assert.equal(macLaunch.args.includes('--no-sandbox'), false);
    assert.equal('ELECTRON_RUN_AS_NODE' in macLaunch.env, false);
    assert.equal('electron_run_as_node' in macLaunch.env, false);
    assert.equal(macLaunch.env.KEEP, 'ok');
  } finally {
    macLaunch.cleanup();
  }
  assert.equal(fs.existsSync(macLaunch.userDataDir), false);

  const linuxEnv = buildElectronTestEnv({ ELECTRON_RUN_AS_NODE: '1' }, { platform: 'linux' });
  assert.equal(linuxEnv.ELECTRON_DISABLE_SANDBOX, '1');
  assert.equal('ELECTRON_RUN_AS_NODE' in linuxEnv, false);

  const linuxLaunch = createElectronTestLaunch('/tmp/fixture.js', {
    platform: 'linux',
    userDataDir: '/tmp/custom-profile',
  });
  assert.equal(linuxLaunch.args[0], '--no-sandbox');
  assert.ok(linuxLaunch.args.includes('--disable-gpu'));
  assert.ok(linuxLaunch.args.includes('--user-data-dir=/tmp/custom-profile'));
});
