'use strict';

// The copy that lets Parakeet start faster on the processor: when a job uses it, and the job that makes it.
//
// It is made only where this computer showed that it pays, and nobody is asked. Making it never stands in the way
// of anything: it starts on empty queues, ends as soon as other work is added, and no error of it reaches the
// person. See ../parakeet/start-copy.js for the files and what their checksums can and cannot prove.

const { randomUUID } = require('node:crypto');
const { performance } = require('node:perf_hooks');
const { checkFreeDiskSpace } = require('../../ai-addon/download-helpers');
const { AI_COMPUTE_TIMEOUT_MS } = require('../../main-process-helpers');
const { modelDir, vadDir } = require('../parakeet-setup');
const {
  buildParakeetBootstrapArgs, launchParakeetBootstrap, parakeetInterpreterCacheRoot, resolveEmbeddedPythonPth,
  resolveParakeetPythonExecutable,
} = require('../parakeet-runtime');
const { getAdapterSpec } = require('../transcription-engine-catalog');
const files = require('../parakeet/start-copy');

const START_COPY_LIMITS = {
  /** Less than this is not worth the disk. A model that loads faster than this cannot save it. */
  minSavingSeconds: 2,
  /** Free space that stays beside the copy: more than an hour of recording needs until it is saved. */
  keepFreeBytes: 10 * 1000 ** 3,
  /** Making the copy takes 1.9 GB at its peak (measured). */
  minFreeMemoryBytes: 3 * 1024 ** 3,
  /** How often it is made for one key when the app or the process died, or the copy was damaged. */
  maxAttempts: 3,
  /** For one making with all its processes. */
  timeLimitMs: AI_COMPUTE_TIMEOUT_MS.addonValidation,
  waitAfterJobMs: 20 * 1000,
  waitWhileBusyMs: 60 * 1000,
};
const ROUNDS = ['pinned', 'copy', 'pinned', 'copy'];
const WINDOW_SECONDS = 18;

/** Where to listen in a recording that was just transcribed: its first words, and some from the middle. */
function pickSpeechStarts(segments) {
  const spoken = (segments || []).filter((segment) => segment.text.trim());
  const first = spoken[0];
  const middle = spoken[Math.floor(spoken.length / 2)];
  return [first, middle].filter((segment, index) => segment && (index === 0 || segment.start >= first.start + WINDOW_SECONDS))
    .map((segment) => segment.start);
}

/**
 * What every start with the copy saves at least. The first one of a session also makes its checksum, and the first
 * one after a boot has to read the copy from the disk for that, which a file that was just written would hide.
 * The pinned files are read for their own check either way.
 */
function computeSavingSeconds({ pinned, copy, hashSeconds, diskReadSeconds }) {
  return Math.min(...pinned) - Math.min(...copy) - Math.max(hashSeconds, diskReadSeconds || 0);
}

