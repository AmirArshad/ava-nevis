const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const {
  DEFAULT_REPORTER_ARGS,
  buildNodeTestArgs,
  buildTestEnv,
  collectTestFiles,
  testConcurrencyArgs,
} = require('../../scripts/run-js-tests');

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
