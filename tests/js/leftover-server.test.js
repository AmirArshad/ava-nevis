'use strict';

const assert = require('node:assert/strict');
const { execFile, spawn } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { promisify } = require('node:util');
const { createLeftoverServer, inspectProcess, parsePsLine } = require('../../src/main/history-qa/leftover-server');
const { createChatHarness } = require('./ask-history-harness');

const T = Date.UTC(2026, 11, 22, 10, 11, 12);
const POSIX = '/data/runtime/extract/llama-server';
const WINDOWS = 'C:\\Data\\Jörg\\extract\\llama-server.exe';
const LAUNCHER = `"C:\\App\\python.exe" -m summary_process_tree server Local\\AvaNevis-Summary-1 "${WINDOWS}" --port 1`;

function setUp(t, options) {
  const { platform = 'linux', record, found, unreadable } = options;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-leftover-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const recordPath = path.join(dir, 'server.json');
  if (record !== undefined) fs.writeFileSync(recordPath, typeof record === 'string' ? record : JSON.stringify(record));
  const calls = { inspected: [], ended: [] };
  const leftover = createLeftoverServer({
    fs, platform, getRecordPath: () => recordPath,
    inspect: async (pid) => { calls.inspected.push(pid); if (unreadable) throw unreadable; return found; },
    end: async (pid) => { calls.ended.push(pid); if (options.endError) throw options.endError; },
  });
  return { leftover, calls, recordPath };
}

const RECORD = { pid: 4711, spawnedFromMs: T, spawnedToMs: T + 50, executable: POSIX };
const WINDOWS_RECORD = { ...RECORD, executable: WINDOWS };
for (const [name, options, ended] of [
  ['the same server on Linux and macOS', { record: RECORD, found: { startedAtMs: T, image: POSIX } }, true],
  ['the launcher of the same server on Windows', { platform: 'win32', record: WINDOWS_RECORD, found: { startedAtMs: T, image: 'C:\\App\\python.exe', commandLine: LAUNCHER } }, true],
  ['a process that started earlier', { record: RECORD, found: { startedAtMs: T - 60_000, image: POSIX } }, false],
  ['a process that started later', { record: RECORD, found: { startedAtMs: T + 60_000, image: POSIX } }, false],
  ['another program', { record: RECORD, found: { startedAtMs: T, image: '/usr/bin/other' } }, false],
  ['the server of another installation', { record: RECORD, found: { startedAtMs: T, image: '/other/extract/llama-server' } }, false],
  ['another Python on Windows', { platform: 'win32', record: WINDOWS_RECORD, found: { startedAtMs: T, image: 'C:\\App\\python.exe', commandLine: 'python.exe app.py' } }, false],
  ['a program that only names the file on Windows', { platform: 'win32', record: WINDOWS_RECORD, found: { startedAtMs: T, image: 'C:\\notepad.exe', commandLine: `notepad ${WINDOWS}` } }, false],
  ['a command line that cannot be read', { platform: 'win32', record: WINDOWS_RECORD, found: { startedAtMs: T, image: null, commandLine: null } }, false],
  ['a start time that cannot be read', { record: RECORD, found: { startedAtMs: null, image: POSIX } }, false],
  ['a process that is gone', { record: RECORD, found: null }, false],
]) {
  test(`a server record is ${ended ? 'ended' : 'left alone'}: ${name}`, async (t) => {
    const { leftover, calls, recordPath } = setUp(t, options);
    assert.equal(await leftover.endLeftover(), ended);
    await leftover.endLeftover();
    assert.deepEqual(calls, { inspected: [4711], ended: ended ? [4711] : [] });
    assert.equal(fs.existsSync(recordPath), false);
  });
}

test('a server that could not be checked or ended is tried again at the next start', async (t) => {
  t.mock.method(console, 'warn', () => {});
  const failure = Object.assign(new Error('timed out'), { killed: true });
  for (const options of [{ unreadable: failure }, { found: { startedAtMs: T, image: POSIX }, endError: failure }]) {
    const { leftover, recordPath } = setUp(t, { record: RECORD, ...options });
    assert.equal(await leftover.endLeftover(), false);
    assert.deepEqual(JSON.parse(fs.readFileSync(recordPath, 'utf8')), RECORD);
  }
});

test('a failed check is tried again before the next server starts, and a good one is not', async (t) => {
  t.mock.method(console, 'warn', () => {});
  const options = { record: RECORD, found: { startedAtMs: T, image: POSIX }, endError: new Error('taskkill failed') };
  const { leftover, calls, recordPath } = setUp(t, options);
  assert.equal(await leftover.endLeftover(), false);
  options.endError = null;
  assert.equal(await leftover.endLeftover(), true);
  assert.equal(await leftover.endLeftover(), true);
  assert.deepEqual(calls, { inspected: [4711, 4711], ended: [4711, 4711] });
  assert.equal(fs.existsSync(recordPath), false);

  const second = setUp(t, { record: RECORD, found: { startedAtMs: T, image: POSIX }, endError: new Error('taskkill failed') });
  assert.equal(await second.leftover.endLeftover(), false);
  second.leftover.remember({ pid: 4712 }, POSIX, T);
  assert.equal(await second.leftover.endLeftover(), false);
  assert.deepEqual(second.calls.inspected, [4711], 'the server of this session is never taken for a leftover');
});

