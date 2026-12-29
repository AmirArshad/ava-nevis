'use strict';

/**
 * Finds and ends a model job (a Python child that runs a model) that outlived the app that started it.
 *
 * Each job gets a random mark in its command line and a small record in userData. The job watches its app and
 * ends itself when that is gone (backend/common/app_watch.py). What still runs at the next start is ended here,
 * before the first model job. The mark is the proof: a process number may belong to another program by then.
 * Recorders and library commands get no mark, so they are never ended here.
 *
 * On macOS and Linux a job leads its own process group. When its Python is gone, nothing proves whose the rest
 * of the group is, so that is never signalled: no model starts until it has ended. This holds for a job of this
 * session too: its record stays while a program of its group runs. The system gives the number of a group to
 * nobody else while one of its programs lives, but it can after a restart of the computer. So a record also has
 * the ID of the boot it was made in, which no change of the clock touches.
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

/** An ID that is new after each restart of the computer, or null when it cannot be read. */
async function readBootSession({ platform, fs, run = runCommand }) {
  try {
    const text = platform === 'darwin'
      ? await run('/usr/sbin/sysctl', ['-n', 'kern.bootsessionuuid'])
      : await fs.promises.readFile('/proc/sys/kernel/random/boot_id', 'utf8');
    return text.trim() || null;
  } catch (_error) {
    return null;
  }
}

/**
 * Whether this is the command line of a process that has ended and is not cleared away yet. That can last when
 * a part of it hangs in a driver. Linux then gives an empty one; ps gives `<defunct>`, or only the name in
 * brackets when the process is on its way out.
 */
function isOfEndedProcess(commandLine, platform) {
  const text = commandLine.replaceAll('\0', ' ').trim();
  return text === '' || text === '<defunct>' || (platform === 'darwin' && /^\([^()]*\)$/.test(text));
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
  readCommand = readCommandLine, readBoot = readBootSession, inspectWindows = inspectProcess, endTimeoutMs = END_TIMEOUT_MS,
}) {
  /** The check that runs now. Every caller waits for the same one. */
  let checking = null;
  let checked = false;
  /** Null until the first check has read it. */
  let bootSession = null;
  const ownRecords = new Set();
  /** Whether a job of this session left a part of its process group behind since the notes were last listed. */
  let leftBehind = false;

  /** Writes beside the record and renames, so that a full disk leaves the old one or none, never half of one. */
  function writeRecord(filePath, record) {
    const unfinished = `${filePath}.tmp`;
    try {
      fs.writeFileSync(unfinished, JSON.stringify(record), { mode: 0o600 });
      try {
        fs.renameSync(unfinished, filePath);
      } catch (error) {
        // Windows can refuse the rename of a file that another program reads. A new record has no old one to lose.
        if (fs.existsSync(filePath)) throw error;
        try {
          fs.copyFileSync(unfinished, filePath);
        } catch (copyError) {
          fs.rmSync(filePath, { force: true });
          throw copyError;
        }
        fs.rmSync(unfinished, { force: true });
      }
    } catch (error) {
      try {
        fs.rmSync(unfinished, { force: true });
      } catch (_error) {
        // The next start removes it.
      }
      throw error;
    }
  }

  /** The mark of a new job: `args` go before every other argument of Python, and `remember` notes the process. */
  function open() {
    const id = randomUUID();
    const spawnedFromMs = Date.now();
    const recordPath = () => path.join(getDir(), `${id}.json`);
    let pid = null;
    ownRecords.add(id);
    return {
      args: ['-X', `avanevis_job=${id}:${appPid}`],
      remember(proc) {
        if (!Number.isInteger(proc?.pid)) return;
        pid = proc.pid;
        try {
          fs.mkdirSync(getDir(), { recursive: true, mode: 0o700 });
          writeRecord(recordPath(), {
            pid: proc.pid, spawnedFromMs, spawnedToMs: Date.now(), ...(bootSession ? { bootSession } : {}),
          });
        } catch (error) {
          // The job still watches the app itself.
          console.warn('Could not note a model job:', error?.code || error);
        }
      },
      /** The Python has ended. While a program of its group still runs, the record stays for the next check. */
      forget() {
        if (platform !== 'win32' && pid && alive(-pid)) {
          ownRecords.delete(id);
          leftBehind = true;
          return;
        }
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
      if (commandLine === null || isOfEndedProcess(commandLine, platform)) return 'gone';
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

  /**
   * Waits for the rest of a group whose Python is gone. Returns false when it stays. Without a boot ID, in the
   * record or now, the group counts as ours.
   */
  async function waitForGroup(record, filePath) {
    if (record.bootSession && bootSession && record.bootSession !== bootSession) return true;
    const deadline = Date.now() + endTimeoutMs;
    while (alive(-record.pid)) {
      if (Date.now() >= deadline) {
        if (!record.bootSession && bootSession) {
          // So that a restart of the computer ends this wait in any case.
          try {
            writeRecord(filePath, { ...record, bootSession });
          } catch (error) {
            console.warn('Could not update the note of a model job:', error?.code || error);
          }
        }
        return false;
      }
      await delay(POLL_MS);
    }
    return true;
  }

  /** Ends the job of one record. Returns false when it may still run. */
  async function endJob(id, record, filePath) {
    let state = await identify(id, record);
    if (state === 'gone') return platform === 'win32' || waitForGroup(record, filePath);
    if (state !== 'ours') return state !== 'unknown';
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
    if (platform !== 'win32') bootSession ||= await readBoot({ platform, fs });
    // A job of this session can end meanwhile and leave something behind, so the notes are listed again then.
    do {
      leftBehind = false;
      await checkRecords();
    } while (leftBehind);
  }

  async function checkRecords() {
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
      const id = RECORD_NAME_RE.exec(name.replace(/\.tmp$/, ''))?.[1];
      if (!id || ownRecords.has(id)) continue;
      const filePath = path.join(getDir(), name);
      try {
        const record = name.endsWith('.tmp') ? null : readRecord(filePath);
        if (record && !(await endJob(id, record, filePath))) {
          allEnded = false;
          continue;
        }
      } catch (error) {
        unreadable = error; // The others are still looked at.
        continue;
      }
      try {
        fs.rmSync(filePath, { force: true });
      } catch (error) {
        // A record of an ended process matches nothing the next time either.
        console.warn('Could not delete the note of an ended model job:', error?.code || error);
      }
    }
    // What is known to run comes first: its message says what helps.
    if (!allEnded) throw stillRunningError();
    if (unreadable) throw unreadable;
  }

  /**
   * Resolves when no ended job has a process left, of an earlier session or of this one. Rejects with
   * MODEL_JOB_STILL_RUNNING when one runs or may run; its record stays, and the next call tries again. Once
   * done, it does nothing until a job of this session leaves something behind.
   */
  function endLeftovers() {
    if (checking) return checking;
    if (checked && !leftBehind) return Promise.resolve();
    checked = false;
    checking = run().then(() => { checked = true; }, (error) => {
      if (error.code === 'MODEL_JOB_STILL_RUNNING') throw error;
      console.warn('Could not check for model jobs of the last session:', error?.code || error?.name || 'unknown error');
      throw checkFailedError();
    }).finally(() => { checking = null; });
    return checking;
  }

  return { open, endLeftovers };
}

module.exports = { createModelJobs };
