#!/usr/bin/env node
/**
 * Run the repository JavaScript test suite via `node --test` with explicit
 * `tests/js` file discovery.
 *
 * Node 24's `node --test` does not accept a bare directory argument (unlike
 * Node 26), and unquoted globs behave differently across POSIX shells and
 * Windows shells. Collecting `tests/js/**\/*.test.js` in Node keeps discovery
 * fast, deterministic, cross-platform, and scoped strictly to `tests/js`
 * (never walking `logs/`, `build/resources/`, `dist/`, or `.venv/`).
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { escapeAnnotation } = require('./github-test-reporter');
const { createProgress, killProcessTree, watchForQuiet } = require('./lib/js-test-watchdog');

const ROOT = path.resolve(__dirname, '..');
const DEFAULT_TEST_DIR = path.join(ROOT, 'tests', 'js');

const MAX_TEST_FILES_AT_ONCE = 4;
const NODE_HEAP_LIMIT_MB = 2048;
const TEST_TIMEOUT_MS = 3 * 60 * 1000;
/** So much longer than one test may take can nothing happen before the run is ended. */
const QUIET_MARGIN_MS = 2 * 60 * 1000;

const FLAGS_WITH_SEPARATE_VALUE = new Set([
  '--test-name-pattern',
  '--test-skip-pattern',
  '--test-reporter',
  '--test-reporter-destination',
  '--test-concurrency',
  '--test-shard',
  '--test-timeout',
  '--test-rerun-failures',
  '--test-isolation',
  '--experimental-test-isolation',
  '--test-global-setup',
  '--test-random-seed',
  '--test-coverage-branches',
  '--test-coverage-functions',
  '--test-coverage-lines',
  '--test-coverage-include',
  '--test-coverage-exclude',
  '-r',
  '--require',
  '--import',
  '-C',
  '--conditions',
  '--env-file',
  '--env-file-if-exists',
]);

/** Loaded into each test process. */
const NO_EXIT = ['--require', path.join(__dirname, 'lib', 'no-exit-in-tests.js')];

const DEFAULT_REPORTER_ARGS = [
  '--test',
  '--test-reporter=spec',
  '--test-reporter-destination=stdout',
  '--test-reporter=./scripts/github-test-reporter.js',
  '--test-reporter-destination=stdout',
];

function collectTestFiles(dirPath, rootDir = ROOT) {
  const results = [];
  if (!fs.existsSync(dirPath)) {
    return results;
  }

  function walk(currentDir) {
    const entries = fs.readdirSync(currentDir, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(currentDir, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath);
      } else if (entry.isFile() && entry.name.endsWith('.test.js')) {
        const relPath = path.relative(rootDir, fullPath).split(path.sep).join('/');
        results.push(relPath);
      }
    }
  }

  walk(dirPath);
  results.sort();
  return results;
}

function buildNodeTestArgs(userArgs = [], { rootDir = ROOT, defaultTestDir = DEFAULT_TEST_DIR } = {}) {
  const expandedArgs = [];
  let hasPositionalTarget = false;
  let expectFlagValue = false;
  let afterDoubleDash = false;

  for (const arg of userArgs) {
    if (expectFlagValue) {
      expandedArgs.push(arg);
      expectFlagValue = false;
      continue;
    }

    if (!afterDoubleDash && arg === '--') {
      afterDoubleDash = true;
      expandedArgs.push(arg);
      continue;
    }

    if (!afterDoubleDash && arg.startsWith('-')) {
      expandedArgs.push(arg);
      if (FLAGS_WITH_SEPARATE_VALUE.has(arg)) {
        expectFlagValue = true;
      }
      continue;
    }

    hasPositionalTarget = true;
    const candidatePath = path.resolve(rootDir, arg);
    let stat = null;
    try {
      stat = fs.statSync(candidatePath);
    } catch {
      stat = null;
    }

    if (stat && stat.isDirectory()) {
      const dirFiles = collectTestFiles(candidatePath, rootDir);
      if (dirFiles.length === 0) {
        throw new Error(`No *.test.js files found under ${arg}`);
      }
      expandedArgs.push(...dirFiles);
    } else {
      expandedArgs.push(arg);
    }
  }

  if (!hasPositionalTarget) {
    const defaultFiles = collectTestFiles(defaultTestDir, rootDir);
    if (defaultFiles.length === 0) {
      throw new Error(`No *.test.js files found under ${defaultTestDir}`);
    }
    expandedArgs.push(...defaultFiles);
  }

  return [...DEFAULT_REPORTER_ARGS, ...expandedArgs];
}

