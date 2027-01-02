'use strict';

/** The lock of a userData folder, between real processes. The rule is in contracts/meeting-persistence.md. */

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const readline = require('node:readline');
const { fileURLToPath } = require('node:url');
const { takeAppLock } = require('../../src/main/app-lock');
const { createElectronTestLaunch } = require('./electron-test-helpers');
const { pythonCommand } = require('./python-command');

const OPEN_APP = path.join(__dirname, '../fixtures/app-lock/open-app.js');
const LOCK = 'app-open.lock';
const isWindows = process.platform === 'win32';

/** Another program that knows only the contract. */
const OTHER_PROGRAM = `
import os, sqlite3, sys
from urllib.parse import quote
file = os.path.join(sys.argv[1], "${LOCK}")
if sys.platform == "darwin" and sys.argv[2] != "default":
    file = "file:" + quote(file) + "?vfs=unix-posix"
print("ready", flush=True)
for line in sys.stdin:
    lock = sqlite3.connect(file, timeout=0.2, isolation_level=None, uri=file.startswith("file:"))
    try:
        lock.execute("PRAGMA journal_mode = MEMORY")
        lock.execute("BEGIN EXCLUSIVE")
        print("open", flush=True)
    except sqlite3.OperationalError as error:
        print("refused" if error.sqlite_errorcode & 255 == 5 else repr(error), flush=True)
`;

/** What ends the processes of a test. Hooks run in the order in which they are made, and a folder is made first. */
const endings = new WeakMap();
const endingsOf = (t) => endings.get(t) || endings.set(t, []).get(t);

