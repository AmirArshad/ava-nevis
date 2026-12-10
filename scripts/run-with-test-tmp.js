#!/usr/bin/env node
/**
 * Run a test command with TEMP/TMP/TMPDIR pointed at a fresh per-run sandbox
 * under the OS temp dir, then delete the sandbox when the command exits.
 *
 * Tests create real temp trees (fake recordings, model packs, venv shims) via
 * fs.mkdtempSync(os.tmpdir()) and tempfile.mkdtemp(). Most of them never
 * clean up, and repeated agent/CI iterations used to leave thousands of
 * `avanevis-*` folders (tens of GB) in %TEMP%. Routing every test run through
 * this wrapper makes cleanup structural instead of per-test.
 *
 * Usage: node scripts/run-with-test-tmp.js <command> [args...]
 * Set AVANEVIS_KEEP_TEST_TMP=1 to keep the sandbox for debugging.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const SANDBOX_PREFIX = 'avanevis-test-run-';
const KEEP_SENTINEL = '.avanevis-keep';
const STALE_AGE_MS = 12 * 60 * 60 * 1000;
const RM_OPTIONS = { recursive: true, force: true, maxRetries: 5, retryDelay: 200 };

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

function buildSandboxEnv(baseEnv, sandbox) {
  const env = {};
  for (const [key, value] of Object.entries(baseEnv || {})) {
    // Strip mixed-case Windows temp aliases (Temp, Tmp, TmpDir) so they cannot
    // shadow TEMP/TMP/TMPDIR in libuv's environment block.
    if (/^(temp|tmp|tmpdir)$/i.test(key)) {
      continue;
    }
    env[key] = value;
  }
  env.TEMP = sandbox;
  env.TMP = sandbox;
  env.TMPDIR = sandbox;
  return env;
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

// Sweep sandboxes left by runs that were killed before they could clean up.
function sweepStaleSandboxes(baseTmp, { now = Date.now(), checkPidAlive = isPidAlive } = {}) {
  let entries;
  try {
    entries = fs.readdirSync(baseTmp, { withFileTypes: true });
  } catch {
    return;
  }

  for (const entry of entries) {
    if (entry.isSymbolicLink() || !entry.isDirectory() || !entry.name.startsWith(SANDBOX_PREFIX)) {
      continue;
    }
    const fullPath = path.join(baseTmp, entry.name);
    const pid = Number.parseInt(entry.name.slice(SANDBOX_PREFIX.length).split('-')[0], 10);
    try {
      const stat = fs.lstatSync(fullPath);
      if (stat.isSymbolicLink() || !stat.isDirectory()) {
        continue;
      }
      if (fs.existsSync(path.join(fullPath, KEEP_SENTINEL))) {
        continue;
      }
      const ageMs = now - stat.mtimeMs;
      if (Number.isInteger(pid) && pid > 0 && checkPidAlive(pid) && ageMs < STALE_AGE_MS) {
        continue;
      }
      fs.rmSync(fullPath, RM_OPTIONS);
    } catch {
      // Best effort: a locked leftover is retried on the next run.
    }
  }
}

function removeSandbox(sandbox, { keep = process.env.AVANEVIS_KEEP_TEST_TMP === '1' } = {}) {
  if (keep) {
    try {
      fs.writeFileSync(path.join(sandbox, KEEP_SENTINEL), '');
    } catch {
      // Best effort.
    }
    console.error(`[test-tmp] AVANEVIS_KEEP_TEST_TMP=1: kept ${sandbox}`);
    return;
  }
  try {
    fs.rmSync(sandbox, RM_OPTIONS);
  } catch (error) {
    console.error(`[test-tmp] could not remove ${sandbox} (${error.code || error.message}); the next run will sweep it`);
  }
}

function main() {
  const [command, ...args] = process.argv.slice(2);
  if (!command) {
    console.error('Usage: node scripts/run-with-test-tmp.js <command> [args...]');
    process.exit(2);
  }

  const baseTmp = os.tmpdir();
  sweepStaleSandboxes(baseTmp);

  const sandbox = fs.mkdtempSync(path.join(baseTmp, `${SANDBOX_PREFIX}${process.pid}-`));
  const env = buildSandboxEnv(process.env, sandbox);

  // `node` resolves to the same runtime that launched this wrapper.
  const resolved = command === 'node' ? process.execPath : command;
  const child = spawn(resolved, args, { env, stdio: 'inherit', shell: false });

  // Stay alive until the child exits so the sandbox is always removed.
  // In a TTY, Ctrl+C reaches the child through the foreground process group;
  // in non-TTY harnesses (or direct kill -INT), forward SIGINT to the child.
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

  child.on('error', (error) => {
    console.error(`[test-tmp] failed to start ${command}: ${error.message}`);
    removeSandbox(sandbox);
    process.exit(1);
  });

  child.on('exit', (code, signal) => {
    removeSandbox(sandbox);
    process.exit(signalExitCode(code, signal));
  });
}

if (require.main === module) {
  main();
}

module.exports = {
  KEEP_SENTINEL,
  SANDBOX_PREFIX,
  buildSandboxEnv,
  isPidAlive,
  removeSandbox,
  signalExitCode,
  sweepStaleSandboxes,
};
