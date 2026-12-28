'use strict';

/**
 * Finds and ends a model job (a Python child that runs a model) that outlived the app that started it.
 *
 * Each job gets a random mark in its command line and a small record in userData. The job watches its app and
 * ends itself when that is gone (backend/common/app_watch.py). What still runs at the next start is ended here,
 * before the first model job. The mark is the proof: a process number may belong to another program by then.
 * Recorders and library commands get no mark, so they are never ended here.
 *
 * The single-instance lock belongs to the same userData folder, so a record that is there at the start is one
 * of an app that is gone. Another copy of the app with its own folder has its own records.
 */

const { randomUUID } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');
const { START_TOLERANCE_MS, endProcess, inspectProcess, runCommand } = require('./history-qa/leftover-server');

const RECORD_NAME_RE = /^([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\.json$/;
const END_TIMEOUT_MS = 8000;
const POLL_MS = 100;

function stillRunningError() {
  const error = new Error('A model from an earlier start of AvaNevis is still running and could not be stopped. Restart the computer, then try again.');
  error.code = 'MODEL_JOB_STILL_RUNNING';
  return error;
}

function checkFailedError() {
  const error = new Error('AvaNevis could not check whether a model from an earlier start is still running. Close other programs using its files, then try again.');
  error.code = 'MODEL_JOB_CHECK_FAILED';
  return error;
}

/** Whether a process or, with a negative number, a process group is there. */
function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // A group of ended processes that nobody has collected yet gives EPERM on macOS.
    return error.code !== 'ESRCH' && pid > 0;
  }
}

/** The command line of a process, null when there is none. Rejects when that cannot be read. */
async function readCommandLine(pid, { platform, fs, run = runCommand }) {
  if (platform === 'linux') {
    try {
      return await fs.promises.readFile(`/proc/${pid}/cmdline`, 'utf8');
    } catch (error) {
      if (error.code === 'ENOENT' || error.code === 'ESRCH') return null;
      throw error;
    }
  }
  try {
    return await run('ps', ['-ww', '-p', String(pid), '-o', 'args='], { ...process.env, LC_ALL: 'C' });
  } catch (error) {
    if (error.code === 1) return null; // ps knows no such process.
    throw error;
  }
}