/**
 * How many test files run at once: Node's own choice (one less than the processors), but
 * never more than four. Hosted runners have few processors and stay below that anyway.
 */
function testConcurrencyArgs(userArgs = [], processors = os.availableParallelism()) {
  if (userArgs.some((arg) => /^--test-concurrency(=|$)/.test(arg))) return [];
  return [`--test-concurrency=${Math.max(1, Math.min(MAX_TEST_FILES_AT_ONCE, processors - 1))}`];
}

/** The time limit of one test, and how long nothing may happen (0: no end). A given limit wins, and 0 turns both off. */
function timeLimits(userArgs = []) {
  const at = userArgs.findLastIndex((arg) => /^--test-timeout(=|$)/.test(arg));
  const given = at === -1 ? null : Number(userArgs[at].split('=')[1] ?? userArgs[at + 1]);
  const testTimeoutMs = given ?? TEST_TIMEOUT_MS;
  // A run that watches files or waits for a debugger is quiet for as long as a person thinks.
  const mayWait = userArgs.some((arg) => /^--(watch|inspect)/.test(arg));
  return {
    args: given === null && !mayWait ? [`--test-timeout=${testTimeoutMs}`] : [],
    quietLimitMs: testTimeoutMs > 0 && !mayWait ? testTimeoutMs + QUIET_MARGIN_MS : 0,
  };
}

/** Every Node process of a run, also one that a test starts, fails at the limit instead of filling the memory. */
function buildTestEnv(baseEnv = process.env) {
  const current = baseEnv.NODE_OPTIONS || '';
  if (/--max[-_]old[-_]space[-_]size/.test(current)) return { ...baseEnv };
  return { ...baseEnv, NODE_OPTIONS: `${current} --max-old-space-size=${NODE_HEAP_LIMIT_MB}`.trim() };
}

function signalExitCode(code, signal, platform = process.platform) {
  if (code !== null && code !== undefined) {
    return code;
  }
  if (!signal) {
    return 0;
  }
  if (platform !== 'win32' && os.constants && os.constants.signals && os.constants.signals[signal]) {
    return 128 + os.constants.signals[signal];
  }
  return 1;
}

/** Runs the tests and gives the exit code. `quietLimitMs` is only for the tests of this file. */
function runTests(userArgs, { quietLimitMs = timeLimits(userArgs).quietLimitMs } = {}) {
  const args = [...NO_EXIT, ...testConcurrencyArgs(userArgs), ...timeLimits(userArgs).args, ...buildNodeTestArgs(userArgs)];
  const child = spawn(process.execPath, args, {
    cwd: ROOT,
    env: buildTestEnv(),
    stdio: ['inherit', 'inherit', 'inherit', 'ipc'],
    shell: false,
  });

  process.on('SIGINT', () => {
    if (!process.stdin.isTTY && child.exitCode === null && child.signalCode === null) {
      child.kill('SIGINT');
    }
  });
  for (const signal of ['SIGTERM', 'SIGHUP']) {
    process.on(signal, () => {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill(signal);
      }
    });
  }

  return new Promise((resolve) => {
    let stopped = false;
    child.on('error', (error) => {
      console.error(`[test:js] failed to start node --test: ${error.message}`);
      resolve(1);
    });
    child.on('exit', (code, signal) => {
      if (!stopped) resolve(signalExitCode(code, signal));
    });

    const progress = createProgress(ROOT);
    child.on('message', progress.record);
    if (quietLimitMs > 0) {
      watchForQuiet(child, quietLimitMs, async () => {
        stopped = true;
        const lines = [`No test started or ended for ${quietLimitMs / 1000} seconds, so the run was stopped.`, ...progress.describe()];
        console.error(`\n[test:js] ${lines.join('\n')}`);
        if (process.env.GITHUB_ACTIONS === 'true') {
          console.error(`::error title=JavaScript tests stopped::${escapeAnnotation(lines.join('\n'))}`);
        }
        await killProcessTree(child);
        resolve(1);
      });
    }
  });
}

if (require.main === module) {
  runTests(process.argv.slice(2)).then((code) => process.exit(code));
}

module.exports = {
  DEFAULT_REPORTER_ARGS,
  DEFAULT_TEST_DIR,
  buildNodeTestArgs,
  buildTestEnv,
  collectTestFiles,
  runTests,
  signalExitCode,
  testConcurrencyArgs,
  timeLimits,
};
