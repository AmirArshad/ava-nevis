const test = require('node:test');
const { describe } = test;
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile, execFileSync } = require('node:child_process');
const { EventEmitter } = require('node:events');
const { pathToFileURL } = require('node:url');

const {
  DEFAULT_REPORTER_ARGS,
  buildNodeTestArgs,
  buildTestEnv,
  collectTestFiles,
  testConcurrencyArgs,
  timeLimits,
} = require('../../scripts/run-js-tests');
const { listProcessTree, readProcTable, watchForQuiet } = require('../../scripts/lib/js-test-watchdog');
const { isPidAlive } = require('../../scripts/run-with-test-tmp');

test('collectTestFiles discovers tests/js files deterministically and ignores logs/', () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-run-js-tests-'));
  try {
    const testsDir = path.join(tempRoot, 'tests', 'js');
    const nestedDir = path.join(testsDir, 'nested');
    const logsDir = path.join(tempRoot, 'logs', 'h9-live');
    fs.mkdirSync(nestedDir, { recursive: true });
    fs.mkdirSync(logsDir, { recursive: true });

    fs.writeFileSync(path.join(testsDir, 'b.test.js'), '');
    fs.writeFileSync(path.join(testsDir, 'a.test.js'), '');
    fs.writeFileSync(path.join(testsDir, 'helper.js'), '');
    fs.writeFileSync(path.join(nestedDir, 'c.test.js'), '');
    fs.writeFileSync(path.join(logsDir, 'native-test.mjs'), '');
    fs.writeFileSync(path.join(logsDir, 'stray.test.js'), '');

    const files = collectTestFiles(testsDir, tempRoot);
    assert.deepEqual(files, [
      'tests/js/a.test.js',
      'tests/js/b.test.js',
      'tests/js/nested/c.test.js',
    ]);
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('buildNodeTestArgs expands directory arguments and preserves flags for Node 24 compatibility', () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-run-js-tests-args-'));
  try {
    const testsDir = path.join(tempRoot, 'tests', 'js');
    fs.mkdirSync(testsDir, { recursive: true });
    fs.writeFileSync(path.join(testsDir, 'alpha.test.js'), '');
    fs.writeFileSync(path.join(testsDir, 'beta.test.js'), '');

    const defaultArgs = buildNodeTestArgs([], { rootDir: tempRoot, defaultTestDir: testsDir });
    assert.deepEqual(defaultArgs, [
      ...DEFAULT_REPORTER_ARGS,
      'tests/js/alpha.test.js',
      'tests/js/beta.test.js',
    ]);

    const flagOnlyArgs = buildNodeTestArgs(['--test-name-pattern', 'alpha'], {
      rootDir: tempRoot,
      defaultTestDir: testsDir,
    });
    assert.deepEqual(flagOnlyArgs, [
      ...DEFAULT_REPORTER_ARGS,
      '--test-name-pattern',
      'alpha',
      'tests/js/alpha.test.js',
      'tests/js/beta.test.js',
    ]);

    const explicitFileArgs = buildNodeTestArgs(['tests/js/alpha.test.js'], {
      rootDir: tempRoot,
      defaultTestDir: testsDir,
    });
    assert.deepEqual(explicitFileArgs, [
      ...DEFAULT_REPORTER_ARGS,
      'tests/js/alpha.test.js',
    ]);

    const dirArg = buildNodeTestArgs(['tests/js'], {
      rootDir: tempRoot,
      defaultTestDir: testsDir,
    });
    assert.deepEqual(dirArg, [
      ...DEFAULT_REPORTER_ARGS,
      'tests/js/alpha.test.js',
      'tests/js/beta.test.js',
    ]);

    // Value-taking flags like --test-isolation and -r must not be mistaken for positional targets.
    const isolationArgs = buildNodeTestArgs(['--test-isolation', 'none', '-r', './setup.js'], {
      rootDir: tempRoot,
      defaultTestDir: testsDir,
    });
    assert.deepEqual(isolationArgs, [
      ...DEFAULT_REPORTER_ARGS,
      '--test-isolation',
      'none',
      '-r',
      './setup.js',
      'tests/js/alpha.test.js',
      'tests/js/beta.test.js',
    ]);

    // End-of-options '--' treats subsequent arguments (even '-' prefixed) as positional targets.
    const doubleDashArgs = buildNodeTestArgs(['--', '-weird.test.js'], {
      rootDir: tempRoot,
      defaultTestDir: testsDir,
    });
    assert.deepEqual(doubleDashArgs, [
      ...DEFAULT_REPORTER_ARGS,
      '--',
      '-weird.test.js',
    ]);
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('at most four test files run at once, and a given number wins', () => {
  assert.deepEqual(testConcurrencyArgs([], 16), ['--test-concurrency=4']);
  assert.deepEqual(testConcurrencyArgs([], 4), ['--test-concurrency=3']);
  assert.deepEqual(testConcurrencyArgs([], 1), ['--test-concurrency=1']);
  assert.deepEqual(testConcurrencyArgs(['--test-concurrency', '8'], 16), []);
  assert.deepEqual(testConcurrencyArgs(['--test-concurrency=8'], 16), []);
});

test('a Node process that a test starts has the memory limit too', () => {
  const readLimit = 'process.stdout.write(String(require("node:v8").getHeapStatistics().heap_size_limit))';
  const heapLimitMb = (env) => Number(execFileSync(process.execPath, ['-e', readLimit], { env })) / 1024 / 1024;
  const { NODE_OPTIONS: _ignored, ...plain } = process.env;

  const limited = heapLimitMb(buildTestEnv(plain));
  assert.ok(limited >= 2048 && limited < 2400, `${limited} MB`);
  assert.equal(buildTestEnv({ NODE_OPTIONS: '--no-warnings' }).NODE_OPTIONS, '--no-warnings --max-old-space-size=2048');
  assert.equal(buildTestEnv({ NODE_OPTIONS: '--max-old-space-size=512' }).NODE_OPTIONS, '--max-old-space-size=512');
});

test('one test has a time limit, and a run may be quiet for longer than that', () => {
  assert.deepEqual(timeLimits([]), { args: ['--test-timeout=180000'], quietLimitMs: 300_000 });
  assert.deepEqual(timeLimits(['--test-timeout=600000']), { args: [], quietLimitMs: 720_000 });
  assert.deepEqual(timeLimits(['--test-timeout', '600000']), { args: [], quietLimitMs: 720_000 });
  assert.deepEqual(timeLimits(['--test-timeout=0']), { args: [], quietLimitMs: 0 });
  assert.deepEqual(timeLimits(['--watch']), { args: [], quietLimitMs: 0 });
  assert.deepEqual(timeLimits(['--inspect-brk']), { args: [], quietLimitMs: 0 });
});

/** The real runner on test files made here, with a short limit for a quiet run. */
async function runOnFiles(t, files, { quietLimitMs, args = [], extraEnv = {} }) {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-run-js-tests-hang-'));
  t.after(() => fs.rmSync(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const paths = Object.entries(files).map(([name, source]) => {
    fs.writeFileSync(path.join(folder, name), `const test = require('node:test');\n${source}`);
    return path.join(folder, name);
  });
  const start = 'const [limit, ...args] = JSON.parse(process.argv[1]);'
    + `require(${JSON.stringify(require.resolve('../../scripts/run-js-tests'))})`
    + '.runTests(args, { quietLimitMs: limit }).then((code) => process.exit(code));';
  // Without these the inner run believes that it is a file of this run, or marks its failures on the pull request.
  const { NODE_TEST_CONTEXT: _context, GITHUB_ACTIONS: _actions, ...env } = process.env;
  return new Promise((resolve) => {
    execFile(process.execPath, ['-e', start, JSON.stringify([quietLimitMs, ...args, ...paths])], {
      env: { ...env, ...extraEnv, TEST_FOLDER: folder }, encoding: 'utf8', timeout: 90_000,
    }, (error, stdout, stderr) => resolve({ status: error ? error.code : 0, folder, output: stdout + stderr }));
  });
}

// These mostly wait, so they run side by side.
describe('a run with a hung or a slow test', { concurrency: true }, () => {
  test('a test that waits for ever fails with its name, and the run goes on', async (t) => {
    const { status, output } = await runOnFiles(t, {
      'a.test.js': "test('waits for ever', () => new Promise(() => {}));\ntest('keeps it alive', () => new Promise((r) => { setTimeout(r, 1500); }));",
      'b.test.js': "test('comes after', () => {});",
    }, { quietLimitMs: 60_000, args: ['--test-timeout=1000'] });
    assert.equal(status, 1, output);
    assert.match(output, /✖ waits for ever/);
    assert.match(output, /✔ comes after/);
  });

  test('process.exit in a test file fails the run, also when the error is caught', async (t) => {
    const { status, output } = await runOnFiles(t, {
      'a.test.js': "test('leaves early', () => { process.exit(0); });\ntest('comes after', () => {});",
      'b.test.js': "test('catches it', () => { try { process.exit(0); } catch {} });",
    }, { quietLimitMs: 60_000 });
    assert.equal(status, 1, output);
    assert.match(output, /✖ leaves early/);
    assert.match(output, /process\.exit\(0\) was called in a test process/);
    assert.match(output, /✔ comes after/);
    assert.match(output, /✖ .*b\.test\.js/);
  });

  test('a required test that skips itself, fails or does not exist ends the run with an error', async (t) => {
    const run = (names, source) => runOnFiles(t, { 'a.test.js': source }, {
      quietLimitMs: 60_000,
      args: [`--test-reporter=${pathToFileURL(require.resolve('../../scripts/required-tests-reporter'))}`, '--test-reporter-destination=stdout'],
      extraEnv: { AVANEVIS_REQUIRED_TESTS: names },
    });
    const missing = (output) => [...output.matchAll(/^::error title=Required test did not pass::(.*)$/gm)].map((match) => match[1]);
    const both = 'first one\nsecond one\n';
    const passes = "test('first one', () => {});";
    const [good, ...bad] = await Promise.all([
      run(both, `${passes} test('second one', () => {}); test('another one', (t) => t.skip());`),
      run(both, `${passes} test('second one', (t) => { t.skip('no Python'); });`),
      run(both, `${passes} test('second one', (t) => { t.skip(); });`),
      run(both, `${passes} test('second one', { skip: 'no Python' }, () => {});`),
      run(both, `${passes} test('second one', { todo: true }, () => {});`),
      run(both, `${passes} test('second one', () => { throw new Error('broken'); });`),
      run(both, `${passes} test('second one, with a new name', () => {});`),
    ]);
    assert.equal(good.status, 0, good.output);
    assert.deepEqual(missing(good.output), []);
    for (const { status, output } of bad) {
      assert.equal(status, 1, output);
      assert.deepEqual(missing(output), ['second one'], output);
    }
    const noNames = await run('', passes);
    assert.notEqual(noNames.status, 0, noNames.output);
  });

  test('process.exit in a worker thread ends the thread as in the app', async (t) => {
    const { status, output } = await runOnFiles(t, {
      'a.test.js': `test('waits for the thread', async () => {
        const worker = new (require('node:worker_threads').Worker)('process.exit(3)', { eval: true });
        const code = await new Promise((resolve, reject) => { worker.once('exit', resolve); worker.once('error', reject); });
        require('node:assert').equal(code, 3);
      });`,
    }, { quietLimitMs: 60_000 });
    assert.equal(status, 0, output);
  });

  test('a run that a file keeps open ends, names the file and leaves no program behind', async (t) => {
    const { status, output, folder } = await runOnFiles(t, {
      'a.test.js': `
        const { spawn } = require('node:child_process');
        test('starts a program', () => {
          // Its own process group, as the app gives its helpers.
          const program = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 120000)'], { stdio: 'ignore', detached: process.platform !== 'win32' });
          require('node:fs').writeFileSync(require('node:path').join(process.env.TEST_FOLDER, 'pid'), String(program.pid));
        });`,
      'b.test.js': "setInterval(() => {}, 1000);\ntest('hangs', () => new Promise(() => {}));",
      'c.test.js': "test('is wrong', () => { throw new Error('no'); });",
      'd.test.js': "throw new Error('does not load');",
    }, { quietLimitMs: 6000, args: ['--test-concurrency=4', '--test-timeout=0'] });
    assert.equal(status, 1, output);
    assert.match(output, /No test started or ended for 6 seconds/);
    assert.match(output, /still open: .*a\.test\.js/);
    assert.match(output, /still running: .*b\.test\.js: hangs/);
    assert.match(output, /failed before that: .*c\.test\.js: is wrong/);
    assert.doesNotMatch(output, /still \w+: .*c\.test\.js/);
    assert.doesNotMatch(output, /c\.test\.js \(the file itself\)/);
    assert.match(output, /failed before that: .*d\.test\.js \(the file itself\)/);

    const pid = Number(fs.readFileSync(path.join(folder, 'pid'), 'utf8'));
    for (let tries = 0; tries < 50 && isPidAlive(pid); tries += 1) await new Promise((resolve) => { setTimeout(resolve, 100); });
    assert.equal(isPidAlive(pid), false);
  });

  test('a slow run that prints nothing for longer than the limit is not stopped while its tests end', async (t) => {
    // The one test of a takes longer than the limit, and the results of b are held back until a has ended.
    const wait = (ms) => `() => new Promise((r) => { setTimeout(r, ${ms}); })`;
    const { status, output } = await runOnFiles(t, {
      'a.test.js': `test('long', ${wait(4500)});`,
      'b.test.js': `for (let i = 0; i < 10; i += 1) test('short ' + i, ${wait(500)});`,
    }, { quietLimitMs: 3000, args: ['--test-concurrency=2'] });
    assert.equal(status, 0, output);
    assert.match(output, /pass 11/);
  });
});

test('the process tree has the children of children, and nothing else', () => {
  assert.deepEqual(listProcessTree(10, '    1     0\n   10     1\n   11    10\n   12    11\n   20     1\n   21    20\n'), [10, 11, 12]);
  assert.deepEqual(listProcessTree(10, ''), [10]);
});

test('without ps the tree comes from the process folder of Linux', (t) => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-run-js-tests-proc-'));
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  for (const [pid, stat] of [['10', '10 (node) S 1 10'], ['11', '11 (a) b (c)) S 10 11'], ['12', '12 (x) R 11 1'], ['20', '20 (y) S 1 1']]) {
    fs.mkdirSync(path.join(folder, pid));
    fs.writeFileSync(path.join(folder, pid, 'stat'), stat);
  }
  fs.mkdirSync(path.join(folder, '30')); // Ended in the meantime.
  fs.mkdirSync(path.join(folder, 'self'));
  assert.deepEqual(listProcessTree(10, readProcTable(folder)), [10, 11, 12]);
});

test('a message starts the whole quiet time again', async () => {
  const child = new EventEmitter();
  let messageAt;
  setTimeout(() => {
    messageAt = performance.now();
    child.emit('message');
  }, 80);
  await new Promise((resolve) => { watchForQuiet(child, 1000, resolve); });
  assert.ok(performance.now() - messageAt > 990);
});
