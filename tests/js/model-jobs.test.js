'use strict';

/** Model jobs that outlive the app: with real processes, the real runtime and a parent that is killed. */

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { once } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const test = require('node:test');
const { setTimeout: delay } = require('node:timers/promises');

const { createGpuResourceQueue, createAiComputeQueue } = require('../../src/main/ai-compute-queue');
const { createModelJobs } = require('../../src/main/model-jobs');
const { makeTempDir } = require('./temp-dir');

const SRC = path.join(__dirname, '..', '..', 'src');
const WINDOWS = process.platform === 'win32';
// Node puts its direct children in a Windows job that ends with it. Their own children are not in it.
const ENDED_BY_NODE = WINDOWS && 'Windows ends the direct children of Node with it';
const GRANDCHILD = "import subprocess, sys; p = subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(600)'], stdin=subprocess.DEVNULL); print(p.pid, flush=True); p.wait()";
const WATCHING = `from common.app_watch import end_with_app; end_with_app(); ${GRANDCHILD}`;

/** Stands in for the app: starts one child with the real runtime and tells its number and that of its own child. */
const APP = `
const fs = require('node:fs'); const path = require('node:path');
const { createModelJobs } = require(${JSON.stringify(path.join(SRC, 'main', 'model-jobs.js'))});
const { createPythonRuntime } = require(${JSON.stringify(path.join(SRC, 'main', 'python-runtime.js'))});
const [dir, options, ...args] = JSON.parse(process.argv[1]);
const modelJobs = createModelJobs({ fs, path, getDir: () => dir });
const runtime = createPythonRuntime({
  app: { isPackaged: false }, spawn: require('node:child_process').spawn, path, fs, dirname: ${JSON.stringify(SRC)}, modelJobs,
});
const child = runtime.spawnTrackedPython(args, options);
child.stderr.on('data', (text) => process.stderr.write(text));
child.stdout.once('data', (text) => console.log(JSON.stringify([child.pid, Number(text)])));
setInterval(() => {}, 1000);
`;

function isRunning(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (_error) {
    return false;
  }
}

async function until(check, message, limitMs = 15_000) {
  const deadline = Date.now() + limitMs;
  while (!check()) {
    if (Date.now() > deadline) assert.fail(message);
    await delay(50);
  }
}

/** Starts the app with one child, kills the app without a chance to clean up, and returns the numbers. */
async function killAppWithChild(t, dir, options, args) {
  const app = spawn(process.execPath, ['-e', APP, JSON.stringify([dir, options, ...args])], { stdio: ['ignore', 'pipe', 'inherit'] });
  const closed = once(app, 'exit');
  const [line] = await Promise.race([
    once(readline.createInterface({ input: app.stdout }), 'line'), closed.then(() => assert.fail('the app ended by itself')),
  ]);
  const pids = JSON.parse(line);
  t.after(() => pids.filter(isRunning).forEach((pid) => process.kill(pid, 'SIGKILL')));
  assert.ok(pids.every(isRunning));
  const records = fs.existsSync(dir) ? fs.readdirSync(dir) : [];
  app.kill('SIGKILL');
  await closed;
  return { pids, records };
}

const nextApp = (dir, extra = {}) => createModelJobs({ fs, path, getDir: () => dir, ...extra });

test('a model job ends with its children when the app is killed', async (t) => {
  const { pids } = await killAppWithChild(t, path.join(makeTempDir('avanevis-model-jobs-'), 'jobs'), { modelJob: true }, ['-c', WATCHING]);
  await until(() => !pids.some(isRunning), 'the job outlived its app');
});

