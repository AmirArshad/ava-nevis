'use strict';

// The files of the copy that lets Parakeet start faster on the processor.
//
// It is the int8 model as ONNX Runtime optimized it on this computer, so the catalog has no checksum for it. The
// record beside it has: it shows that the files are still those this app made and tested here. It does not show
// who wrote them, because the record is as writable as they are. So the copy never stands for the pinned files:
// those are checked before each job as ever, and at any doubt here they are the ones that are loaded.
//
// Everything lies inside the folder of the pinned model, and goes with it: Repair, Remove, a new model revision.

const fs = require('fs');
const path = require('path');
const { createHash } = require('node:crypto');
const catalog = require('../transcription-engine-catalog');
const { hashFileSha256, isCpuParakeetAdapter } = require('../parakeet-runtime');
const { renameWithRetry, renameWithRetrySync } = require('../../main-process/rename-retry');
const { modelDir } = require('./target');

const START_COPY_DIR = 'start-copy';
const KEPT_DIR = 'copy';
const RECORD = 'record.json';
const MAKING = /^making-[0-9a-f-]{36}$/;
/** Raise it with FORMAT in backend/transcription/parakeet_start_copy.py, or when the record changes. */
const FORMAT = 1;
const GRAPHS = ['encoder-model.int8.onnx', 'decoder_joint-model.int8.onnx'];
const BESIDE = ['config.json', 'vocab.txt'];
const VERDICTS = ['kept', 'no-gain', 'different', 'failed'];
const MAX_RECORD_BYTES = 64 * 1024;
const SHA256 = /^[0-9a-f]{64}$/;

// Checksums that this process has verified, by path. A record on disk is never taken as such a proof.
const verified = new Map();

const startCopyDir = (modelPath) => path.join(modelPath, START_COPY_DIR);
const keptDir = (modelPath) => path.join(startCopyDir(modelPath), KEPT_DIR);

function refuse(message) {
  return Object.assign(new Error(message), { code: 'PARAKEET_START_COPY_INVALID' });
}

/** What the copy depends on and the app knows: the pinned files, the runtime lock and the kind of system. */
function startCopyPins({ adapterId, lock, platform, arch }) {
  return createHash('sha256').update(JSON.stringify([
    FORMAT, adapterId, lock.lockDigest, platform, arch, lock.model.revision, lock.model.files.map((file) => [file.path, file.sha256]),
  ])).digest('hex');
}

const supportsStartCopy = ({ adapterId, modelId }) => isCpuParakeetAdapter(adapterId) && modelId === catalog.PARAKEET_MODEL_ID;

/** Throws unless `dir` is a folder itself, reached through no link below the model folder. */
function assertRealDirectory(modelPath, dir, fsModule) {
  const expected = path.join(fsModule.realpathSync(modelPath), path.relative(modelPath, dir));
  if (!fsModule.lstatSync(dir).isDirectory() || fsModule.realpathSync(dir) !== expected) {
    throw refuse('The folder of the start copy is not a folder of its own.');
  }
}

/** Throws unless it is a file that only this one name leads to. */
function statOwnFile(filePath, fsModule) {
  const stat = fsModule.lstatSync(filePath);
  if (!stat.isFile() || stat.nlink !== 1) throw refuse('A file of the start copy is not a file of its own.');
  return stat;
}

function isRecord(record) {
  return Boolean(record) && SHA256.test(record.pins) && SHA256.test(record.machine)
    && Number.isInteger(record.attempts) && record.attempts >= 0
    && (record.verdict === null || VERDICTS.includes(record.verdict))
    && (record.verdict !== 'kept' || (Array.isArray(record.files)
      && record.files.map((file) => file?.name).sort().join() === [...GRAPHS, ...BESIDE].sort().join()
      && record.files.every((file) => SHA256.test(file.sha256) && Number.isInteger(file.sizeBytes) && file.sizeBytes > 0)));
}

/** The record, or null when there is none that can be used. */
function readRecord(modelPath, fsModule = fs) {
  try {
    const dir = startCopyDir(modelPath);
    assertRealDirectory(modelPath, dir, fsModule);
    const file = path.join(dir, RECORD);
    if (statOwnFile(file, fsModule).size > MAX_RECORD_BYTES) return null;
    const record = JSON.parse(fsModule.readFileSync(file, 'utf8'));
    return isRecord(record) ? record : null;
  } catch (_error) {
    return null;
  }
}

/** Also called while the app quits, so it must not wait for anything. */
function writeRecord(modelPath, record, fsModule = fs) {
  const dir = startCopyDir(modelPath);
  try {
    fsModule.mkdirSync(dir);
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
  assertRealDirectory(modelPath, dir, fsModule);
  const unfinished = path.join(dir, `${RECORD}.tmp`);
  fsModule.rmSync(unfinished, { recursive: true, force: true });
  fsModule.writeFileSync(unfinished, JSON.stringify(record), { flag: 'wx', mode: 0o600 });
  renameWithRetrySync(unfinished, path.join(dir, RECORD), fsModule);
}

const removeTree = (target, fsModule) => fsModule.promises.rm(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });

