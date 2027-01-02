const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { createElectronTestLaunch } = require('./electron-test-helpers');

const FIXTURE = path.join(__dirname, '../fixtures/electron/library-folder.js');

/** The folders that the real Electron names before and after src/main.js has set the path `cache`. */
function askElectron(t, { named }) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-library-folder-'));
  const launch = createElectronTestLaunch(FIXTURE, { userDataDir: path.join(home, 'named') });
  t.after(() => fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const args = named ? launch.args : launch.args.filter((arg) => !arg.startsWith('--user-data-dir'));
  // Windows finds these through USERPROFILE, and Electron ends at once (0x80000003) if they are missing.
  const roaming = path.join(home, 'AppData', 'Roaming');
  const local = path.join(home, 'AppData', 'Local');
  for (const folder of [roaming, local]) fs.mkdirSync(folder, { recursive: true });
  const env = { ...launch.env, HOME: home, USERPROFILE: home, APPDATA: roaming, LOCALAPPDATA: local, XDG_CONFIG_HOME: path.join(home, 'config') };
  const { stdout, stderr, status } = spawnSync(launch.electronBinary, args, { env, encoding: 'utf8', timeout: 60_000, windowsHide: true });
  const line = stdout.split(/\r?\n/).find((text) => text.startsWith('{'));
  assert.ok(line, `Electron said nothing (${status}): ${stderr}`);
  const answer = JSON.parse(line);
  assert.ok(answer.before.includes(path.basename(home)), `the test left its own folder: ${answer.before}`);
  return answer;
}

// Every library on Windows is in the inner folder. An Electron that answers otherwise would show an empty one.
const skip = process.platform === 'darwin' ? 'macOS takes the folder from the account, so the test would leave one there' : false;
test('setting the cache path moves the library on Windows, and not on Linux', { timeout: 90_000, skip }, (t) => {
  const { before, after } = askElectron(t, { named: false });
  assert.equal(after, process.platform === 'win32' ? path.join(before, 'Cache', path.basename(before)) : before);
});

test('a folder that the command line names stays the library everywhere', { timeout: 90_000 }, (t) => {
  const { before, after } = askElectron(t, { named: true });
  assert.equal(path.basename(before), 'named');
  assert.equal(after, before);
});
