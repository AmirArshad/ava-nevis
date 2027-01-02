'use strict';

/**
 * Finds and ends a llama-server that outlived a crash of the app. Each start writes a small
 * record. The next start of the app ends that process only when its process number, its start
 * time and its program all match, because the number may belong to another program by then.
 * Whatever does not match is left alone. When the check or the end fails, it is tried again before
 * the next server starts, or at the next start of the app.
 * shortcut: a second failure in one session loses the record to the new server. Keep a list of
 * records when that is seen on a real PC.
 */

const { execFile } = require('child_process');

/** ps gives whole seconds, and Linux derives the time from the boot time. */
const START_TOLERANCE_MS = 3000;
// PowerShell alone can take more than 10 seconds to start on a busy Windows computer. Too short a limit fails the first
// transcription after a crash; a longer one only waits when it is that slow.
const COMMAND_TIMEOUT_MS = 30 * 1000;

function runCommand(file, args, env = process.env) {
  return new Promise((resolve, reject) => {
    execFile(file, args, { encoding: 'utf8', timeout: COMMAND_TIMEOUT_MS, windowsHide: true, env }, (error, stdout) => {
      if (error) reject(error);
      else resolve(String(stdout));
    });
  });
}

/** `Tue Dec 22 10:11:12 2026 /path/of/the/program`, in UTC. */
function parsePsLine(text) {
  const match = /^\s*(\w{3} \w{3} +\d{1,2} \d{2}:\d{2}:\d{2} \d{4})\s+(\S.*?)\s*$/.exec(text);
  const startedAtMs = match ? Date.parse(`${match[1]} UTC`) : NaN;
  return Number.isFinite(startedAtMs) ? { startedAtMs, image: match[2], commandLine: '' } : null;
}

function windowsProcessScript(pid) {
  return `[Console]::OutputEncoding = [Text.Encoding]::UTF8; $p = Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}'; `
    + 'if ($p) { @{ startedAtMs = ([DateTimeOffset]$p.CreationDate).ToUnixTimeMilliseconds(); image = $p.ExecutablePath; commandLine = $p.CommandLine } | ConvertTo-Json -Compress }';
}

/** The start time and the program of a process, or null when there is none. Rejects when that cannot be read. */
async function inspectProcess(pid, { platform = process.platform, run = runCommand, fs = require('fs') } = {}) {
  if (platform === 'win32') {
    const text = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', windowsProcessScript(pid)]);
    return text.trim() ? JSON.parse(text) : null;
  }
  let line;
  try {
    line = await run('ps', ['-ww', '-p', String(pid), '-o', 'lstart=', '-o', 'comm='], { ...process.env, LC_ALL: 'C', TZ: 'UTC' });
  } catch (error) {
    if (error.code === 1) return null; // ps knows no such process.
    throw error;
  }
  const found = parsePsLine(line);
  // ps on Linux gives a shortened name instead of the path. The link of another user's program cannot be read.
  if (found && platform === 'linux') found.image = await fs.promises.readlink(`/proc/${pid}/exe`).catch(() => null);
  return found;
}

/** On Windows the llama-server runs below a launcher, which names it and whose end closes its job. */
function isOurServer(record, found, platform) {
  if (!found || !Number.isFinite(found.startedAtMs)
    || found.startedAtMs < record.spawnedFromMs - START_TOLERANCE_MS || found.startedAtMs > record.spawnedToMs + START_TOLERANCE_MS) {
    return false;
  }
  if (platform !== 'win32') return found.image === record.executable;
  const executable = record.executable.toLowerCase();
  const commandLine = String(found.commandLine || '').toLowerCase();
  return String(found.image || '').toLowerCase() === executable
    || (commandLine.includes('summary_process_tree') && commandLine.includes(executable));
}

/** The saved record, or null when it is damaged or names no llama-server. */
function parseRecord(text, platform) {
  let record;
  try {
    record = JSON.parse(text) || {};
  } catch (_error) {
    return null;
  }
  const { pid, spawnedFromMs, spawnedToMs, executable } = record;
  const name = platform === 'win32' ? /[\\/]llama-server\.exe$/i : /\/llama-server$/;
  return Number.isInteger(pid) && pid > 1 && Number.isFinite(spawnedFromMs) && Number.isFinite(spawnedToMs)
    && typeof executable === 'string' && name.test(executable)
    ? { pid, spawnedFromMs, spawnedToMs, executable }
    : null;
}

async function endProcess(pid, { platform = process.platform, run = runCommand } = {}) {
  // The server leads its own process group on macOS and Linux.
  if (platform === 'win32') await run('taskkill', ['/PID', String(pid), '/T', '/F']);
  else process.kill(-pid, 'SIGKILL');
}

function createLeftoverServer({ fs, getRecordPath, platform, inspect = inspectProcess, end = endProcess }) {
  let ending = null;

  /** Notes a server that was just started. Without the record it is only not found after a crash. */
  function remember(proc, executable, spawnedFromMs) {
    if (!Number.isInteger(proc.pid)) return;
    ending = Promise.resolve(false); // From now on the record names a server of this session.
    try {
      fs.writeFileSync(getRecordPath(), JSON.stringify({ pid: proc.pid, spawnedFromMs, spawnedToMs: Date.now(), executable }), { mode: 0o600 });
    } catch (error) {
      console.warn('Could not note the local model server:', error?.code || error);
    }
  }

  function forget() {
    try {
      fs.rmSync(getRecordPath(), { force: true });
    } catch (_error) {
      // A record of an ended process matches nothing at the next start.
    }
  }

  async function run() {
    let text;
    try {
      text = fs.readFileSync(getRecordPath(), 'utf8');
    } catch (_error) {
      return false;
    }
    let ended = false;
    try {
      const record = parseRecord(text, platform);
      if (record && isOurServer(record, await inspect(record.pid, { platform }), platform)) {
        await end(record.pid, { platform });
        ended = true;
      }
    } catch (error) {
      console.warn('Could not end the local model server of the last session:', error?.code || error?.name || 'unknown error');
      ending = null; // The record stays: the next server start, or the next start of the app, tries again.
      return false;
    }
    forget();
    return ended;
  }

  /** Runs until it worked once, and never fails. */
  function endLeftover() {
    if (!ending) ending = run();
    return ending;
  }

  return { remember, forget, endLeftover };
}

module.exports = { START_TOLERANCE_MS, createLeftoverServer, endProcess, inspectProcess, parsePsLine, runCommand };
