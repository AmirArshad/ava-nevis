#!/usr/bin/env node
/**
 * Run the Python test suite with the interpreter of `.venv`, or else an installed one.
 * Arguments go to pytest: `npm run test:python -- tests/python/test_x.py`, `-- -k name`.
 */

const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const DEFAULT_TEST_DIR = 'tests/python';

const OPTIONS_WITH_SEPARATE_VALUE = new Set([
  '-k', '-m', '-p', '-c', '-o', '-r', '-W', '-n',
  '--basetemp', '--capture', '--color', '--confcutdir', '--config-file', '--deselect', '--dist', '--durations',
  '--durations-min', '--ignore', '--ignore-glob', '--import-mode', '--junit-prefix', '--junit-xml', '--junitxml',
  '--log-cli-level', '--log-file', '--log-file-level', '--log-level', '--maxfail', '--maxprocesses',
  '--max-worker-restart', '--numprocesses', '--override-ini', '--pythonwarnings', '--rootdir', '--show-capture',
  '--tb', '--tx', '--verbosity',
]);

/** What pytest gets: the whole suite, unless the caller names a path. */
function buildPytestArgs(userArgs) {
  for (let i = 0; i < userArgs.length; i += 1) {
    if (userArgs[i] === '--' ? i + 1 < userArgs.length : !userArgs[i].startsWith('-')) return [...userArgs];
    if (OPTIONS_WITH_SEPARATE_VALUE.has(userArgs[i])) i += 1;
  }
  return [DEFAULT_TEST_DIR, ...userArgs];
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
function whyNot({ command, args }, code) {
  const probe = spawnSync(command, [...args, '-c', code], { stdio: 'ignore', shell: false });
  if (probe.error) return probe.error;
  return probe.status === 0 ? null : new Error(`${[command, ...args].join(' ')} could not start`);
}

function main(userArgs) {
  let lastFailure = null;
  for (const interpreter of interpreters()) {
    lastFailure = whyNot(interpreter, 'import sys');
    if (lastFailure) continue;

    const { command, args } = interpreter;
    const result = spawnSync(command, [...args, '-m', 'pytest', ...buildPytestArgs(userArgs)], {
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

module.exports = { buildPytestArgs, interpreters };
