'use strict';

// The parts of downloads that stopped, in userData/ai-addons/download-parts. Every set-up downloads through here, and
// only this file names, reads or removes a part.
//
// A part is named after the pinned hash of its file and the address it comes from, so it can never go on as another
// file or from another source. It says how much was fetched and proves nothing: the whole file is hashed before it
// leaves this folder. A finished file keeps its name here until the set-up is done, so that a set-up of several files
// that is stopped does not lose the ones it had.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const { assertSafePathInsideRoot } = require('../main/qwen3-asr-runtime');
const { renameWithRetry } = require('../main-process/rename-retry');
const { formatBytesRoundedUp } = require('../renderer/formatters');
const {
  checkFreeDiskSpace,
  downloadFile,
  getDownloadMetaPath,
  readResumeMetadata,
  removeDownloadMeta,
  sanitizeResumeUrl,
  verifyDownloadedFileSha256,
} = require('./download-helpers');
const { onAiAddonCancel, throwIfAiAddonCanceled } = require('./progress-events');

const PARTS_FOLDER = ['ai-addons', 'download-parts'];
const SHA256 = /^[0-9a-f]{64}$/;
// "Clear temporary files" of this and of older versions knows both endings.
const PART_NAME = /^([0-9a-f]{64})-[0-9a-f]{16}\.part(\.meta\.json)?$/;
const MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

/** The parts that a download of this process uses now, each with a promise for its end. */
const partsInUse = new Map();

const jail = (fsModule) => ({ fsModule, code: 'DOWNLOAD_PARTS_UNSAFE', expectDirectory: true });

/** The folder with no link anywhere on the way and with the rights to use it, or null: then nothing is kept, read or removed there. */
function findPartsFolder(userDataDir, fsModule, { create = false } = {}) {
  try {
    const folder = path.join(userDataDir, ...PARTS_FOLDER);
    let found = assertSafePathInsideRoot(userDataDir, folder, jail(fsModule));
    if (!found.exists && create) {
      fsModule.mkdirSync(found.resolvedTarget, { recursive: true });
      found = assertSafePathInsideRoot(userDataDir, folder, jail(fsModule));
    }
    if (!found.exists) return null;
    // What cannot be written cannot be continued or removed either.
    fsModule.accessSync?.(found.resolvedTarget, fs.constants.R_OK | fs.constants.W_OK | fs.constants.X_OK);
    // Windows says yes to every folder, so a download tries it.
    if (create && fsModule.mkdtempSync && fsModule.rmdirSync) fsModule.rmdirSync(fsModule.mkdtempSync(path.join(found.resolvedTarget, 'try-')));
    return found.resolvedTarget;
  } catch (_error) {
    return null;
  }
}

function getPartName(url, sha256) {
  const pin = String(sha256 || '').toLowerCase();
  const address = sanitizeResumeUrl(url);
  if (!SHA256.test(pin) || !address) return null;
  return `${pin}-${crypto.createHash('sha256').update(address).digest('hex').slice(0, 16)}.part`;
}

/** How much of a part can be used: 0 for anything that this app did not leave like that. */
function getUsableBytes(partPath, url, sizeBytes, fsModule) {
  try {
    const stat = fsModule.lstatSync(partPath);
    if (!stat.isFile() || !(stat.size > 0) || (sizeBytes > 0 && stat.size > sizeBytes)) return 0;
    if (stat.size === sizeBytes) return stat.size;
    // Only a finished file has a second name, in the folder of a set-up or an install. Nothing is written behind it.
    if (stat.nlink > 1) return 0;
    return readResumeMetadata(partPath, sanitizeResumeUrl(url), sizeBytes, fsModule)?.existingSize || 0;
  } catch (_error) {
    return 0;
  }
}

