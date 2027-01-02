'use strict';

/** The lock of a userData folder, between real processes. The rule is in contracts/meeting-persistence.md. */

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const readline = require('node:readline');
const { takeAppLock } = require('../../src/main/app-lock');
const { pythonCommand } = require('./python-command');

const OPEN_APP = path.join(__dirname, '../fixtures/app-lock/open-app.js');
const LOCK = 'app-open.lock';
const isWindows = process.platform === 'win32';

/** Another program that knows only the contract. */
const OTHER_PROGRAM = `
import os, sqlite3, sys
print("ready", flush=True)
for line in sys.stdin:
    lock = sqlite3.connect(os.path.join(sys.argv[1], "${LOCK}"), timeout=0.2, isolation_level=None)
    try:
        lock.execute("BEGIN EXCLUSIVE")
        print("open", flush=True)
    except sqlite3.OperationalError as error:
        print("refused" if error.sqlite_errorcode & 255 == 5 else repr(error), flush=True)
`;

function newFolder(t) {
  const folder = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'app-lock-')));
  t.after(() => fs.rmSync(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  return folder;
}

/** A process that answers each line with a line. */
async function startProcess(t, command, args, env = process.env) {
  const child = spawn(command, args, { stdio: ['pipe', 'pipe', 'inherit'], env, windowsHide: true });
  const ended = new Promise((resolve) => { child.once('close', resolve); });
  child.stdin.on('error', () => {});
  const answers = readline.createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const kill = async () => { child.kill('SIGKILL'); await ended; };
  t.after(kill);
  const ask = async (line) => { child.stdin.write(`${line}\n`); return (await answers.next()).value; };
  assert.equal((await answers.next()).value, 'ready');
  return { child, kill, ask, take: () => ask('take') };
}

const startApp = (t, folder, waitMs = 200) => startProcess(t, process.execPath, ['--expose-gc', OPEN_APP, folder, String(waitMs)]);
const startOther = (t, folder) => {
  const [command, ...args] = pythonCommand();
  return startProcess(t, command, [...args, '-c', OTHER_PROGRAM, folder]);
};

describe('the lock of a userData folder', { concurrency: 4 }, () => {
  test('a second start is refused, another profile is not, and a killed app leaves nothing that locks', async (t) => {
    const [folder, otherProfile] = [newFolder(t), newFolder(t)];
    const first = await startApp(t, folder);
    assert.equal(await first.take(), 'open');
    assert.equal(await (await startApp(t, folder)).take(), 'refused');
    assert.equal(await (await startApp(t, otherProfile)).take(), 'open');
    await first.kill();
    assert.ok(fs.existsSync(path.join(folder, LOCK)), 'the file stays');
    assert.equal(await (await startApp(t, folder, 1)).take(), 'open');
  });

  test('a program that was written from the contract and the app refuse each other', async (t) => {
    const folder = newFolder(t);
    const app = await startApp(t, folder);
    const other = await startOther(t, folder);
    assert.equal(await app.take(), 'open');
    assert.equal(await other.take(), 'refused');
    await app.kill();
    assert.equal(await other.take(), 'open');
    assert.equal(await (await startApp(t, folder)).take(), 'refused');
  });

  test('the Electron of the app takes the same lock', async (t) => {
    const folder = newFolder(t);
    const electron = await startProcess(t, require('electron'), [OPEN_APP, folder, '200'], { ...process.env, ELECTRON_RUN_AS_NODE: '1' });
    assert.equal(await electron.take(), 'open');
    assert.equal(await (await startApp(t, folder)).take(), 'refused');
  });

  for (const place of [1, 2, 3]) {
    test(`of six starts at the same moment over the file of a killed app exactly one opens (${place})`, async (t) => {
      const folder = newFolder(t);
      const rounds = Number(process.env.APP_LOCK_ROUNDS) || 4;
      for (let round = 0; round < rounds; round += 1) {
        const apps = await Promise.all(Array.from({ length: 6 }, () => startApp(t, folder, 1000)));
        const answers = await Promise.all(apps.map((app) => app.take()));
        assert.deepEqual(answers.sort(), ['open', ...Array(5).fill('refused')], `round ${round}`);
        await Promise.all(apps.map((app) => app.kill()));
      }
    });
  }

  test('a start waits a moment for an app that is still closing', async (t) => {
    const folder = newFolder(t);
    const old = await startApp(t, folder);
    assert.equal(await old.take(), 'open');
    const restarted = await startApp(t, folder, '');
    const answer = restarted.take();
    await new Promise((resolve) => { setTimeout(resolve, 700); });
    await old.kill();
    assert.equal(await answer, 'open');
  });

  test('an app that hangs is still open', { skip: isWindows && 'Windows has no SIGSTOP' }, async (t) => {
    const folder = newFolder(t);
    const hung = await startApp(t, folder);
    assert.equal(await hung.take(), 'open');
    hung.child.kill('SIGSTOP');
    assert.equal(await (await startApp(t, folder)).take(), 'refused');
  });

  test('a process that outlives the app does not keep the lock', async (t) => {
    const folder = newFolder(t);
    const app = await startApp(t, folder);
    assert.equal(await app.take(), 'open');
    const pid = Number((await app.ask('child')).split(' ')[1]);
    t.after(() => { try { process.kill(pid); } catch { /* It has ended. */ } });
    await app.kill();
    process.kill(pid, 0);
    assert.equal(await (await startApp(t, folder)).take(), 'open');
  });

  test('every way to write the folder leads to the same lock', async (t) => {
    const parent = newFolder(t);
    // Longer than the 104 bytes that a socket may have on macOS.
    const folder = path.join(parent, 'Käse und 100% #1?'.replace('?', isWindows ? '' : '?'), 'x'.repeat(60), 'AvaNevis');
    const link = path.join(parent, 'link');
    const first = await startApp(t, folder);
    assert.equal(await first.take(), 'open', 'a missing folder is made');
    fs.symlinkSync(folder, link, 'junction');
    const ways = [link, folder.toUpperCase(), folder.normalize('NFD')].filter((way) => {
      try { return fs.statSync(way).ino === fs.statSync(folder).ino; } catch { return false; }
    });
    assert.ok(ways.includes(link));
    for (const way of ways) assert.equal(await (await startApp(t, way)).take(), 'refused', way);
  });
});

test('the file is empty and belongs to the person alone', { skip: isWindows && 'Windows takes the rights of the folder' }, (t) => {
  const folder = newFolder(t);
  assert.equal(takeAppLock({ userDataPath: folder }), true);
  const { mode, size } = fs.statSync(path.join(folder, LOCK));
  assert.deepEqual([mode & 0o777, size], [0o600, 0]);
  assert.deepEqual(fs.readdirSync(folder), [LOCK]);
});

test('a lock that cannot be made does not stop the app, and the log says why without the path', (t) => {
  const broken = {
    'a folder in its place': (folder) => fs.mkdirSync(path.join(folder, LOCK)),
    'a damaged file': (folder) => fs.writeFileSync(path.join(folder, LOCK), 'x'.repeat(4096)),
    ...(isWindows || process.getuid() === 0 ? {} : {
      'a file that may not be written': (folder) => fs.writeFileSync(path.join(folder, LOCK), '', { mode: 0o400 }),
      'a folder that may not be written': (folder) => fs.chmodSync(folder, 0o500),
    }),
  };
  for (const [what, prepare] of Object.entries(broken)) {
    const folder = newFolder(t);
    prepare(folder);
    const warn = t.mock.method(console, 'warn', () => {});
    assert.equal(takeAppLock({ userDataPath: folder }), true, what);
    assert.equal(warn.mock.callCount(), 1, what);
    const line = warn.mock.calls[0].arguments.join(' ');
    assert.match(line, /E[A-Z_]{3,}/, what);
    assert.ok(!line.includes(folder), what);
    warn.mock.restore();
    fs.chmodSync(folder, 0o700);
  }
});
