#!/usr/bin/env node
/**
 * Run the Python test suite with the interpreter of `.venv`, or else an installed one. A full run uses
 * several processes (pytest-xdist) as the processors and the memory allow, and on macOS so does a named slow file.
 * Arguments go to pytest:
 * `npm run test:python -- tests/python/test_x.py`, `-- -k name`, `-- -n 0` for one process.
 */

const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { interpreters, whyNot } = require('./lib/python-interpreter');

const DEFAULT_TEST_DIR = 'tests/python';

const MAX_WORKERS = 8;
const MEMORY_PER_WORKER = 1.5 * 1024 ** 3;

/** `recorder_process.py` runs a real recorder. Its tests mostly wait, so several at once save much time. */
const STARTS_RECORDERS = /^from recorder_process import /m;
const OTHER_SLOW_FILE = 'test_saved_length.py'; // 19 seconds in one process, 5 in eight.

const OPTIONS_WITH_SEPARATE_VALUE = new Set([
  '-k', '-m', '-p', '-c', '-o', '-r', '-W', '-n',
  '--basetemp', '--capture', '--color', '--confcutdir', '--config-file', '--deselect', '--dist', '--durations',
  '--durations-min', '--ignore', '--ignore-glob', '--import-mode', '--junit-prefix', '--junit-xml', '--junitxml',
  '--log-cli-level', '--log-file', '--log-file-level', '--log-level', '--maxfail', '--maxprocesses',
  '--max-worker-restart', '--numprocesses', '--override-ini', '--pythonwarnings', '--rootdir', '--show-capture',
  '--tb', '--tx', '--verbosity',
]);

/**
 * These choose the processes, or do not work with several of them: a debugger, output that is not captured (`-s`),
 * stopping at the first failure to go on there (`--stepwise`), and watching the files (`-f`).
 * Short options can share one dash: `-vs`, `-xn4`.
 */
const ONE_WAY_OPTIONS = new RegExp([
  '^-[qvxl]*[ndfs]',
  '^--(numprocesses|dist|tx)(=|$)',
  '^--(pdb|trace|looponfail|sw|sw-skip|sw-reset|stepwise|stepwise-skip|stepwise-reset|disable-plugin-autoload)$',
  '^--capture=(no|tee-sys)$',
  '^-pno:xdist$',
].join('|'));
const ONE_WAY_PAIRS = new Set(['-p no:xdist', '--capture no', '--capture tee-sys']);

/** What the caller names to run, and whether the arguments settle the number of processes. */
function readArguments(userArgs) {
  const paths = [];
  let choosesProcesses = false;
  for (let i = 0; i < userArgs.length; i += 1) {
    const arg = userArgs[i];
    if (arg === '--') {
      paths.push(...userArgs.slice(i + 1));
      break;
    }
    if (!arg.startsWith('-')) {
      paths.push(arg);
    } else {
      choosesProcesses ||= ONE_WAY_OPTIONS.test(arg) || ONE_WAY_PAIRS.has(`${arg} ${userArgs[i + 1]}`);
      if (OPTIONS_WITH_SEPARATE_VALUE.has(arg)) i += 1;
    }
  }
  return { paths, choosesProcesses };
}

/** A test file that is much faster in several processes: it starts real recorder processes, or is slow for another reason. */
function isSlowFile(file) {
  return path.basename(file) === OTHER_SLOW_FILE || STARTS_RECORDERS.test(fs.readFileSync(file, 'utf8'));
}

/** Whether a named path is a slow file or a folder with one. `file::test` is not: it is a small part of a file. */
function holdsSlowFile(name) {
  const stat = fs.statSync(name, { throwIfNoEntry: false });
  if (!stat) return false;
  const files = stat.isDirectory()
    ? fs.readdirSync(name, { recursive: true }).map((file) => path.join(name, file))
    : [name];
  return files.some((file) => /^test_.*\.py$/.test(path.basename(file)) && isSlowFile(file));
}

/** Whether the runner may choose several processes: for a full run, and for a named path with a slow file. */
function allowsSeveral(userArgs, { platform = process.platform, addopts = process.env.PYTEST_ADDOPTS ?? '' } = {}) {
  const { paths, choosesProcesses } = readArguments(userArgs);
  // pytest reads PYTEST_ADDOPTS before its arguments, so ours would win over a choice made there.
  if (choosesProcesses || readArguments(addopts.split(/\s+/).filter(Boolean)).choosesProcesses) return false;
  if (paths.length === 0) return true;
  // shortcut: a named path runs in one process on Windows and Linux, until five clean runs in a row were seen there.
  return platform === 'darwin' && paths.some(holdsSlowFile);
}

/**
 * How many processes a run with several uses. `memoryLimit` is that of a container, 0 or huge without one.
 * What the system does not tell counts as small.
 */
function pythonWorkerCount({ processors, totalMemory, memoryLimit }) {
  const memory = Math.min(...[totalMemory, memoryLimit].filter((bytes) => bytes > 0));
  const byMemory = Number.isFinite(memory) ? Math.floor(memory / MEMORY_PER_WORKER) : 1;
  return Math.max(1, Math.min(MAX_WORKERS, Math.floor(processors) || 1, byMemory));
}

/** What pytest gets. `workers` 1 is a run in one process, without pytest-xdist. */
function buildPytestArgs(userArgs, workers, caller) {
  return [
    ...(workers > 1 && allowsSeveral(userArgs, caller)
      // A worker that dies, also one that the time limit of pytest.ini ended, ends the run. A new one would hide it.
      ? ['-n', String(workers), '--dist', 'worksteal', '--max-worker-restart=0']
      : []),
    ...(readArguments(userArgs).paths.length > 0 ? [] : [DEFAULT_TEST_DIR]),
    ...userArgs,
  ];
}

function workersFor(interpreter, userArgs, spawn) {
  if (!allowsSeveral(userArgs) || process.env.PYTEST_DISABLE_PLUGIN_AUTOLOAD) return 1;
  const workers = pythonWorkerCount({
    processors: os.availableParallelism(),
    totalMemory: os.totalmem(),
    memoryLimit: process.constrainedMemory(),
  });
  if (workers > 1 && whyNot(interpreter, 'import xdist', spawn)) {
    const python = [interpreter.command, ...interpreter.args].join(' ');
    console.error(`[test:python] pytest-xdist is missing, so the tests run in one process. To install it: ${python} -m pip install -r requirements-dev.txt`);
    return 1;
  }
  return workers;
}

/** Runs pytest and gives its exit code. `spawn` is only for the tests of this file. */
function main(userArgs, spawn = spawnSync) {
  let lastFailure = null;
  for (const interpreter of interpreters()) {
    lastFailure = whyNot(interpreter, 'import sys', spawn);
    if (lastFailure) continue;

    const { command, args } = interpreter;
    const result = spawn(command, [...args, '-m', 'pytest', ...buildPytestArgs(userArgs, workersFor(interpreter, userArgs, spawn))], {
      stdio: 'inherit',
      shell: false,
    });
    if (!result.error) return result.status ?? 1;
    lastFailure = result.error;
    if (result.error.code !== 'ENOENT') break;
  }
  console.error(`Unable to run Python tests: ${lastFailure.message}`);
  return 1;
}

if (require.main === module) {
  process.exit(main(process.argv.slice(2)));
}

module.exports = { buildPytestArgs, main, pythonWorkerCount };
