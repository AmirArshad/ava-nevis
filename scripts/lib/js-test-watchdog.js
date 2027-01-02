'use strict';

/**
 * Ends a JavaScript test run in which nothing happens any more. `--test-timeout` ends a test that waits
 * too long, but not its file: a timer, a socket or a child process that is still open keeps the file, and
 * so the run, alive. A test that blocks its process does not see that limit at all.
 */

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { terminateProcessBestEffort } = require('../../build/shared/process-termination');

const CHECKS_PER_LIMIT = 10;

/** One name for a file: Node gives the path as typed for the file, and without links for its tests. */
function realPath(file) {
  try {
    return fs.realpathSync.native(file);
  } catch {
    return file;
  }
}

/** Which files and tests are open, from the messages of github-test-reporter.js. */
function createProgress(rootDir) {
  const openFiles = new Map();
  const failed = [];
  const show = (file) => path.relative(realPath(rootDir), file).split(path.sep).join('/');

  function record({ type, file: givenFile, name, nesting, line, column, failed: hasFailed }) {
    if (!givenFile) return;
    const file = realPath(path.resolve(rootDir, givenFile));
    const isFile = nesting === 0 && realPath(path.resolve(rootDir, name)) === file;
    const openTests = openFiles.get(file) || new Map();
    const key = `${nesting}:${line}:${column}:${name}`;
    if (type === 'test:dequeue') {
      openFiles.set(file, openTests);
      if (!isFile) openTests.set(key, name);
    } else if (type === 'test:complete') {
      openTests.delete(key);
      if (isFile) openFiles.delete(file);
      // A file fails with its tests. Without a failed test it did not load or ended badly.
      if (hasFailed && !(isFile && failed.some((line) => line.startsWith(`${show(file)}: `)))) {
        failed.push(isFile ? `${show(file)} (the file itself)` : `${show(file)}: ${name}`);
      }
    }
  }

  function describe() {
    const lines = [...openFiles].flatMap(([file, openTests]) => (openTests.size
      ? [...openTests.values()].map((name) => `  still running: ${show(file)}: ${name}`)
      : [`  still open: ${show(file)} (no test of it runs, but a timer, socket or child process may be left)`]));
    return [...lines, ...failed.map((name) => `  failed before that: ${name}`)];
  }

  return { record, describe };
}

/** Lines of `pid parent` from Linux itself, for a system without `ps`. The name in brackets can hold spaces and brackets. */
function readProcTable(procDir = '/proc') {
  return fs.readdirSync(procDir).filter((name) => /^\d+$/.test(name)).map((pid) => {
    try {
      const stat = fs.readFileSync(path.join(procDir, pid, 'stat'), 'utf8');
      return `${pid} ${stat.slice(stat.lastIndexOf(')') + 1).trim().split(/\s+/)[1]}`;
    } catch {
      return ''; // It has ended.
    }
  }).join('\n');
}

function processTable() {
  try {
    return execFileSync('ps', ['-A', '-o', 'pid=,ppid='], { encoding: 'utf8', timeout: 10_000, stdio: ['ignore', 'pipe', 'ignore'] });
  } catch (error) {
    if (process.platform === 'linux') return readProcTable();
    throw error;
  }
}

/** The process and everything below it, from the lines of `ps`. A child in a process group of its own is in it too. */
function listProcessTree(rootPid, table) {
  const children = new Map();
  for (const line of table.split('\n')) {
    const [pid, parent] = line.trim().split(/\s+/).map(Number);
    if (pid > 0) children.set(parent, [...(children.get(parent) || []), pid]);
  }
  const tree = new Set([rootPid]);
  for (const pid of tree) (children.get(pid) || []).forEach((child) => tree.add(child));
  return [...tree];
}

async function killProcessTree(child) {
  if (process.platform === 'win32') {
    await terminateProcessBestEffort(child);
    return;
  }
  let pids = [child.pid];
  try {
    pids = listProcessTree(child.pid, processTable());
  } catch (error) {
    console.error(`[test:js] the running programs cannot be listed, so those that a test started may stay: ${error.message}`);
  }
  for (const pid of pids) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // It has ended already.
    }
  }
}

/**
 * Calls `onQuiet` once when no message came for `limitMs`. It counts checks and not the clock, so a
 * computer that slept is not taken for a run that hangs.
 */
function watchForQuiet(child, limitMs, onQuiet) {
  let checksLeft = CHECKS_PER_LIMIT;
  const timer = setInterval(() => {
    checksLeft -= 1;
    if (checksLeft > 0) return;
    clearInterval(timer);
    onQuiet();
  }, limitMs / CHECKS_PER_LIMIT);
  child.on('message', () => {
    checksLeft = CHECKS_PER_LIMIT;
    timer.refresh();
  });
  child.once('exit', () => clearInterval(timer));
}

module.exports = { createProgress, killProcessTree, listProcessTree, readProcTable, watchForQuiet };
