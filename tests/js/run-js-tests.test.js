const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  DEFAULT_REPORTER_ARGS,
  buildNodeTestArgs,
  collectTestFiles,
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