function createStartCopyJob(context) {
  const {
    app, path, fs, os, pythonConfig, getBackendModuleArgs, spawnParakeetWithStoreCache, resolveParakeetBundledSitePackages,
    getParakeetStatusForJob, transcriptionTargetOptions, distributionMode, resourcesPath, isQuitCommitted,
    assertSafeExistingRecordingAudioPath, runBackgroundComputeAction = null, mayRunInBackground = () => false,
    limits = START_COPY_LIMITS, runStartCopyChild = runChild, findAdapterSpec = getAdapterSpec,
  } = context;
  const jobState = {
    /** The next try: what was transcribed last, and with what. */
    wish: null,
    timer: null,
    /** Pins for which there is nothing left to do until the app starts again. */
    settledPins: null,
    /** Pins whose copy is not used any more until it is made anew, also when it could not be deleted. */
    brokenPins: null,
    /** Recordings with which nothing could be decided. The same one would only end the same way. */
    undecided: new Set(),
  };

  function locate({ adapterId }) {
    const spec = findAdapterSpec(adapterId);
    const { platform = process.platform, arch = process.arch } = transcriptionTargetOptions();
    return {
      lock: spec.lock,
      modelPath: modelDir(app.getPath('userData'), spec.artifactRevision, spec.executionPrecision),
      pins: files.startCopyPins({ adapterId, lock: spec.lock, platform, arch }),
    };
  }

  /** Runs `parakeet_start_copy.py` once and returns its answer. */
  async function runChild(args, { adapterId, runtimePath, signal }) {
    const executable = resolveParakeetPythonExecutable({
      pythonExe: pythonConfig.pythonExe, backendPath: pythonConfig.backendPath, runtimeDir: runtimePath,
      cacheRoot: parakeetInterpreterCacheRoot(app.getPath('userData'), path),
    });
    const stdout = await launchParakeetBootstrap({
      spawnParakeetPython: (spawnArgs, options) => spawnParakeetWithStoreCache(spawnArgs, options, []),
      args: getBackendModuleArgs('transcription.parakeet_bootstrap', buildParakeetBootstrapArgs({
        backendPath: pythonConfig.backendPath,
        runtimeDir: runtimePath,
        pthFile: resolveEmbeddedPythonPth(executable, fs),
        bundledSitePackages: resolveParakeetBundledSitePackages(adapterId),
        commandArgs: ['--run-module', 'transcription.parakeet_start_copy', '--module-args', ...args],
      })),
      runtimeDir: runtimePath,
      cwd: pythonConfig.backendPath,
      cancelSignal: signal,
      // It has nothing to save, and somebody waits for its place.
      cancelGraceMs: 0,
    });
    return JSON.parse(stdout);
  }

  // ---- Use in a transcription ----

  /** The kept copy when nothing speaks against it, else null. Never throws, but for a cancel. */
  async function findCopy(request, signal) {
    if (!files.supportsStartCopy(request)) return null;
    const { lock, modelPath, pins } = locate(request);
    if (jobState.brokenPins === pins) return null;
    const record = files.readRecord(modelPath, fs);
    if (record?.verdict !== 'kept') return null;
    try {
      if (record.pins !== pins) {
        await files.forgetStartCopy(modelPath, fs);
        return null;
      }
      return { dir: await files.verifyStartCopy(modelPath, record, { lock, signal, fsModule: fs }), key: record.machine };
    } catch (error) {
      if (signal?.aborted) throw error;
      console.warn('The copy for a faster transcription start was not used:', error?.message || error);
      await drop(request, null);
      return null;
    }
  }

  /**
   * Deletes the copy. With a verdict it is not made again for the same key; without, a few times more. On a full
   * disk the record cannot be written, and a file in use cannot be deleted. Either one is enough at the next start
   * of the app, and until then `brokenPins` is.
   */
  async function drop(request, verdict) {
    const { modelPath, pins } = locate(request);
    jobState.brokenPins = pins;
    const { files: _files, ...record } = files.readRecord(modelPath, fs) || {};
    try {
      await files.removeStartCopyFiles(modelPath, { fsModule: fs });
    } catch (error) {
      console.warn('The copy for a faster transcription start could not be removed:', error?.message || error);
    }
    try {
      if (record.pins) files.writeRecord(modelPath, { ...record, verdict }, fs);
    } catch (error) {
      console.warn('What is known about the copy for a faster transcription start could not be saved:', error?.message || error);
    }
  }

  /**
   * Runs a transcription, with the copy when there is one. `run(copy)` runs the process, and `run(null)` with the
   * pinned files. A failure with the copy runs once more without it. `throwIfBlocked` throws when the job was
   * cancelled, deleted or is ended by a quit. `parakeetJobState.avoidsStartCopy` is kept for the other attempts of the job.
   */
  async function runWithCopy({ request, signal, parakeetJobState, throwIfBlocked, run }) {
    const copy = parakeetJobState.avoidsStartCopy ? null : await findCopy(request, signal);
    throwIfBlocked();
    if (!copy) return run(null);
    let result;
    try {
      result = await run(copy);
    } catch (error) {
      parakeetJobState.avoidsStartCopy = true;
      throwIfBlocked();
      if (signal?.aborted) {
        // Out of time. The copy may be why, and there is no time left for a second run.
        // shortcut: a copy that hangs while it loads costs the whole limit of the job. Give the loading a limit of its
        // own when that is ever seen; the copy was loaded twice before it was kept.
        await drop(request, 'failed');
        throw error;
      }
      result = await run(null);
      await drop(request, 'failed');
      return result;
    }
    const used = result.modelStart?.startCopy;
    if (used === 'failed') await drop(request, 'failed');
    else if (used !== 'used') await drop(request, null);
    return result;
  }

  // ---- Making it ----

  /** Called after each transcription that ended well. */
  function considerAfter({ request, runtimePath, audioFile, result }) {
    const { startCopy, seconds } = result.modelStart || {};
    if (!runBackgroundComputeAction || !files.supportsStartCopy(request) || startCopy === 'used' || !(seconds >= limits.minSavingSeconds)) return;
    if (jobState.settledPins === locate(request).pins || jobState.undecided.has(audioFile)) return;
    const starts = pickSpeechStarts(result.segments);
    if (starts.length === 0) return;
    jobState.wish = { request, runtimePath, audioFile, starts };
    waitAndTry(limits.waitAfterJobMs);
  }

  function waitAndTry(delayMs) {
    clearTimeout(jobState.timer);
    jobState.timer = setTimeout(() => { void tryToMake(); }, delayMs);
    jobState.timer.unref?.();
  }

  function hasRoom({ lock, modelPath }) {
    const modelBytes = lock.model.files.reduce((sum, file) => sum + file.sizeBytes, 0);
    const space = checkFreeDiskSpace({ targetPath: modelPath, requiredBytes: modelBytes * 1.1 + limits.keepFreeBytes, fsModule: fs });
    return space.ok && space.checked && os.freemem() >= limits.minFreeMemoryBytes;
  }

  async function tryToMake() {
    const { wish } = jobState;
    if (!wish || isQuitCommitted()) return;
    let located;
    try {
      located = locate(wish.request);
    } catch (_error) {
      jobState.wish = null;
      return;
    }
    if (!located || jobState.settledPins === located.pins || !fs.existsSync(located.modelPath)) {
      jobState.wish = null;
      return;
    }
    try {
      assertSafeExistingRecordingAudioPath(wish.audioFile);
    } catch (_error) {
      jobState.wish = null;
      return;
    }
    const work = hasRoom(located) ? runBackgroundComputeAction((signal) => makeWhilePossible(wish, signal)) : null;
    const isDone = await Promise.resolve(work).catch((error) => {
      console.warn('The copy for a faster transcription start was not made:', error?.message || error);
      return true;
    });
    if (jobState.wish !== wish) return;
    if (isDone) jobState.wish = null;
    else waitAndTry(limits.waitWhileBusyMs);
  }

  /** Returns true when there is nothing left to do for this wish, false when it had to give way. */
  async function makeWhilePossible(wish, queueSignal) {
    if (!mayRunInBackground()) return false;
    const timeLimit = AbortSignal.timeout(limits.timeLimitMs);
    try {
      await make(wish, AbortSignal.any([queueSignal, timeLimit]), () => queueSignal.aborted);
    } catch (error) {
      if (queueSignal.aborted) return false;
      throw error;
    }
    return !queueSignal.aborted;
  }

  /** Whether the runtime and the pinned files are those of the catalog. `isReadAnew` believes no earlier checksum. */
  async function isReady(request, signal, isReadAnew) {
    const status = await getParakeetStatusForJob({
      ...transcriptionTargetOptions(), userDataDir: app.getPath('userData'), adapterId: request.adapterId,
      distributionMode, resourcesPath, cancelSignal: signal, isReadAnew,
    });
    return status.status === 'ready' && status.runtimeLockId === request.runtimeLockId && status.artifactRevision === request.artifactRevision;
  }

  async function make({ request, runtimePath, audioFile, starts }, signal, gaveWay) {
    const { lock, modelPath, pins } = locate(request);
    try {
      assertSafeExistingRecordingAudioPath(audioFile);
    } catch (_error) {
      return; // Deleted or moved since. The next transcription brings another one.
    }
    // The transcription may be long ago, and nothing of the runtime is started unchecked.
    if (!await isReady(request, signal, false)) return;
    const child = (args) => runStartCopyChild(args, { adapterId: request.adapterId, runtimePath, signal });
    const { key: machine } = await child(['--action', 'key', '--model-dir', modelPath]);
    const known = files.readRecord(modelPath, fs);
    const appVersion = app.getVersion();
    // The tries go on when only the key is new, or a key that never stays the same would lead to copies without end.
    // A new version of the app can bring another runtime, so it may try again.
    const attempts = known?.pins === pins && known.appVersion === appVersion ? known.attempts : 0;
    const before = known?.pins === pins && known.machine === machine
      ? { ...known, appVersion, attempts }
      : { pins, machine, appVersion, attempts, verdict: null };
    if (before.verdict || before.attempts >= limits.maxAttempts) {
      jobState.settledPins = pins;
      return;
    }
    // Counted before, so that a computer that cannot do it is not asked again and again.
    files.writeRecord(modelPath, { ...before, attempts: before.attempts + 1 }, fs);
    // Right when it has to give way, because nothing later runs when the app is quitting.
    const giveAttemptBack = () => {
      if (!gaveWay()) return;
      try {
        files.writeRecord(modelPath, before, fs);
      } catch (_error) {
        // Then it counts.
      }
    };
    signal.addEventListener('abort', giveAttemptBack, { once: true });
    try {
      await files.removeStartCopyFiles(modelPath, { fsModule: fs });
      const made = await makeAndMeasure({ request, lock, modelPath, audioFile, starts, machine, child, signal });
      signal.throwIfAborted();
      // No place to give way any more: from here on everything is done in a moment.
      signal.removeEventListener('abort', giveAttemptBack);
      if (!made) {
        jobState.undecided.add(audioFile);
        files.writeRecord(modelPath, before, fs);
        return;
      }
      const { makingDir, verdict, ...facts } = made;
      const record = { ...before, attempts: before.attempts + 1, verdict, ...facts };
      console.log(`Copy for a faster transcription start: ${verdict}.`, JSON.stringify(facts.measured));
      if (verdict === 'kept') {
        await files.keepStartCopy(modelPath, makingDir, record, fs);
        jobState.brokenPins = null;
      } else {
        delete record.files;
        files.writeRecord(modelPath, record, fs);
        jobState.settledPins = pins;
      }
    } finally {
      signal.removeEventListener('abort', giveAttemptBack);
      await files.removeStartCopyFiles(modelPath, { keepsCopy: files.readRecord(modelPath, fs)?.verdict === 'kept', fsModule: fs });
    }
  }

  const statPinned = (modelPath) => files.GRAPHS.map((name) => {
    const stat = fs.lstatSync(path.join(modelPath, name));
    return [stat.size, stat.mtimeMs, stat.ctimeMs, stat.ino].join(':');
  }).join();

  /** Returns null when it cannot be judged now. Throws when the copy or its making fails. */
  async function makeAndMeasure({ request, lock, modelPath, audioFile, starts, machine, child, signal }) {
    const stamp = statPinned(modelPath);
    if (!await isReady(request, signal, true)) return null;
    const makingDir = await files.createMakingDir(modelPath, randomUUID(), fs);
    const made = await child(['--action', 'make', '--model-dir', modelPath, '--copy-dir', makingDir]);
    if (made.key !== machine || statPinned(modelPath) !== stamp) throw new Error('What the copy was made from changed meanwhile.');
    const hashStarted = performance.now();
    const madeFiles = await files.describeMadeCopy(makingDir, { lock, signal, fsModule: fs });
    const hashSeconds = (performance.now() - hashStarted) / 1000;

    const seconds = { pinned: [], copy: [] };
    const digests = new Set();
    for (const [index, kind] of ROUNDS.entries()) {
      const isCopy = kind === 'copy';
      const answer = await child(['--action', 'measure', '--model-dir', modelPath,
        '--vad-dir', vadDir(app.getPath('userData'), lock.vad.revision), '--ffmpeg', pythonConfig.ffmpegPath,
        ...(isCopy ? ['--copy-dir', makingDir, '--copy-key', machine] : []),
        ...(index < 2 ? ['--file', audioFile, ...starts.map((start) => `--start=${start}`)] : [])]);
      if (!answer.ok) return null; // The recording could not be read, as when it was just deleted.
      if (isCopy && answer.startCopy !== 'used') throw new Error('The copy could not be loaded.');
      seconds[kind].push(answer.seconds);
      if (index < 2) {
        if (!(answer.tokens > 0)) return null;
        digests.add(answer.digest);
      }
    }
    const savedSeconds = computeSavingSeconds({ ...seconds, hashSeconds, diskReadSeconds: made.diskReadSeconds });
    let verdict = savedSeconds >= limits.minSavingSeconds ? 'kept' : 'no-gain';
    if (digests.size !== 1) verdict = 'different';
    return { makingDir, verdict, files: madeFiles, measured: { ...seconds, hashSeconds, diskReadSeconds: made.diskReadSeconds, savedSeconds } };
  }

  return { considerAfter, runWithCopy };
}

module.exports = { START_COPY_LIMITS, computeSavingSeconds, createStartCopyJob, pickSpeechStarts };