function createModelJobs({
  fs, path, getDir, platform = process.platform, appPid = process.pid, alive = isAlive, end = endProcess,
  readCommand = readCommandLine, inspectWindows = inspectProcess, endTimeoutMs = END_TIMEOUT_MS,
}) {
  let ending = null;
  const ownRecords = new Set();
  /** Jobs whose Python is gone while a program of their group did not end. */
  const hangingGroups = new Set();

  /** The mark of a new job: `args` go before every other argument of Python, and `remember` notes the process. */
  function open() {
    const id = randomUUID();
    const spawnedFromMs = Date.now();
    const recordPath = () => path.join(getDir(), `${id}.json`);
    ownRecords.add(id);
    return {
      args: ['-X', `avanevis_job=${id}:${appPid}`],
      remember(proc) {
        if (!Number.isInteger(proc?.pid)) return;
        try {
          fs.mkdirSync(getDir(), { recursive: true, mode: 0o700 });
          fs.writeFileSync(recordPath(), JSON.stringify({ pid: proc.pid, spawnedFromMs, spawnedToMs: Date.now() }), { mode: 0o600 });
        } catch (error) {
          // The job still watches the app itself.
          console.warn('Could not note a model job:', error?.code || error);
        }
      },
      forget() {
        try {
          fs.rmSync(recordPath(), { force: true });
          ownRecords.delete(id);
        } catch (_error) {
          // Keep id in ownRecords while its record may still sit on disk.
        }
      },
    };
  }

  /** `gone`, `ours`, `other`, or `unknown` when nothing proves one of them. */
  async function identify(id, record) {
    if (!alive(record.pid)) return 'gone';
    if (platform !== 'win32') {
      const commandLine = await readCommand(record.pid, { platform, fs });
      if (commandLine === null) return 'gone';
      return commandLine.includes(`avanevis_job=${id}:`) ? 'ours' : 'other';
    }
    const found = await inspectWindows(record.pid, { platform });
    if (!found) return 'gone';
    if (found.commandLine) return found.commandLine.includes(`avanevis_job=${id}:`) ? 'ours' : 'other';
    // Windows hides the command line of some programs, but not when they started.
    return Number.isFinite(found.startedAtMs)
      && (found.startedAtMs < record.spawnedFromMs - START_TOLERANCE_MS || found.startedAtMs > record.spawnedToMs + START_TOLERANCE_MS)
      ? 'other' : 'unknown';
  }

  function readRecord(filePath) {
    try {
      const record = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      const { pid, spawnedFromMs, spawnedToMs } = record || {};
      return Number.isInteger(pid) && pid > 1 && Number.isFinite(spawnedFromMs) && Number.isFinite(spawnedToMs) ? record : null;
    } catch (error) {
      if (error instanceof SyntaxError || error.code === 'ENOENT') return null;
      throw error;
    }
  }

  function markHangingGroup(id, record, filePath) {
    hangingGroups.add(id);
    if (record.hangingGroup) return;
    record.hangingGroup = true;
    try {
      fs.writeFileSync(filePath, JSON.stringify(record), { mode: 0o600 });
    } catch (error) {
      // In-memory state still blocks this session.
      console.warn('Could not update the note of a model job:', error?.code || error);
    }
  }

  /** Ends the job of one record. Returns false when it may still run. */
  async function endJob(id, record, filePath) {
    // The number of a group is not given away while one of its programs lives.
    const groupKnown = platform !== 'win32' && (hangingGroups.has(id) || record.hangingGroup === true);
    let state = await identify(id, record);
    if (state === 'gone') return groupKnown ? !alive(-record.pid) : true;
    if (state !== 'ours') return state !== 'unknown';
    if (platform !== 'win32') markHangingGroup(id, record, filePath);
    await end(record.pid, { platform }).catch((error) => {
      console.warn('Could not end a model job of the last session:', error?.code || error?.name || 'unknown error');
    });
    const deadline = Date.now() + endTimeoutMs;
    while (alive(record.pid) || (platform !== 'win32' && alive(-record.pid))) {
      if (Date.now() >= deadline) {
        if (platform !== 'win32' && alive(-record.pid)) return false;
        state = await identify(id, record);
        return state === 'gone' || state === 'other';
      }
      await delay(POLL_MS);
    }
    return true;
  }

  async function run() {
    let names;
    try {
      names = fs.readdirSync(getDir());
    } catch (error) {
      if (error.code === 'ENOENT') return;
      throw error;
    }
    let allEnded = true;
    let unreadable = null;
    for (const name of names) {
      const id = RECORD_NAME_RE.exec(name)?.[1];
      if (!id || ownRecords.has(id)) continue;
      const filePath = path.join(getDir(), name);
      let record;
      try {
        record = readRecord(filePath);
      } catch (error) {
        unreadable = error; // The others are still looked at.
        continue;
      }
      if (record && !(await endJob(id, record, filePath))) {
        allEnded = false;
        continue;
      }
      try {
        fs.rmSync(filePath, { force: true });
      } catch (error) {
        // A record of an ended process matches nothing the next time either.
        console.warn('Could not delete the note of an ended model job:', error?.code || error);
      }
    }
    if (unreadable) throw unreadable;
    if (!allEnded) throw stillRunningError();
  }

  /**
   * Resolves when no job of an earlier session runs any more. Rejects with MODEL_JOB_STILL_RUNNING when one
   * runs or may run; its record stays, and the next call tries again. Once done, it does nothing.
   */
  function endLeftovers() {
    if (!ending) {
      ending = run().catch((error) => {
        ending = null;
        if (error.code === 'MODEL_JOB_STILL_RUNNING') throw error;
        console.warn('Could not check for model jobs of the last session:', error?.code || error?.name || 'unknown error');
        throw checkFailedError();
      });
    }
    return ending;
  }

  return { open, endLeftovers };
}

module.exports = { createModelJobs };
