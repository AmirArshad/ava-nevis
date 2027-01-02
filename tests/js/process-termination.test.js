const test = require('node:test');
const assert = require('node:assert/strict');
const childProcess = require('node:child_process');
const { EventEmitter } = require('node:events');

const terminationPath = require.resolve('../../build/shared/process-termination');

/** Runs `use` with the platform, the system calls and the clock in our hands. */
async function withFakeSystem(t, platform, use) {
  const calls = [];
  const realPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.mock.method(process, 'kill', (pid, signal) => { calls.push([signal, pid]); return true; });
  t.mock.method(childProcess, 'execFile', (file, args) => { calls.push([file, ...args]); });
  Object.defineProperty(process, 'platform', { ...realPlatform, value: platform });
  delete require.cache[terminationPath];
  try {
    await use(require(terminationPath).terminateProcessBestEffort, calls);
  } finally {
    Object.defineProperty(process, 'platform', realPlatform);
    delete require.cache[terminationPath];
  }
}

function fakeChild(calls, fields = {}) {
  return Object.assign(new EventEmitter(), {
    pid: 4321,
    exitCode: null,
    signalCode: null,
    avanevisProcessGroup: true,
    kill: (signal) => { calls.push([signal, 'child']); return true; },
    ...fields,
  });
}

async function isDone(promise) {
  let done = false;
  promise.then(() => { done = true; });
  await new Promise((resolve) => setImmediate(resolve));
  return done;
}

for (const platform of ['linux', 'darwin']) {
  test(`${platform}: a child is asked to end, then forced after three seconds, and its group is swept`, async (t) => {
    await withFakeSystem(t, platform, async (terminate, calls) => {
      const child = fakeChild(calls);
      const ended = terminate(child);
      assert.deepEqual(calls, [['SIGTERM', -4321]]);

      t.mock.timers.tick(2999);
      assert.deepEqual(calls, [['SIGTERM', -4321]]);
      t.mock.timers.tick(1);
      assert.deepEqual(calls, [['SIGTERM', -4321], ['SIGKILL', -4321]]);
      assert.equal(await isDone(ended), false, 'it waits until the child has closed');

      child.emit('close', null, 'SIGKILL');
      assert.equal(await isDone(ended), true);
      assert.deepEqual(calls, [['SIGTERM', -4321], ['SIGKILL', -4321], ['SIGKILL', -4321]]);
    });
  });
}

test('a child that ends in time is not forced, but what it started is still swept', async (t) => {
  await withFakeSystem(t, 'linux', async (terminate, calls) => {
    const child = fakeChild(calls);
    const ended = terminate(child);
    child.emit('close', 0, null);
    assert.equal(await isDone(ended), true);
    t.mock.timers.tick(20000);
    assert.deepEqual(calls, [['SIGTERM', -4321], ['SIGKILL', -4321]]);
  });
});

test('a child without a group of its own gets the signals itself', async (t) => {
  await withFakeSystem(t, 'linux', async (terminate, calls) => {
    const child = fakeChild(calls, { avanevisProcessGroup: false });
    terminate(child);
    t.mock.timers.tick(3000);
    child.emit('close', null, 'SIGKILL');
    assert.deepEqual(calls, [['SIGTERM', 'child'], ['SIGKILL', 'child']]);
  });
});

test('a child that never closes does not hold the caller for more than 15 seconds', async (t) => {
  await withFakeSystem(t, 'linux', async (terminate, calls) => {
    const ended = terminate(fakeChild(calls));
    t.mock.timers.tick(14999);
    assert.equal(await isDone(ended), false);
    t.mock.timers.tick(1);
    assert.equal(await isDone(ended), true);
  });
});

test('a child that has already ended leaves only its group to sweep', async (t) => {
  await withFakeSystem(t, 'linux', async (terminate, calls) => {
    for (const ended of [{ exitCode: 0 }, { signalCode: 'SIGKILL' }]) {
      calls.length = 0;
      await terminate(fakeChild(calls, ended));
      assert.deepEqual(calls, [['SIGKILL', -4321]]);
    }
    calls.length = 0;
    await terminate(null);
    assert.deepEqual(calls, []);
  });
});

test('Windows ends the whole tree with one taskkill and sends no signals', async (t) => {
  await withFakeSystem(t, 'win32', async (terminate, calls) => {
    const child = fakeChild(calls);
    const ended = terminate(child);
    t.mock.timers.tick(3000);
    assert.equal(await isDone(ended), false);
    child.emit('close', 1, null);
    assert.equal(await isDone(ended), true);
    assert.deepEqual(calls, [['taskkill', '/PID', '4321', '/T', '/F']]);

    calls.length = 0;
    await terminate(fakeChild(calls, { exitCode: 0 }));
    assert.deepEqual(calls, []);
  });
});