function removePart(partPath, fsModule) {
  try {
    // A link goes, not what it leads to.
    fsModule.rmSync(partPath, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  } catch (_error) {
    // Held by another program. The download does not write into it, and the clean-up tries again.
  }
  removeDownloadMeta(partPath, fsModule);
}

/** What is there of one file from one address. */
function getSavedBytesFrom({ userDataDir, url, sha256, sizeBytes, fsModule = fs }) {
  const name = getPartName(url, sha256);
  const folder = name && userDataDir ? findPartsFolder(userDataDir, fsModule) : null;
  return folder ? getUsableBytes(path.join(folder, name), url, Number(sizeBytes) || 0, fsModule) : 0;
}

/** What the next download of `files` ({ urls, sha256, sizeBytes }) does not fetch again. */
function getSavedBytes({ userDataDir, files, fsModule = fs }) {
  if (!userDataDir || !findPartsFolder(userDataDir, fsModule)) return 0;
  return files.reduce((sum, { urls, sha256, sizeBytes }) => sum
    + Math.max(0, ...urls.map((url) => getSavedBytesFrom({ userDataDir, url, sha256, sizeBytes, fsModule }))), 0);
}

/** `urls` with the source first that has the most of the file here, so that no press goes back to a smaller part. */
function orderBySavedBytes(urls, { userDataDir, expectedSha256: sha256, expectedSizeBytes: sizeBytes, fsModule = fs }) {
  if (!userDataDir || urls.length < 2) return urls;
  const saved = new Map(urls.map((url) => [url, getSavedBytesFrom({ userDataDir, url, sha256, sizeBytes, fsModule })]));
  return [...urls].sort((a, b) => saved.get(b) - saved.get(a));
}

/**
 * The next source is asked although the one before has more of the file here: that part stays for later and does not
 * help now. Answers whether that is so, and throws when the disk has no room for what the next source must send.
 */
function leavePartBehind(left, next, options) {
  const { userDataDir, expectedSha256: sha256, destinationPath, fsModule = fs } = options;
  const sizeBytes = Number(options.expectedSizeBytes) || 0;
  const saved = (url) => getSavedBytesFrom({ userDataDir, url, sha256, sizeBytes, fsModule });
  const have = saved(next);
  if (saved(left) <= have) return false;
  const requiredBytes = Math.max(0, sizeBytes - have);
  const { ok, availableBytes } = checkFreeDiskSpace({ targetPath: path.dirname(destinationPath), requiredBytes, fsModule });
  if (!ok) throw createSpaceError(requiredBytes, availableBytes);
  return true;
}

/** In the words that the page knows. */
const describeMissingSpace = (missingBytes) => `Not enough free disk space for this download. Free ${formatBytesRoundedUp(missingBytes)} and retry.`;

function createSpaceError(requiredBytes, availableBytes) {
  return Object.assign(new Error(describeMissingSpace(requiredBytes - availableBytes)), { code: 'INSUFFICIENT_DISK_SPACE', requiredBytes, availableBytes });
}

/** Waits until no other download uses the part. Answers the function that gives it free again. */
async function claimPart(partPath, cancelSignal) {
  while (partsInUse.has(partPath)) {
    let stopListening = () => {};
    const cancelled = new Promise((_resolve, reject) => { stopListening = onAiAddonCancel(cancelSignal, reject); });
    try {
      throwIfAiAddonCanceled(cancelSignal, 'Download was cancelled.');
      await Promise.race([partsInUse.get(partPath), cancelled]);
    } finally {
      stopListening();
    }
  }
  let release;
  partsInUse.set(partPath, new Promise((resolve) => {
    release = () => {
      partsInUse.delete(partPath);
      resolve();
    };
  }));
  return release;
}

/** Fills the part from what is there and checks all of it. */
async function fillPart({ partPath, options, onStartedAgain }) {
  const { url, expectedSha256, onProgress, cancelSignal, fsModule = fs } = options;
  const expectedSizeBytes = Number(options.expectedSizeBytes) || 0;
  const saved = getUsableBytes(partPath, url, expectedSizeBytes, fsModule);
  if (saved > 0 && saved === expectedSizeBytes) {
    onProgress?.({ downloaded: saved, total: saved, downloadedBytes: saved, totalBytes: saved, percent: 100 });
    if (await verifyDownloadedFileSha256(partPath, expectedSha256, fsModule, { cancelSignal })) return;
    onStartedAgain?.('unusable');
  }
  let isContinued = saved > 0 && saved !== expectedSizeBytes;
  if (!isContinued) removePart(partPath, fsModule);
  const startAgain = (reason) => {
    isContinued = false;
    onStartedAgain?.(reason);
  };
  const run = () => downloadFile({ ...options, destinationPath: partPath, keepPart: true, onStartedAgain: startAgain });
  try {
    await run();
  } catch (error) {
    // The old and the new bytes do not make the file. A file that came whole and is wrong would only be wrong again.
    if (error.code !== 'CHECKSUM_MISMATCH' || !isContinued) throw error;
    startAgain('unusable');
    await run();
  }
}

/** A full disk in the middle of a download: what is missing of this file, and what is free. */
function addSpaceNumbers(error, { partPath, expectedSizeBytes, fsModule }) {
  if (error?.cause?.code !== 'ENOSPC') return error;
  let have = 0;
  try {
    have = fsModule.lstatSync(partPath).size;
  } catch (_error) {
    // Nothing was written.
  }
  error.code = 'INSUFFICIENT_DISK_SPACE';
  error.requiredBytes = Math.max(0, expectedSizeBytes - have);
  error.availableBytes = checkFreeDiskSpace({ targetPath: path.dirname(partPath), requiredBytes: Number.MAX_SAFE_INTEGER, fsModule }).availableBytes;
  const missing = error.requiredBytes - error.availableBytes;
  if (error.availableBytes !== null && missing > 0) {
    error.message = describeMissingSpace(missing);
  }
  return error;
}

/**
 * Like downloadFile, and goes on where an earlier download of the same file from the same address stopped. The checked
 * file is then at `destinationPath`. Where no part can be kept (no pin, a link on the way, another disk) it is
 * downloadFile itself.
 */
async function downloadKept({ userDataDir, onStartedAgain = null, ...options }) {
  const { url, destinationPath, expectedSha256, cancelSignal, fsModule = fs } = options;
  const name = getPartName(url, expectedSha256);
  const folder = name && userDataDir ? findPartsFolder(userDataDir, fsModule, { create: true }) : null;
  const destinationDir = path.dirname(destinationPath);
  if (!folder) return downloadFile(options);
  fsModule.mkdirSync(destinationDir, { recursive: true });
  if (fsModule.statSync(destinationDir).dev !== fsModule.statSync(folder).dev) return downloadFile(options);

  const partPath = path.join(folder, name);
  const release = await claimPart(partPath, cancelSignal);
  try {
    await fillPart({ partPath, options, onStartedAgain });
    fsModule.rmSync(destinationPath, { force: true });
    removeDownloadMeta(destinationPath, fsModule);
    try {
      fsModule.linkSync(partPath, destinationPath);
    } catch (_error) {
      // shortcut: on a disk without hard links a finished file leaves the parts, and a set-up that is stopped later
      // fetches it again. Copy it when people report that.
      await renameWithRetry(partPath, destinationPath, fsModule, cancelSignal);
    }
    removeDownloadMeta(partPath, fsModule);
    return { verifiedSha256: String(expectedSha256).toLowerCase() };
  } catch (error) {
    throw addSpaceNumbers(error, { partPath, expectedSizeBytes: Number(options.expectedSizeBytes) || 0, fsModule });
  } finally {
    release();
  }
}

/** Removes the parts that `isUnwanted(sha256, stat)` names, except those in use. `stat` is null without a part. */
function removeParts({ userDataDir, isUnwanted, shouldContinue = () => true, fsModule }) {
  const removed = [];
  const folder = userDataDir ? findPartsFolder(userDataDir, fsModule) : null;
  if (!folder) return removed;
  const names = new Set(fsModule.readdirSync(folder).filter((name) => PART_NAME.test(name)).map((name) => name.replace(/\.meta\.json$/, '')));
  for (const name of names) {
    if (!shouldContinue()) break;
    const partPath = path.join(folder, name);
    if (partsInUse.has(partPath)) continue;
    let stat = null;
    try {
      stat = fsModule.lstatSync(partPath);
    } catch (_error) {
      // Only its .meta is there.
    }
    if (!isUnwanted(PART_NAME.exec(name)[1], stat)) continue;
    removePart(partPath, fsModule);
    removed.push(name);
  }
  return removed;
}

/** The set-up of `files` ({ sha256 }) is done, or their model was removed. It never fails. */
function forgetParts({ userDataDir, files, fsModule = fs }) {
  try {
    const pins = new Set(files.map((file) => String(file.sha256).toLowerCase()));
    removeParts({ userDataDir, isUnwanted: (sha256) => pins.has(sha256), fsModule });
  } catch (error) {
    console.warn('Could not remove the parts of finished downloads:', error?.message || error);
  }
}

/** At the start: removes parts that no pin of this version knows, and those that nobody continued for 30 days. */
async function cleanUpParts({ userDataDir, knownSha256s, now = Date.now(), shouldContinue, fsModule = fs }) {
  return removeParts({
    userDataDir,
    isUnwanted: (sha256, stat) => !stat || !knownSha256s.has(sha256) || now - stat.mtimeMs > MAX_AGE_MS,
    shouldContinue,
    fsModule,
  });
}

/**
 * Adds to the progress of a set-up what the page says about a download that goes on: `continuedFromBytes`, or
 * `startedAgain` once a part was given up. The amount never starts below what is saved.
 */
function createResumeReport({ savedBytes, emit }) {
  let startedAgain = null;
  return {
    onStartedAgain: (reason) => { startedAgain = reason; },
    emit(event) {
      if (!String(event.phase).startsWith('downloading') || !(startedAgain || savedBytes > 0)) return emit(event);
      if (startedAgain) return emit({ ...event, startedAgain });
      if (event.downloadedBytes >= savedBytes) return emit({ ...event, continuedFromBytes: savedBytes });
      const { percent: _belowTheSaved, ...rest } = event;
      return emit({ ...rest, downloadedBytes: savedBytes, continuedFromBytes: savedBytes });
    },
  };
}

module.exports = {
  cleanUpParts,
  createResumeReport,
  downloadKept,
  forgetParts,
  getSavedBytes,
  leavePartBehind,
  orderBySavedBytes,
};
