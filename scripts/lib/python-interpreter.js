'use strict';

const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..', '..');

/** The Python of `.venv`, or else the installed ones, in the order to try them. */
function interpreters(platform = process.platform, exists = fs.existsSync, root = ROOT) {
  const venv = platform === 'win32'
    ? path.join(root, '.venv', 'Scripts', 'python.exe')
    : path.join(root, '.venv', 'bin', 'python');
  return [
    ...(exists(venv) ? [{ command: venv, args: [] }] : []),
    ...(platform === 'win32'
      ? [{ command: 'py', args: ['-3.14'] }]
      : [{ command: 'python3.14', args: [] }, { command: 'python3', args: [] }]),
    { command: 'python', args: [] },
  ];
}

/** Null when it runs, or else why it does not. */
function whyNot({ command, args }, code, spawn = spawnSync) {
  const probe = spawn(command, [...args, '-c', code], { stdio: 'ignore', shell: false });
  if (probe.error) return probe.error;
  return probe.status === 0 ? null : new Error(`${[command, ...args].join(' ')} could not start`);
}

/** Runs a script with the first interpreter that starts, and gives its exit code. */
function runPythonScript(script, scriptArgs = [], spawn = spawnSync) {
  let problem;
  for (const interpreter of interpreters()) {
    problem = whyNot(interpreter, 'import sys', spawn);
    if (problem) continue;
    const result = spawn(interpreter.command, [...interpreter.args, script, ...scriptArgs], { cwd: ROOT, stdio: 'inherit', shell: false });
    if (result.error) console.error(result.error.message);
    return result.error ? 1 : result.status ?? 1;
  }
  console.error(`No usable Python was found for ${path.basename(script)}: ${problem.message}`);
  return 1;
}

module.exports = { interpreters, runPythonScript, whyNot };