/** Removes what an unfinished job left and, unless `keepsCopy`, the copy. A link is removed, never what it leads to. */
async function removeStartCopyFiles(modelPath, { keepsCopy = false, fsModule = fs } = {}) {
  const dir = startCopyDir(modelPath);
  try {
    assertRealDirectory(modelPath, dir, fsModule);
  } catch (_error) {
    await removeTree(dir, fsModule);
    return;
  }
  for (const name of await fsModule.promises.readdir(dir)) {
    if (name === RECORD || (keepsCopy && name === KEPT_DIR)) continue;
    await removeTree(path.join(dir, name), fsModule);
  }
}

/** Removes the copy and all that is known about it, so that it is made again when that pays. */
async function forgetStartCopy(modelPath, fsModule = fs) {
  await removeTree(startCopyDir(modelPath), fsModule);
}

async function createMakingDir(modelPath, id, fsModule = fs) {
  const dir = path.join(startCopyDir(modelPath), `making-${id}`);
  await fsModule.promises.mkdir(dir);
  assertRealDirectory(modelPath, dir, fsModule);
  return dir;
}

/** Checksums of a copy that was just made. Throws when a file that must stay as it is pinned has changed. */
async function describeMadeCopy(makingDir, { lock, signal, fsModule = fs }) {
  const files = [];
  for (const name of [...GRAPHS, ...BESIDE]) {
    const filePath = path.join(makingDir, name);
    const stat = statOwnFile(filePath, fsModule);
    files.push({ name, sizeBytes: stat.size, sha256: await hashFileSha256(filePath, fsModule, signal) });
  }
  assertPinnedBeside(files, lock);
  return files;
}

function assertPinnedBeside(files, lock) {
  for (const name of BESIDE) {
    const pinned = lock.model.files.find((file) => file.path === name);
    if (files.find((file) => file.name === name)?.sha256 !== pinned?.sha256) throw refuse(`${name} of the start copy is not the pinned one.`);
  }
}

/** Moves a made and measured copy into place as a whole, then writes the record that makes it count. */
async function keepStartCopy(modelPath, makingDir, record, fsModule = fs) {
  const kept = keptDir(modelPath);
  await removeTree(kept, fsModule);
  await renameWithRetry(makingDir, kept, fsModule);
  writeRecord(modelPath, record, fsModule);
}

/** Resolves with the folder of the kept copy when its files are those of the record. Throws at any doubt. */
async function verifyStartCopy(modelPath, record, { lock, signal = null, fsModule = fs }) {
  const dir = keptDir(modelPath);
  assertRealDirectory(modelPath, dir, fsModule);
  assertPinnedBeside(record.files, lock);
  if (fsModule.readdirSync(dir).length !== record.files.length) throw refuse('The start copy has files that do not belong to it.');
  for (const file of record.files) {
    const filePath = path.join(dir, file.name);
    const stat = statOwnFile(filePath, fsModule);
    const fingerprint = [stat.size, stat.mtimeMs, stat.ctimeMs, stat.ino, file.sha256].join(':');
    if (stat.size !== file.sizeBytes) throw refuse('A file of the start copy has another size.');
    if (verified.get(filePath) === fingerprint) continue;
    verified.delete(filePath);
    const actual = await hashFileSha256(filePath, fsModule, signal);
    const after = statOwnFile(filePath, fsModule);
    if (actual !== file.sha256 || after.mtimeMs !== stat.mtimeMs || after.ctimeMs !== stat.ctimeMs || after.size !== stat.size) {
      throw refuse('A file of the start copy has changed.');
    }
    verified.set(filePath, fingerprint);
  }
  return dir;
}

/** At the start of the app: what a job that could not end left, and a copy for another app, model or system. */
async function cleanStartCopyLeftovers({ userDataDir, platform = process.platform, arch = process.arch, fsModule = fs }) {
  const adapterId = catalog.getBaseAdapterId({ platform, arch });
  if (!isCpuParakeetAdapter(adapterId)) return;
  const { lock, artifactRevision, executionPrecision } = catalog.getAdapterSpec(adapterId);
  const modelPath = modelDir(userDataDir, artifactRevision, executionPrecision);
  try {
    fsModule.lstatSync(startCopyDir(modelPath));
  } catch (_error) {
    return;
  }
  const record = readRecord(modelPath, fsModule);
  if (record?.pins !== startCopyPins({ adapterId, lock, platform, arch })) await forgetStartCopy(modelPath, fsModule);
  else await removeStartCopyFiles(modelPath, { keepsCopy: record.verdict === 'kept', fsModule });
}

module.exports = {
  GRAPHS,
  KEPT_DIR,
  MAKING,
  START_COPY_DIR,
  cleanStartCopyLeftovers,
  createMakingDir,
  describeMadeCopy,
  forgetStartCopy,
  keepStartCopy,
  keptDir,
  readRecord,
  removeStartCopyFiles,
  startCopyDir,
  startCopyPins,
  supportsStartCopy,
  verifyStartCopy,
  writeRecord,
};