test('the next start ends a model job that did not end itself, before anything else runs', { skip: ENDED_BY_NODE }, async (t) => {
  const dir = path.join(makeTempDir('avanevis-model-jobs-'), 'jobs');
  const { pids, records } = await killAppWithChild(t, dir, { modelJob: true }, ['-c', GRANDCHILD]);
  assert.equal(records.length, 1);
  await delay(300);
  assert.ok(pids.every(isRunning), 'this job does not watch its app');
  const jobs = nextApp(dir);
  await Promise.all([jobs.endLeftovers(), jobs.endLeftovers()]);
  await until(() => !pids.some(isRunning), 'the job is still there', 1000);
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('a child without the mark, such as a recorder, is left alone', { skip: ENDED_BY_NODE }, async (t) => {
  const dir = path.join(makeTempDir('avanevis-model-jobs-'), 'jobs');
  const { pids, records } = await killAppWithChild(t, dir, {}, ['-c', WATCHING]);
  assert.deepEqual(records, []);
  await nextApp(dir).endLeftovers();
  await delay(1500);
  assert.ok(pids.every(isRunning));
});

test('another program that has the number of an old job survives', async (t) => {
  const dir = makeTempDir('avanevis-model-jobs-');
  const stranger = spawn(process.execPath, ['-e', 'console.log(1); setInterval(() => {}, 1000)'], { detached: !WINDOWS, stdio: ['ignore', 'pipe', 'ignore'] });
  t.after(() => stranger.kill('SIGKILL'));
  await once(stranger.stdout, 'data');
  const name = `${randomUUID()}.json`;
  fs.writeFileSync(path.join(dir, name), JSON.stringify({ pid: stranger.pid, spawnedFromMs: Date.now() - 1000, spawnedToMs: Date.now() }));
  await nextApp(dir).endLeftovers();
  await delay(200);
  assert.equal(stranger.exitCode, null);
  assert.equal(stranger.signalCode, null);
  assert.deepEqual(fs.readdirSync(dir), [], 'the record names nothing of ours');
});

test('the record of a job goes when the job ends, and a job of this session is never a leftover', async (t) => {
  const dir = path.join(makeTempDir('avanevis-model-jobs-'), 'jobs');
  const jobs = nextApp(dir);
  const job = jobs.open();
  job.remember({ pid: process.pid });
  assert.equal(fs.readdirSync(dir).length, 1);
  await jobs.endLeftovers();
  assert.equal(fs.readdirSync(dir).length, 1);
  job.forget();
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('forgotten job IDs are released, failed spawns included, while a live own job and failed deletion stay protected', async (t) => {
  const dir = makeTempDir('avanevis-model-jobs-');
  t.mock.method(console, 'warn', () => {});
  const extractId = (job) => /^avanevis_job=([^:]+):/.exec(job.args[1])[1];
  let failRemoveFor = null;
  let blockFirstCheck = true;
  const ended = [];
  const blockerId = randomUUID();
  const jobs = nextApp(dir, {
    platform: 'linux', endTimeoutMs: 20,
    fs: {
      ...fs,
      readFileSync(target, ...rest) {
        if (blockFirstCheck && path.basename(target) === `${blockerId}.json`) {
          throw Object.assign(new Error('denied'), { code: 'EPERM' });
        }
        return fs.readFileSync(target, ...rest);
      },
      rmSync(target, options) {
        if (failRemoveFor && path.basename(target) === `${failRemoveFor}.json`) {
          throw Object.assign(new Error('busy'), { code: 'EBUSY' });
        }
        return fs.rmSync(target, options);
      },
    },
    alive: (pid) => pid === RECORD.pid,
    end: async (pid) => { ended.push(pid); },
    readCommand: async () => 'node /some/other/app.js',
  });

  // Keep one still-live own job active throughout.
  const live = jobs.open();
  const liveId = extractId(live);
  live.remember({ pid: process.pid });

  // Normal open/remember/forget and failed spawn (open/forget without remember) release their IDs.
  const normal = jobs.open();
  const normalId = extractId(normal);
  normal.remember({ pid: RECORD.pid });
  normal.forget();

  const failedSpawn = jobs.open();
  const failedSpawnId = extractId(failedSpawn);
  failedSpawn.forget();

  // Re-plant records for the forgotten IDs: endLeftovers must inspect and remove them
  // (proving they are no longer pinned in ownRecords), without touching the live own job.
  for (const id of [normalId, failedSpawnId]) {
    fs.writeFileSync(path.join(dir, `${id}.json`), JSON.stringify({ ...RECORD, pid: 99999 }));
  }

  // A job whose forget() fails to delete its record stays protected in ownRecords.
  const stuck = jobs.open();
  const stuckId = extractId(stuck);
  stuck.remember({ pid: RECORD.pid });
  failRemoveFor = stuckId;
  stuck.forget();
  assert.ok(fs.existsSync(path.join(dir, `${stuckId}.json`)), 'failed rmSync leaves record on disk');

  // Unreadable blocker forces endLeftovers() to reject so the next call re-scans after retry.
  fs.writeFileSync(path.join(dir, `${blockerId}.json`), JSON.stringify(RECORD));
  await assert.rejects(jobs.endLeftovers(), { code: 'MODEL_JOB_CHECK_FAILED' });
  assert.deepEqual(ended, []);
  assert.deepEqual(fs.readdirSync(dir).sort(), [`${blockerId}.json`, `${liveId}.json`, `${stuckId}.json`].sort());

  // Cleanup retry succeeds, deletes the stuck record, and releases its ID from ownRecords.
  failRemoveFor = null;
  stuck.forget();
  assert.ok(!fs.existsSync(path.join(dir, `${stuckId}.json`)));
  fs.writeFileSync(path.join(dir, `${stuckId}.json`), JSON.stringify({ ...RECORD, pid: 99999 }));

  blockFirstCheck = false;
  await jobs.endLeftovers();
  assert.deepEqual(ended, []);
  assert.deepEqual(fs.readdirSync(dir), [`${liveId}.json`]);

  live.forget();
  assert.deepEqual(fs.readdirSync(dir), []);
});

const ID = randomUUID();
const RECORD = { pid: 4711, spawnedFromMs: 1_000_000, spawnedToMs: 1_000_050 };
const OURS = `python -X avanevis_job=${ID}:12 -m transcription.qwen3_asr_bootstrap`;

function withRecord(t, { platform = 'linux', record = RECORD, found, readError = null, dies = true }) {
  const dir = makeTempDir('avanevis-model-jobs-');
  fs.writeFileSync(path.join(dir, `${ID}.json`), typeof record === 'string' ? record : JSON.stringify(record));
  t.mock.method(console, 'warn', () => {});
  const state = { ended: [], alive: true, readError, dies };
  const read = async (value) => { if (state.readError) throw state.readError; return value; };
  const jobs = nextApp(dir, {
    platform, endTimeoutMs: 20, alive: (pid) => pid > 0 && state.alive,
    end: async (pid) => { state.ended.push(pid); state.alive = !state.dies; },
    readCommand: () => read(found), inspectWindows: () => read(found),
  });
  return { jobs, state, left: () => fs.readdirSync(dir).length };
}

for (const [name, options, ended] of [
  ['its mark is in the command line', { found: OURS }, true],
  ['its mark is in the command line on Windows', { platform: 'win32', found: { startedAtMs: 1, commandLine: OURS } }, true],
  ['another mark', { found: OURS.replace(ID, randomUUID()) }, false],
  ['an ended process that nobody has collected yet', { found: '' }, false],
  ['no process', { found: null }, false],
  ['a later program with a hidden command line on Windows', { platform: 'win32', found: { startedAtMs: 9_000_000, commandLine: null } }, false],
  ['a damaged record', { record: '{"pid":', found: OURS }, false],
  ['a record of no process', { record: { ...RECORD, pid: -4711 }, found: OURS }, false],
]) {
  test(`a leftover job is ${ended ? 'ended' : 'not ended'}, and the way is free: ${name}`, async (t) => {
    const { jobs, state, left } = withRecord(t, options);
    await jobs.endLeftovers();
    assert.deepEqual(state.ended, ended ? [4711] : []);
    assert.equal(left(), 0);
  });
}

for (const [name, options, ended, code] of [
  ['the process table cannot be read', { found: OURS, readError: new Error('ps failed') }, [], 'MODEL_JOB_CHECK_FAILED'],
  ['Windows hides the command line of a process of the same time', { platform: 'win32', found: { startedAtMs: 1_000_010, commandLine: null } }, [], 'MODEL_JOB_STILL_RUNNING'],
  ['it does not end', { found: OURS, dies: false }, [4711], 'MODEL_JOB_STILL_RUNNING'],
]) {
  test(`no model starts while an old one may still run: ${name}`, async (t) => {
    const { jobs, state, left } = withRecord(t, options);
    const ran = [];
    const { enqueueGpuExclusiveComputeAction, gpuResourceActionQueue } = createGpuResourceQueue({
      aiComputeQueue: createAiComputeQueue({ createAiAddonCancelError: () => new Error('cancelled') }),
      releaseSummaryModel: async () => {}, isQuitCommitted: () => false, createAiAddonCancelError: () => new Error('cancelled'),
      endLeftoverModels: jobs.endLeftovers,
    });
    await assert.rejects(enqueueGpuExclusiveComputeAction(() => ran.push('transcription')), { code });
    assert.deepEqual([ran, state.ended, left()], [[], ended, 1]);
    // The next job tries again.
    state.readError = null;
    state.alive = false;
    await gpuResourceActionQueue.enqueue(() => ran.push('chat'));
    await enqueueGpuExclusiveComputeAction(() => ran.push('transcription'));
    assert.deepEqual([ran, left()], [['chat', 'transcription'], 0]);
  });
}

test('no model starts while a program of the old job hangs after its Python is gone', async (t) => {
  const dir = makeTempDir('avanevis-model-jobs-');
  fs.writeFileSync(path.join(dir, `${ID}.json`), JSON.stringify(RECORD));
  t.mock.method(console, 'warn', () => {});
  const running = new Set([RECORD.pid, -RECORD.pid]);
  const jobs = nextApp(dir, {
    platform: 'linux', endTimeoutMs: 20, alive: (pid) => running.has(pid), end: async (pid) => { running.delete(pid); }, readCommand: async () => OURS,
  });
  for (let i = 0; i < 2; i += 1) await assert.rejects(jobs.endLeftovers(), { code: 'MODEL_JOB_STILL_RUNNING' });
  running.clear();
  await jobs.endLeftovers();
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('a fresh manager remembers a hanging model group across a second restart without signalling it again', async (t) => {
  const dir = makeTempDir('avanevis-model-jobs-');
  fs.writeFileSync(path.join(dir, `${ID}.json`), JSON.stringify(RECORD));
  t.mock.method(console, 'warn', () => {});
  const running = new Set([RECORD.pid, -RECORD.pid]);
  const firstEnded = [];
  const first = nextApp(dir, {
    platform: 'linux', endTimeoutMs: 20, alive: (pid) => running.has(pid),
    end: async (pid) => { firstEnded.push(pid); running.delete(pid); },
    readCommand: async () => OURS,
  });
  await assert.rejects(first.endLeftovers(), { code: 'MODEL_JOB_STILL_RUNNING' });
  assert.deepEqual(firstEnded, [RECORD.pid]);
  assert.equal(running.has(RECORD.pid), false);
  assert.equal(running.has(-RECORD.pid), true);
  assert.deepEqual(fs.readdirSync(dir), [`${ID}.json`]);

  // A second restart creates a fresh manager over the same directory.
  const secondEnded = [];
  const second = nextApp(dir, {
    platform: 'linux', endTimeoutMs: 20, alive: (pid) => running.has(pid),
    end: async (pid) => { secondEnded.push(pid); },
    readCommand: async () => { assert.fail('leader is gone; readCommand should not run'); },
  });
  await assert.rejects(second.endLeftovers(), { code: 'MODEL_JOB_STILL_RUNNING' });
  assert.deepEqual(secondEnded, [], 'must not signal an unverified group by number alone');
  assert.deepEqual(fs.readdirSync(dir), [`${ID}.json`]);

  // Once the group disappears, a fresh manager removes the record and admits work.
  running.clear();
  await second.endLeftovers();
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('a leader that exits between timeout and retry still keeps the surviving group blocked', async (t) => {
  const dir = makeTempDir('avanevis-model-jobs-');
  fs.writeFileSync(path.join(dir, `${ID}.json`), JSON.stringify(RECORD));
  t.mock.method(console, 'warn', () => {});
  const running = new Set([RECORD.pid, -RECORD.pid]);
  const ended = [];
  const jobs = nextApp(dir, {
    platform: 'linux', endTimeoutMs: 20, alive: (pid) => running.has(pid),
    end: async (pid) => { ended.push(pid); }, // Leader is still alive at timeout.
    readCommand: async () => OURS,
  });
  await assert.rejects(jobs.endLeftovers(), { code: 'MODEL_JOB_STILL_RUNNING' });
  assert.deepEqual(ended, [RECORD.pid]);

  // Leader finishes exiting between the timeout and the retry, leaving its group alive.
  running.delete(RECORD.pid);
  const retryEnded = [];
  const fresh = nextApp(dir, {
    platform: 'linux', endTimeoutMs: 20, alive: (pid) => running.has(pid),
    end: async (pid) => { retryEnded.push(pid); },
    readCommand: async () => { assert.fail('leader is gone'); },
  });
  await assert.rejects(jobs.endLeftovers(), { code: 'MODEL_JOB_STILL_RUNNING' });
  await assert.rejects(fresh.endLeftovers(), { code: 'MODEL_JOB_STILL_RUNNING' });
  assert.deepEqual(ended, [RECORD.pid]);
  assert.deepEqual(retryEnded, []);
  assert.deepEqual(fs.readdirSync(dir), [`${ID}.json`]);

  running.clear();
  await fresh.endLeftovers();
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('an unrelated process reusing the PID of a previously confirmed job is never signalled', async (t) => {
  const dir = makeTempDir('avanevis-model-jobs-');
  fs.writeFileSync(path.join(dir, `${ID}.json`), JSON.stringify(RECORD));
  t.mock.method(console, 'warn', () => {});
  const running = new Set([RECORD.pid, -RECORD.pid]);
  const first = nextApp(dir, {
    platform: 'linux', endTimeoutMs: 20, alive: (pid) => running.has(pid),
    end: async (pid) => { running.delete(pid); },
    readCommand: async () => OURS,
  });
  await assert.rejects(first.endLeftovers(), { code: 'MODEL_JOB_STILL_RUNNING' });

  // PID is now occupied by an unrelated program.
  running.add(RECORD.pid);
  const secondEnded = [];
  const second = nextApp(dir, {
    platform: 'linux', endTimeoutMs: 20, alive: (pid) => running.has(pid),
    end: async (pid) => { secondEnded.push(pid); },
    readCommand: async () => 'node /some/other/app.js',
  });
  await second.endLeftovers();
  assert.deepEqual(secondEnded, []);
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('Windows never checks negative PIDs for hanging groups', async (t) => {
  const dir = makeTempDir('avanevis-model-jobs-');
  fs.writeFileSync(path.join(dir, `${ID}.json`), JSON.stringify(RECORD));
  t.mock.method(console, 'warn', () => {});
  const checkedPids = [];
  const running = new Set([RECORD.pid, -RECORD.pid]);
  const jobs = nextApp(dir, {
    platform: 'win32', endTimeoutMs: 20,
    alive: (pid) => { checkedPids.push(pid); return running.has(pid); },
    end: async (pid) => { running.delete(pid); },
    inspectWindows: async () => ({ startedAtMs: 1_000_010, commandLine: OURS }),
  });
  await jobs.endLeftovers();
  assert.ok(checkedPids.every((pid) => pid > 0), `negative PID checked on Windows: ${checkedPids}`);
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('a note that cannot be deleted blocks nothing, and one that cannot be read hides no other job', async (t) => {
  const dir = makeTempDir('avanevis-model-jobs-');
  const ids = [ID, randomUUID()].sort();
  for (const id of ids) fs.writeFileSync(path.join(dir, `${id}.json`), JSON.stringify(RECORD));
  t.mock.method(console, 'warn', () => {});
  let failRead = true;
  const denied = () => { throw Object.assign(new Error('denied'), { code: 'EPERM' }); };
  const ended = [];
  const start = (files) => createModelJobs({
    fs: { ...fs, ...files }, path, getDir: () => dir, platform: 'linux', endTimeoutMs: 20,
    alive: (pid) => pid > 0 && ended.length === 0, end: async (pid) => { ended.push(pid); },
    readCommand: async () => `python -X avanevis_job=${ids[1]}:12`,
  });
  const readFileSync = (file, ...rest) => (failRead && path.basename(file).startsWith(ids[0]) ? denied() : fs.readFileSync(file, ...rest));
  const jobs = start({ readFileSync });
  await assert.rejects(jobs.endLeftovers(), (error) => {
    assert.equal(error.code, 'MODEL_JOB_CHECK_FAILED');
    assert.match(error.message, /could not check/i);
    assert.doesNotMatch(error.message, /is still running and could not be stopped/i);
    assert.doesNotMatch(error.message, /restart the computer/i);
    assert.ok(!error.message.includes(dir), 'user-facing error must not include file paths');
    return true;
  });
  assert.deepEqual(ended, [RECORD.pid]);
  failRead = false;
  await jobs.endLeftovers();
  assert.deepEqual(fs.readdirSync(dir), []);
  await start({ rmSync: denied }).endLeftovers();
});

test('the real speech engine job ends with the program it runs when the app is killed', {
  skip: WINDOWS && 'a script cannot stand in for the program on Windows',
}, async (t) => {
  const dir = makeTempDir('avanevis-model-jobs-');
  const pidFile = path.join(dir, 'pid');
  const crispasr = path.join(dir, 'crispasr');
  fs.writeFileSync(crispasr, `#!/bin/sh\necho $$ > '${pidFile}.tmp'\nmv '${pidFile}.tmp' '${pidFile}'\nexec sleep 600\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(dir, 'model.gguf'), 'GGUF');
  const run = `import runpy, sys, threading, time, os
def tell():
    while not os.path.exists(${JSON.stringify(pidFile)}): time.sleep(0.05)
    print(open(${JSON.stringify(pidFile)}).read().strip(), flush=True)
threading.Thread(target=tell, daemon=True).start()
sys.argv = ['x', '--mode', 'validate', '--runtime-bin', ${JSON.stringify(crispasr)}, '--model-path', ${JSON.stringify(path.join(dir, 'model.gguf'))}]
runpy.run_module('transcription.qwen3_asr_bootstrap', run_name='__main__')`;
  const { pids } = await killAppWithChild(t, path.join(dir, 'jobs'), { modelJob: true }, ['-c', run]);
  await until(() => !pids.some(isRunning), 'the job or its program outlived the app');
});
