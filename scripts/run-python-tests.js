#!/usr/bin/env node
/**
 * Run the Python test suite with the interpreter of `.venv`, or else an installed one. A full run uses
 * several processes (pytest-xdist) as the processors and the memory allow. Arguments go to pytest:
 * `npm run test:python -- tests/python/test_x.py`, `-- -k name`, `-- -n 0` for one process.
 */

const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const DEFAULT_TEST_DIR = 'tests/python';

const MAX_WORKERS = 8;
const MEMORY_PER_WORKER = 1.5 * 1024 ** 3;

const OPTIONS_WITH_SEPARATE_VALUE = new Set([
  '-k', '-m', '-p', '-c', '-o', '-r', '-W', '-n',
  '--basetemp', '--capture', '--color', '--confcutdir', '--config-file', '--deselect', '--dist', '--durations',
  '--durations-min', '--ignore', '--ignore-glob', '--import-mode', '--junit-prefix', '--junit-xml', '--junitxml',
  '--log-cli-level', '--log-file', '--log-file-level', '--log-level', '--maxfail', '--maxprocesses',
  '--max-worker-restart', '--numprocesses', '--override-ini', '--pythonwarnings', '--rootdir', '--show-capture',
  '--tb', '--tx', '--verbosity',
]);

/** These choose the processes, or do not work with several of them. */
const ONE_WAY_OPTIONS = /^(-n|--(numprocesses|dist)(=|$)|--(pdb|trace|disable-plugin-autoload)$|-pno:xdist$)/;

/** Whether the caller names what to run, and whether the arguments settle the number of processes. */
function readArguments(userArgs) {
  let namesPath = false;
  let choosesProcesses = false;
  for (let i = 0; i < userArgs.length; i += 1) {
    const arg = userArgs[i];
    if (arg === '--') {
      namesPath ||= i + 1 < userArgs.length;
      break;
    }
    if (!arg.startsWith('-')) {
      namesPath = true;
    } else {
      choosesProcesses ||= ONE_WAY_OPTIONS.test(arg) || (arg === '-p' && userArgs[i + 1] === 'no:xdist');
      if (OPTIONS_WITH_SEPARATE_VALUE.has(arg)) i += 1;
    }
  }
  return { namesPath, choosesProcesses };
}

/**
 * How many processes a full run uses. `memoryLimit` is that of a container, 0 or huge without one.
 * What the system does not tell counts as small.
 */
function pythonWorkerCount({ processors, totalMemory, memoryLimit }) {
  const memory = Math.min(...[totalMemory, memoryLimit].filter((bytes) => bytes > 0));
  const byMemory = Number.isFinite(memory) ? Math.floor(memory / MEMORY_PER_WORKER) : 1;
  return Math.max(1, Math.min(MAX_WORKERS, Math.floor(processors) || 1, byMemory));
}

/** What pytest gets. `workers` 1 is a run in one process, without pytest-xdist. */
function buildPytestArgs(userArgs, workers) {
  const { namesPath, choosesProcesses } = readArguments(userArgs);
  return [
    ...(workers > 1 && !namesPath && !choosesProcesses
      // A worker that dies, also one that the time limit of pytest.ini ended, ends the run. A new one would hide it.
      ? ['-n', String(workers), '--dist', 'worksteal', '--max-worker-restart=0']
      : []),
    ...(namesPath ? [] : [DEFAULT_TEST_DIR]),
    ...userArgs,
  ];
}

function interpreters(platform = process.platform, exists = fs.existsSync) {
  const venv = platform === 'win32'
    ? path.join(ROOT, '.venv', 'Scripts', 'python.exe')
    : path.join(ROOT, '.venv', 'bin', 'python');
  return [
    ...(exists(venv) ? [{ command: venv, args: [] }] : []),
    ...(platform === 'win32'
      ? [{ command: 'py', args: ['-3.14'] }]
      : [{ command: 'python3.14', args: [] }, { command: 'python3', args: [] }]),
    { command: 'python', args: [] },
  ];
}

/** Null when it runs, or else why it does not. */
function whyNot({ command, args }, code, spawn) {
  const probe = spawn(command, [...args, '-c', code], { stdio: 'ignore', shell: false });
  if (probe.error) return probe.error;
  return probe.status === 0 ? null : new Error(`${[command, ...args].join(' ')} could not start`);
}

function workersFor(interpreter, userArgs, spawn) {
  const { namesPath, choosesProcesses } = readArguments(userArgs);
  if (namesPath || choosesProcesses || process.env.PYTEST_DISABLE_PLUGIN_AUTOLOAD) return 1;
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

module.exports = { buildPytestArgs, interpreters, main, pythonWorkerCount };
