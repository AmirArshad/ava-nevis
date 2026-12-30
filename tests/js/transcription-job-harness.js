'use strict';

// Runs one meeting job on the real queue state, with real files in a temp folder and fake children.
// Everything the job does is written to `log` in order. A test hooks a step with `points[step]`.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');

const { createQueueJobs } = require('../../src/main/transcription/queue-jobs');
const { createTempDirs } = require('../../src/main/transcription/temp-dirs');
const { createParakeetProbeCache } = require('../../src/main/transcription/parakeet-probe-cache');
const { upsertQueueJob, markTranscriptionJobCancelled, markTranscriptionJobDeleted } = require('../../src/main-process-helpers');

const MEETING_ID = 'meeting-1';
const TRANSCRIPT = '# Weekly\n\n## Transcript\n\nHello.\n';

function createJobHarness(t, { request, points = {}, commit = {} }) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-job-test-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const recordingsDir = path.join(root, 'recordings');
  const userDataDir = path.join(root, 'user-data');
  fs.mkdirSync(recordingsDir);
  fs.mkdirSync(userDataDir);
  const audioPath = path.join(recordingsDir, 'weekly.wav');
  fs.writeFileSync(audioPath, 'audio');

  const log = [];
  const calls = {};
  const signal = { aborted: false, reason: undefined };
  let quitting = false;

  /** A path as it reads in the log: base name, without the attempt id and the random folder suffix. */
  const nameOf = (file) => path.basename(String(file)).replace(request.attemptId, 'ID')
    .replace(/^(avanevis-parakeet-(?:decode|guided-audio|turns))-.*$/, '$1');

  /** Note a step, then run what the test hooked to it. */
  async function step(name, detail) {
    log.push(name);
    if (detail !== undefined) (calls[name] ||= []).push(detail);
    if (points[name]) return points[name](control, detail);
    return undefined;
  }

  const terminateProcessBestEffort = () => {};
  const queue = createQueueJobs({
    isQuitCommitted: () => quitting,
    sendToRenderer: (channel, payload) => context.sendToRenderer(channel, payload),
    runWallClockComputeAction: (options) => context.runWallClockComputeAction(options),
    terminateProcessBestEffort,
  });
  const state = queue.transcriptionQueueState;

  const control = {
    cancel() { markTranscriptionJobCancelled(state, MEETING_ID); queue.bumpJobEpoch(MEETING_ID); },
    remove() { markTranscriptionJobDeleted(state, MEETING_ID); queue.bumpJobEpoch(MEETING_ID); },
    quit() { quitting = true; },
    expire(reason) { signal.aborted = true; signal.reason = reason; },
    supersede() { queue.inFlightAttemptTokenByMeetingId.set(MEETING_ID, { newer: true }); },
    percent(percent) { upsertQueueJob(state, { meetingId: MEETING_ID, percent }); },
    fail(message, code) { throw Object.assign(new Error(message), code ? { code } : {}); },
  };

  const loggedFs = {
    ...fs,
    promises: {
      ...fs.promises,
      mkdtemp: async (prefix) => { await step(`mkdtemp ${nameOf(prefix)}`); return fs.promises.mkdtemp(prefix); },
      writeFile: async (file, text, encoding) => {
        await step(`write ${nameOf(file)}`, text);
        return fs.promises.writeFile(file, text, encoding);
      },
      readFile: async (file, encoding) => { await step(`read ${nameOf(file)}`); return fs.promises.readFile(file, encoding); },
      rm: async (file, options) => { await step(`rm ${nameOf(file)}`); return fs.promises.rm(file, options); },
    },
  };

  const app = { getPath: () => userDataDir };
  const temp = createTempDirs({ app, path, fs, os, getRecordingsDir: () => recordingsDir });
  const probeCache = createParakeetProbeCache({ path, fs });
  const registerProcess = () => {};
  const meeting = { id: MEETING_ID, title: 'Weekly', audioPath, transcriptionRequest: { ...request } };
  const committedMeeting = { id: MEETING_ID, ...commit };

  const context = {
    app, path, fs: loggedFs, os,
    pythonConfig: { pythonExe: 'python', backendPath: root, ffmpegPath: 'ffmpeg' },
    ...queue,
    activeParakeetTempDirs: temp.activeParakeetTempDirs,
    activeQwen3AsrTempDirs: temp.activeQwen3AsrTempDirs,
    activeEngineTempDirs: temp.activeQwen3AsrTempDirs,
    getParakeetTempRootInfo: temp.getParakeetTempRootInfo,
    resolveJailedParakeetUserDataTempRoot: temp.resolveJailedParakeetUserDataTempRoot,
    resolveValidatedPreparedAudioPath: probeCache.resolveValidatedPreparedAudioPath,
    isQuitCommitted: () => quitting,
    getRecordingsDir: () => recordingsDir,
    assertSafeExistingRecordingAudioPath: (file) => file,
    terminateProcessBestEffort,
    sanitizeTranscriptionError: (message) => (message ? `clean(${message})` : ''),
    enqueueAiComputeAction: async (action) => { await step('slot taken'); return action(); },
    async runWallClockComputeAction({ action, timeoutMs, label, meetingId, terminateProcess }) {
      assert.equal(meetingId, MEETING_ID);
      assert.equal(terminateProcess, terminateProcessBestEffort);
      await step(`run ${label}, ${timeoutMs / 60000} min`);
      const result = await action(registerProcess, { signal });
      if (points[`${label} done`]) points[`${label} done`](control);
      return result;
    },
    sendToRenderer(channel, payload) {
      if (channel !== 'transcription-queue-state') {
        log.push(`${channel}: ${typeof payload === 'string' ? payload.trim() : JSON.stringify(payload)}`);
        return;
      }
      const row = payload.jobs.find((job) => job.meetingId === MEETING_ID);
      log.push(`row ${row ? `${row.status}/${row.phase}` : 'removed'}${row && row.percent !== null ? ` ${row.percent}%` : ''}`
        + `${row && row.speakerCount ? ` ${row.speakerCount} speakers` : ''}${payload.activeMeetingId ? ', running' : ''}`);
    },
    lookupMeetingById: async (meetingId) => {
      assert.equal(meetingId, MEETING_ID);
      const found = await step('look up meeting');
      return found === undefined ? meeting : found;
    },
    writeAttemptCaptionsSidecar: async (options) => {
      const returned = await step('write captions', options);
      if (returned !== undefined) return returned;
      if (!options.transcriptionResult.captionCues) return null;
      const file = path.join(recordingsDir, `weekly.captions-${options.attemptId}.json`);
      fs.writeFileSync(file, '{}');
      return file;
    },
    cleanupAttemptCaptionsSidecar: async (file) => {
      await step(`clean captions ${file ? nameOf(file) : 'none'}`);
      if (file) fs.rmSync(file, { force: true });
    },
    commitTranscriptionAttempt: async (meetingId, payload, register) => {
      assert.equal(meetingId, MEETING_ID);
      assert.equal(register, registerProcess);
      await step('commit', payload);
      return committedMeeting;
    },
    // language-check.test.js has the job with the check of the spoken language.
    languageDetector: { isInstalled: () => false },
    failTranscriptionAttempt: async (meetingId, attemptId, message) => {
      assert.deepEqual([meetingId, attemptId], [MEETING_ID, request.attemptId]);
      log.push(`save failure: ${message}`);
      return points['save failure'] ? points['save failure'](control, message) : undefined;
    },
  };

  /** A child process that prints `output` and exits. */
  function fakeChild({ stdout = '', stderr = '', code = 0 }) {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    setImmediate(() => {
      if (stdout) child.stdout.emit('data', Buffer.from(stdout));
      if (stderr) child.stderr.emit('data', Buffer.from(stderr));
      child.emit('close', code);
    });
    return child;
  }

  /** Run the job as admission does and report how it ended, with the files it left. */
  async function run(runJob, options = {}) {
    upsertQueueJob(state, { meetingId: MEETING_ID, title: 'Weekly' });
    const ended = await runJob({ meetingId: MEETING_ID, request, ...options })
      .then((result) => ({ result }), (error) => ({ error }));
    assert.deepEqual([...temp.activeParakeetTempDirs, ...temp.activeQwen3AsrTempDirs], [], 'a temp folder is still tracked');
    const tempRoot = path.join(userDataDir, 'temp', 'parakeet');
    assert.deepEqual(fs.existsSync(tempRoot) ? fs.readdirSync(tempRoot) : [], [], 'a temp folder was left behind');
    const row = state.jobsByMeetingId.get(MEETING_ID);
    return {
      ...ended,
      files: fs.readdirSync(recordingsDir).filter((file) => file !== 'weekly.wav').map(nameOf).sort(),
      row: row ? `${row.status}/${row.phase}` : 'removed',
      running: state.activeMeetingId,
      cancelFlag: state.cancelFlags.has(MEETING_ID),
    };
  }

  /** What was logged after the last time `name` ran. */
  const after = (name) => {
    assert.ok(log.includes(name), `${name} never ran: ${log.join(' | ')}`);
    return log.slice(log.lastIndexOf(name) + 1);
  };

  return { context, control, queue, state, step, log, calls, run, after, fakeChild, nameOf, meeting, committedMeeting, recordingsDir, userDataDir, root };
}

module.exports = { MEETING_ID, TRANSCRIPT, createJobHarness };
