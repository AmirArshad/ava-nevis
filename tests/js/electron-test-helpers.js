'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { pythonCommand } = require('./python-command');

// Not 1: a Python that breaks while it starts also ends with 1, and that is no sandbox.
const IN_SANDBOX = 77;

let cachedMacSandboxState = null;

function defaultMacSandboxProbe() {
  // Use macOS's standard libSystem sandbox_check(getpid(), NULL, 0) to detect
  // whether this process is executing inside a Seatbelt sandbox (e.g., Codex,
  // Claude Code, Antigravity, Cursor). Chromium/Electron aborts with SIGTRAP
  // inside restricted Seatbelt sandboxes, which triggers modal macOS
  // "Electron quit unexpectedly." CrashReporter popups.
  const [python, ...args] = pythonCommand();
  const code = `import ctypes, os; raise SystemExit(${IN_SANDBOX} if ctypes.CDLL("/usr/lib/libSystem.B.dylib").sandbox_check(os.getpid(), None, 0) > 0 else 0)`;
  return spawnSync(python, [...args, '-c', code], { stdio: 'ignore', timeout: 3000 }).status === IN_SANDBOX;
}

function isSandboxedMacOS({
  platform = process.platform,
  env = process.env,
  probe = null,
} = {}) {
  if (platform !== 'darwin') {
    return false;
  }
  if (env && env.AVANEVIS_ALLOW_SANDBOXED_ELECTRON === '1') {
    return false;
  }
  if (typeof probe === 'function') {
    return Boolean(probe());
  }
  if (cachedMacSandboxState === null) {
    cachedMacSandboxState = defaultMacSandboxProbe();
  }
  return cachedMacSandboxState;
}

function assertElectronCanLaunch(options = {}) {
  if (isSandboxedMacOS(options)) {
    throw new Error(
      'Electron GUI tests cannot launch inside a restricted macOS sandbox '
      + '(spawning Electron aborts Chromium and triggers macOS CrashReporter popups). '
      + 'Re-run this test command outside the sandbox.',
    );
  }
}

function buildElectronTestEnv(baseEnv = process.env, { platform = process.platform } = {}) {
  const env = {};
  for (const [key, value] of Object.entries(baseEnv || {})) {
    if (key.toUpperCase() === 'ELECTRON_RUN_AS_NODE') {
      continue;
    }
    env[key] = value;
  }
  if (platform === 'linux') {
    env.ELECTRON_DISABLE_SANDBOX = '1';
  }
  return env;
}

function createElectronTestLaunch(
  fixturePath,
  {
    prefix = 'avanevis-electron-test-',
    userDataDir = null,
    extraArgs = [],
    env = process.env,
    platform = process.platform,
    probe = null,
  } = {},
) {
  assertElectronCanLaunch({ platform, env, probe });

  const electronBinary = require('electron');
  const ownsUserDataDir = !userDataDir;
  const resolvedUserDataDir = userDataDir || fs.mkdtempSync(path.join(os.tmpdir(), prefix));

  const args = [
    '--disable-crash-reporter',
    '--disable-breakpad',
    fixturePath,
    `--user-data-dir=${resolvedUserDataDir}`,
    ...extraArgs,
  ];
  if (platform === 'linux') {
    args.unshift(
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-dev-shm-usage',
      '--disable-gpu',
    );
  }

  const cleanup = () => {
    if (!ownsUserDataDir) return;
    try {
      fs.rmSync(resolvedUserDataDir, { recursive: true, force: true });
    } catch (_err) {
      // Best-effort cleanup; run-with-test-tmp also sweeps temp sandboxes.
    }
  };

  return {
    electronBinary,
    args,
    env: buildElectronTestEnv(env, { platform }),
    userDataDir: resolvedUserDataDir,
    cleanup,
  };
}

module.exports = {
  assertElectronCanLaunch,
  buildElectronTestEnv,
  createElectronTestLaunch,
  isSandboxedMacOS,
};