test('a process that is gone is told from one that could not be read', async () => {
  const fail = (error) => async () => { throw Object.assign(new Error('failed'), error); };
  assert.equal(await inspectProcess(4711, { platform: 'win32', run: async () => '\r\n' }), null);
  assert.equal(await inspectProcess(4711, { platform: 'darwin', run: fail({ code: 1 }) }), null);
  await assert.rejects(inspectProcess(4711, { platform: 'win32', run: fail({ killed: true, code: null }) }));
  await assert.rejects(inspectProcess(4711, { platform: 'win32', run: fail({ code: 'ENOENT' }) }));
  await assert.rejects(inspectProcess(4711, { platform: 'darwin', run: fail({ killed: true, code: null }) }));
});

test('a corrupt or foreign record names no process and does not fail the start', async (t) => {
  for (const record of ['', '{"pid":', 'null', '[]', { ...RECORD, pid: '4711' }, { ...RECORD, pid: 1 }, { ...RECORD, pid: -4711 },
    { ...RECORD, spawnedFromMs: null }, { ...RECORD, executable: '/usr/bin/firefox' }]) {
    const { leftover, calls, recordPath } = setUp(t, { record, found: { startedAtMs: T, image: record.executable } });
    assert.equal(await leftover.endLeftover(), false);
    assert.deepEqual(calls, { inspected: [], ended: [] });
    assert.equal(fs.existsSync(recordPath), false);
  }
  const { leftover } = setUp(t, {});
  assert.equal(await leftover.endLeftover(), false);
});

test('the process table of macOS and Linux is read in every form', () => {
  assert.deepEqual(parsePsLine('Tue Dec 22 10:11:12 2026 /Users/a b/llama-server\n'), { startedAtMs: T, image: '/Users/a b/llama-server', commandLine: '' });
  assert.equal(parsePsLine('Wed Dec  2 10:11:12 2026     llama-server\n').startedAtMs, Date.UTC(2026, 11, 2, 10, 11, 12));
  assert.equal(parsePsLine(''), null);
  assert.equal(parsePsLine('di 22 dec 10:11 llama-server'), null);
});

test('a real process is found and ended, and one with another start time is not', async (t) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-leftover-real-')));
  const executable = path.join(dir, process.platform === 'win32' ? 'llama-server.exe' : 'llama-server');
  // A Node that loads its own library from beside it cannot run as a copy. On macOS a link does, and ps names the link.
  if (process.platform === 'darwin') fs.symlinkSync(process.execPath, executable);
  else fs.copyFileSync(process.execPath, executable);
  const spawnedFromMs = Date.now();
  const child = spawn(executable, ['-e', 'console.log(1); setInterval(() => {}, 1000)'], { detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'ignore'] });
  const closed = once(child, 'close');
  t.after(async () => {
    child.kill('SIGKILL');
    await closed;
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  await Promise.race([once(child.stdout, 'data'), closed.then(([code]) => assert.fail(`the stand-in server ended with ${code}`))]);
  // The first PowerShell on a busy test computer can take longer than the app waits. The app then keeps the record, ends
  // nothing and asks again later, as the tests above show. This one is about what the system answers.
  const run = async (file, args, env = process.env) => (await promisify(execFile)(file, args, { encoding: 'utf8', timeout: 60000, windowsHide: true, env })).stdout;
  const inspect = (pid, options) => inspectProcess(pid, { ...options, run });
  const create = () => createLeftoverServer({ fs, platform: process.platform, getRecordPath: () => path.join(dir, 'server.json'), inspect });
  const found = await inspect(child.pid);
  assert.ok(Math.abs(found.startedAtMs - spawnedFromMs) < 3000, `${found.startedAtMs} ${spawnedFromMs}`);
  fs.writeFileSync(path.join(dir, 'server.json'), JSON.stringify({ pid: child.pid, spawnedFromMs: 1000, spawnedToMs: 2000, executable }));
  assert.equal(await create().endLeftover(), false);
  assert.equal(child.exitCode, null);
  create().remember(child, executable, spawnedFromMs);
  assert.equal(await create().endLeftover(), true);
  await closed;
});

test('Chat notes its server, forgets it when it ends, and waits for the leftover before it starts one', async (t) => {
  let h;
  const recordPath = () => path.join(h.tmpDir, 'llama-server-process.json');
  const seen = [];
  h = createChatHarness(t, { on: { health: () => { seen.push(JSON.parse(fs.readFileSync(recordPath(), 'utf8'))); } } });
  // A record of a process that is certainly not ours: its start time is wrong.
  fs.writeFileSync(recordPath(), JSON.stringify({ ...RECORD, pid: process.pid, spawnedFromMs: 1000, spawnedToMs: 2000 }));
  assert.equal((await h.ask()).result.status, 'answered');
  assert.equal(seen[0].pid, h.processes.server.pid);
  assert.equal(path.basename(seen[0].executable), 'llama-server');
  await h.service.unloadModel('manual');
  assert.equal(fs.existsSync(recordPath()), false);
});