function newFolder(t) {
  const folder = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'app-lock-')));
  t.after(async () => {
    // Windows removes no file that a process has open.
    for (const end of endingsOf(t)) await end();
    fs.rmSync(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  return folder;
}

/** A process that answers each line with a line. */
async function startProcess(t, command, args, env = process.env) {
  const child = spawn(command, args, { stdio: ['pipe', 'pipe', 'inherit'], env, windowsHide: true });
  const ended = new Promise((resolve) => { child.once('close', resolve); });
  child.stdin.on('error', () => {});
  const answers = readline.createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const kill = async () => { child.kill('SIGKILL'); await ended; };
  endingsOf(t).push(kill);
  const ask = async (line) => { child.stdin.write(`${line}\n`); return (await answers.next()).value; };
  assert.equal((await answers.next()).value, 'ready');
  return { child, kill, ask, take: () => ask('take') };
}

const startApp = (t, folder, waitMs = 200) => startProcess(t, process.execPath, ['--expose-gc', OPEN_APP, folder, String(waitMs)]);
const startOther = (t, folder, vfs = 'unix-posix') => {
  const [command, ...args] = pythonCommand();
  return startProcess(t, command, [...args, '-c', OTHER_PROGRAM, folder, vfs]);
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

  for (const vfs of process.platform === 'darwin' ? ['unix-posix', 'default'] : ['default']) test(`a program that was written from the contract and the app refuse each other (${vfs})`, async (t) => {
    const folder = newFolder(t);
    const app = await startApp(t, folder);
    const other = await startOther(t, folder, vfs);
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
    const folder = path.join(parent, 'Käse 中 فارسی & 100% %41 #1?'.replace('?', isWindows ? '' : '?'), 'x'.repeat(60), 'AvaNevis');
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

test('while the message of a refused start is open, a new start opens the app once the other one has ended', { timeout: 60_000 }, async (t) => {
  const folder = newFolder(t);
  const other = await startApp(t, folder);
  assert.equal(await other.take(), 'open');
  /** The first word of a start of the real main.js, which stays as it is then. */
  const start = async () => {
    const launch = createElectronTestLaunch(path.join(__dirname, '../fixtures/electron/app-lock-start.js'), { userDataDir: folder });
    const child = spawn(launch.electronBinary, launch.args, { env: launch.env, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
    const ended = new Promise((resolve) => { child.once('close', resolve); });
    endingsOf(t).push(async () => { child.kill('SIGKILL'); await ended; });
    for await (const line of readline.createInterface({ input: child.stdout })) if (/^(open|message)$/.test(line)) return line;
    return 'ended without a word';
  };
  assert.equal(await start(), 'message');
  await other.kill();
  assert.equal(await start(), 'open');
});

/** SQLite with errors: `fail` gives the error code for a file, or nothing. Returns the files that were asked for. */
function injectErrors(t, fail) {
  const sqlite = require('node:sqlite');
  const asked = [];
  t.mock.method(sqlite, 'DatabaseSync', function DatabaseSync(location, { timeout }) {
    const name = path.basename(location instanceof URL ? fileURLToPath(location) : location);
    asked.push({ name, timeout });
    return {
      exec() {
        const errcode = fail(name);
        if (errcode) throw Object.assign(new Error('injected'), { code: 'ERR_SQLITE_ERROR', errcode });
      },
      close() {},
    };
  });
  return asked;
}

test('only a fresh file that is busy too shows that the disk has no locks, and then the app starts', (t) => {
  const [BUSY, BUSY_MORE, PERM, IOERR_LOCK, FULL, CANTOPEN] = [5, 261, 3, 3850, 13, 14];
  const isProbe = (name) => name !== LOCK;
  const cases = [
    ['no locks on this disk', () => BUSY, true],
    ['no locks, with more in the code', () => BUSY_MORE, true],
    ['another app', (name) => (isProbe(name) ? 0 : BUSY), false],
    ...[PERM, IOERR_LOCK, FULL, CANTOPEN, 6].map((code) => [`another app, and a fresh file that fails with ${code}`, (name) => (isProbe(name) ? code : BUSY), false]),
  ];
  for (const [what, fail, mayStart] of cases) {
    const folder = newFolder(t);
    const asked = injectErrors(t, fail);
    const warn = t.mock.method(console, 'warn', () => {});
    assert.equal(takeAppLock({ userDataPath: folder }), mayStart, what);
    assert.equal(warn.mock.callCount(), mayStart ? 1 : 0, what);
    assert.equal(asked.length, 2, what);
    assert.equal(asked[0].timeout, 3000);
    assert.ok(isProbe(asked[1].name) && asked[1].timeout <= 200, what);
    assert.deepEqual(fs.readdirSync(folder), [LOCK], `${what}: the fresh file goes`);
    t.mock.restoreAll();
  }
});

test('a fresh file that cannot be made or removed changes nothing about another app', (t) => {
  for (const method of ['writeFileSync', 'rmSync']) {
    const folder = newFolder(t);
    fs.writeFileSync(path.join(folder, LOCK), '');
    injectErrors(t, (name) => (name === LOCK ? 5 : 0));
    const real = fs[method];
    t.mock.method(fs, method, (file, ...rest) => {
      // What an error says must not matter, even when it looks like the one of SQLite.
      if (path.basename(file) !== LOCK) throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC', errcode: 5 });
      return real(file, ...rest);
    });
    assert.equal(takeAppLock({ userDataPath: folder }), false, method);
    t.mock.restoreAll();
  }
});

test('SQLite takes the lock of the system without an error, and on macOS never a folder in its place', (t) => {
  const sqlite = require('node:sqlite');
  const { DatabaseSync } = sqlite;
  const opened = t.mock.method(sqlite, 'DatabaseSync', function open(...args) { return new DatabaseSync(...args); });
  const folder = newFolder(t);
  endingsOf(t).push(() => opened.mock.calls[0].result.close());
  const warn = t.mock.method(console, 'warn', () => {});
  assert.equal(takeAppLock({ userDataPath: folder }), true);
  assert.deepEqual(warn.mock.calls.map((call) => call.arguments), [], 'a start without the lock looks the same but for the log');
  const [location] = opened.mock.calls[0].arguments;
  // Other builds of SQLite do not know the name.
  assert.equal(location instanceof URL ? location.searchParams.get('vfs') : null, process.platform === 'darwin' ? 'unix-posix' : null);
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
