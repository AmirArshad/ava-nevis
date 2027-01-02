const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { once } = require('node:events');

const { holdAppImageMount } = require('../../src/main/appimage-mount');

const MODULE = require.resolve('../../src/main/appimage-mount');
const neverSpawn = () => assert.fail('nothing may be started');

test('only an app that runs from its own AppImage starts a holder', () => {
  const env = { APPIMAGE: '/home/someone/App.AppImage', APPDIR: '/tmp/.mount_App' };
  const inside = '/tmp/.mount_App/resources';
  for (const options of [
    { platform: 'darwin', env, resourcesPath: inside },
    { platform: 'win32', env, resourcesPath: inside },
    { platform: 'linux', env: {}, resourcesPath: '/opt/AvaNevis/resources' },
    { platform: 'linux', env, resourcesPath: '/opt/AvaNevis/resources' },
    { platform: 'linux', env, resourcesPath: '/tmp/.mount_AppOther/resources' },
  ]) {
    assert.equal(holdAppImageMount({ ...options, spawn: neverSpawn }), null);
  }
});

test('a system that cannot start the holder does not stop the app', (t) => {
  const warn = t.mock.method(console, 'warn', () => {});
  const appDir = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-mount-'));
  t.after(() => fs.rmSync(appDir, { recursive: true, force: true }));
  const options = { platform: 'linux', env: { APPIMAGE: 'x', APPDIR: appDir }, resourcesPath: `${appDir}/resources` };
  assert.equal(holdAppImageMount({ ...options, spawn() { throw new Error('no processes left'); } }), null);
  assert.equal(warn.mock.callCount(), 1);
});

const isRunning = (pid) => { try { process.kill(pid, 0); return true; } catch (_error) { return false; } };

/**
 * Real processes. `yes` is the AppImage runtime: it writes into the pipe until nobody can read it any more, and then
 * the mount would go. The app has the other end as fd 3 and starts a helper from the mount, which does not get it.
 */
async function runApp(t, { hold, helperSeconds }) {
  const appDir = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis mount-'));
  t.after(() => fs.rmSync(appDir, { recursive: true, force: true }));
  fs.copyFileSync('/bin/sleep', path.join(appDir, 'sleep'));
  fs.writeFileSync(path.join(appDir, 'app.js'), `
    const { spawn } = require('node:child_process');
    const appDir = ${JSON.stringify(appDir)};
    if (${hold}) require(${JSON.stringify(MODULE)}).holdAppImageMount({
      env: { APPIMAGE: 'x', APPDIR: appDir }, resourcesPath: appDir + '/resources' });
    const helper = spawn(appDir + '/sleep', ['${helperSeconds}'], { detached: true, stdio: 'ignore' });
    helper.on('spawn', () => console.log(JSON.stringify({ app: process.pid, helper: helper.pid })));
    setInterval(() => {}, 1000);`);
  const shell = spawn('/bin/sh', ['-c',
    '{ yes mounted 2>/dev/null; echo released >&2; } | "$0" "$1" 3<&0 </dev/null', process.execPath, path.join(appDir, 'app.js'),
  ], { stdio: ['ignore', 'pipe', 'pipe'] });
  // Some shells also write there that the app was killed.
  const released = new Promise((resolve) => {
    let said = '';
    shell.stderr.on('data', (data) => { said += data; if (said.includes('released')) resolve('released'); });
  });
  const pids = JSON.parse(String((await once(shell.stdout, 'data'))[0]));
  t.after(() => { for (const pid of Object.values(pids)) if (isRunning(pid)) process.kill(pid, 'SIGKILL'); });
  return { ...pids, released };
}

const onLinux = { timeout: 30_000, skip: process.platform === 'linux' ? false : 'only Linux has AppImages' };

test('without the holder the mount goes while a helper still runs', onLinux, async (t) => {
  const { app, helper, released } = await runApp(t, { hold: false, helperSeconds: 20 });
  process.kill(app, 'SIGKILL');
  assert.equal(await released, 'released');
  assert.equal(isRunning(helper), true);
});

test('the mount stays until the last helper has ended, and then goes', onLinux, async (t) => {
  const { app, helper, released } = await runApp(t, { hold: true, helperSeconds: 20 });
  process.kill(app, 'SIGKILL');
  const early = await Promise.race([released, new Promise((resolve) => { setTimeout(resolve, 1000, 'held'); })]);
  assert.equal(early, 'held');
  process.kill(helper, 'SIGKILL');
  assert.equal(await released, 'released');
});

test('a helper that ends before the app leaves nothing to wait for', onLinux, async (t) => {
  const { app, helper, released } = await runApp(t, { hold: true, helperSeconds: 20 });
  process.kill(helper, 'SIGKILL');
  process.kill(app, 'SIGTERM');
  assert.equal(await released, 'released');
});
