'use strict';

/**
 * The recording time left: the answer for the page, the level for the checks before a start, and the
 * check while recording. It only tells. Low storage never stops or refuses a recording.
 */

const { findDeviceById, isDesktopCaptureOffId } = require('../../main-process/device-id-helpers');
const {
  computeSecondsLeft,
  heldLevel,
  largestBytesPerSecond,
  levelOfSecondsLeft,
} = require('../../main-process/recording-space-helpers');
const { createStorageShortage } = require('./storage-shortage');
const { describeStorageAlert, formatTimeLeft } = require('../../renderer/recording-time-left-helpers');

/** Nobody waits longer for the length of the running recording. The free space has the same limit. */
const READ_LIMIT_MS = 2000;

const SEVERITY = { warning: 1, critical: 2 };
const severityOf = (level) => SEVERITY[level] || 0;

function describeLevel(level, secondsLeft) {
  if (level === 'critical') {
    const { before, timeLeft, after } = describeStorageAlert(secondsLeft);
    return `${before}${timeLeft}${after}`;
  }
  return `Storage is running low. ${formatTimeLeft(secondsLeft)}.`;
}

function createRecordingSpace(context) {
  const {
    fs, path, recorderState, checkDiskSpace, getKnownDevices, sendToRenderer, notifyRecordingSafety,
    normalizeCaptureMode, diskSpaceCheckIntervalMs, setIntervalFn, clearIntervalFn,
  } = context;

  /** The level of the running recording. It holds near its limit, for the page as for the warnings. */
  let heldLevelOf = { sessionId: null, level: null };

  function getRunningSessionId() {
    return recorderState.publishedCaptureState.state === 'recording' ? recorderState.activeRecordingSessionId : null;
  }

  async function readDisk() {
    try {
      return await checkDiskSpace();
    } catch (_) {
      return null; // Not known.
    }
  }

  /** The chosen device when it is known, and otherwise every device it could be. */
  function getPossibleDevices(source, deviceId) {
    const devices = getKnownDevices()?.[source];
    const chosen = findDeviceById(devices, deviceId);
    return chosen ? [chosen] : devices;
  }

  /** Bytes per second of each source, for a recording of these devices that would start now. */
  function planRates({ captureMode, micId, loopbackId }) {
    const rates = {};
    if (captureMode !== 'desktop-only') {
      rates.mic = largestBytesPerSecond(process.platform, 'mic', getPossibleDevices('mic', micId));
    }
    if (captureMode !== 'mic-only' && !isDesktopCaptureOffId(loopbackId)) {
      rates.desktop = largestBytesPerSecond(process.platform, 'desktop', getPossibleDevices('desktop', loopbackId));
    }
    return rates;
  }

  function planTracks(plan) {
    return Object.values(planRates(plan)).map((bytesPerSecond) => ({ bytesPerSecond, writtenBytes: 0 }));
  }

  /** The read of the capture files that has no answer yet. */
  let runningRead = { captureDir: null, promise: null };

  async function sumWrittenBytes(captureDir) {
    const written = { mic: 0, desktop: 0 };
    try {
      const names = await fs.promises.readdir(captureDir);
      // One after the other: on a volume that hangs, each request holds one of the few file threads.
      for (const name of names) {
        const source = /^(mic|desktop)_\d+\.pcm\.part$/.exec(name)?.[1];
        if (!source) continue;
        // eslint-disable-next-line no-await-in-loop
        const { size } = await fs.promises.stat(path.join(captureDir, name));
        written[source] += size;
      }
    } catch (_) {
      return null; // Not known.
    }
    return written;
  }

  /** One read at a time for each capture: on a volume that hangs, every further one would hold a thread too. */
  async function readWrittenBytes(captureDir) {
    if (!runningRead.promise || runningRead.captureDir !== captureDir) {
      const read = { captureDir, promise: null };
      read.promise = sumWrittenBytes(captureDir).finally(() => { read.promise = null; });
      runningRead = read;
    }
    let timer;
    try {
      return await Promise.race([
        runningRead.promise,
        new Promise((resolve) => { timer = setTimeout(() => resolve(null), READ_LIMIT_MS); }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * The running recording. Its length comes from its files and not from the clock, which also counts
   * the hours in which the computer slept.
   */
  async function readRunningTracks() {
    const captureDir = recorderState.activeCaptureDir;
    const isDesktopLost = recorderState.activeDesktopDegraded;
    const rates = recorderState.activeTrackRates || planRates({
      captureMode: recorderState.activeCaptureMode,
      micId: recorderState.chosenDevices.mic,
      loopbackId: recorderState.chosenDevices.desktop,
    });
    const written = await readWrittenBytes(captureDir);
    if (!written) return null;
    return Object.entries(rates).map(([source, bytesPerSecond]) => ({
      bytesPerSecond, writtenBytes: written[source], ended: source === 'desktop' && isDesktopLost,
    }));
  }

  function judge(disk, tracks) {
    const secondsLeft = computeSecondsLeft({ availableBytes: disk?.availableBytes, tracks });
    return { secondsLeft, level: levelOfSecondsLeft(secondsLeft) };
  }

  function holdLevel(sessionId, { secondsLeft, level }) {
    const held = heldLevelOf.sessionId === sessionId ? heldLevel(heldLevelOf.level, secondsLeft) : null;
    heldLevelOf = { sessionId, level: severityOf(level) > severityOf(held) ? level : held };
    // A time that is not known has no level, but it does not end the one that is held.
    return { secondsLeft, level: secondsLeft === null ? null : heldLevelOf.level };
  }

  async function assess(plan = {}) {
    const sessionId = getRunningSessionId();
    // One after the other: a volume that hangs then holds one file request, not two.
    const disk = await readDisk();
    let tracks = null;
    if (sessionId === null) tracks = planTracks(plan);
    else if (disk?.availableBytes >= 0) tracks = await readRunningTracks();
    // A recording started or ended meanwhile, so this would speak of the wrong one.
    if (getRunningSessionId() !== sessionId) return assess(plan);
    const judged = judge(disk, tracks);
    return { ...(sessionId === null ? judged : holdLevel(sessionId, judged)), disk, sessionId };
  }

  async function getRecordingTimeLeft(options) {
    const captureMode = normalizeCaptureMode(options?.captureMode);
    if (!captureMode && getRunningSessionId() === null) {
      return {
        success: false,
        code: 'INVALID_CAPTURE_MODE',
        message: 'Choose a valid recording capture mode.',
      };
    }
    const { secondsLeft, level, sessionId } = await assess({ captureMode, micId: options?.micId, loopbackId: options?.loopbackId });
    return { success: true, secondsLeft, level, sessionId };
  }

  /** Remembers the devices of the checks before a start, for the sources that it records. */
  function rememberChosenDevices({ micId, loopbackId, captureMode }) {
    if (captureMode !== 'desktop-only') recorderState.chosenDevices.mic = micId;
    if (captureMode !== 'mic-only') recorderState.chosenDevices.desktop = loopbackId;
  }

  /** The disk check with the level of the time left. The fixed limits only stand in when that is not known. */
  function judgeStart(disk, plan) {
    const { secondsLeft, level } = judge(disk, planTracks(plan));
    return secondsLeft === null ? disk : { ...disk, level };
  }

  function stopDiskSpaceMonitor() {
    if (recorderState.diskSpaceMonitor) {
      clearIntervalFn(recorderState.diskSpaceMonitor);
      recorderState.diskSpaceMonitor = null;
    }
    recorderState.lastEmittedDiskSpaceLevel = null;
  }

  async function checkWhileRecording(sessionId) {
    if (getRunningSessionId() !== sessionId) return;
    const { disk, secondsLeft, level: timeLevel } = await assess();
    if (getRunningSessionId() !== sessionId) return;
    const isTimed = secondsLeft !== null;
    // Not known: this says nothing, and it does not forget what was said.
    if (!isTimed && !(disk?.availableBytes >= 0)) return;

    const level = isTimed ? timeLevel : disk.level;
    const told = heldLevel(recorderState.lastEmittedDiskSpaceLevel, secondsLeft);
    const isWorse = severityOf(level) > severityOf(told);
    recorderState.lastEmittedDiskSpaceLevel = isWorse ? level : told;
    if (!isWorse) return;

    const isCritical = level === 'critical';
    const message = isTimed ? describeLevel(level, secondsLeft) : disk.warning;
    // The page writes this in its activity log, so it does not go out as `recording-progress` as well.
    sendToRenderer('recording-warning', {
      type: 'disk_space',
      level,
      code: isCritical ? 'DISK_SPACE_CRITICAL' : 'DISK_SPACE_LOW',
      message,
      secondsLeft,
      availableBytes: disk.availableBytes,
      availableGB: disk.availableGB,
      sessionId,
    });
    try {
      notifyRecordingSafety({
        title: isCritical ? 'AvaNevis storage is almost full' : 'AvaNevis storage is running low',
        body: message,
      });
    } catch (error) {
      console.warn('Recording safety notification failed:', error?.message || error);
    }
  }

  function startDiskSpaceMonitor(sessionId) {
    stopDiskSpaceMonitor();
    recorderState.diskSpaceMonitor = setIntervalFn(() => checkWhileRecording(sessionId).catch((error) => {
      console.warn('Recording disk-space monitor error:', error?.message || error);
    }), diskSpaceCheckIntervalMs);
  }

  return {
    getRecordingTimeLeft, judgeStart, rememberChosenDevices, startDiskSpaceMonitor, stopDiskSpaceMonitor,
    ...createStorageShortage({ fs, path, readDisk }),
  };
}

module.exports = { createRecordingSpace };
