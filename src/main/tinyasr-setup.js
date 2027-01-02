'use strict';

// The model files of TinyASR in userData: status, set-up and Repair of one model, its removal, and the check before a
// job. Each model has a folder of its own, `<model id>/`, and all of them use the shared files beside them.
// The program comes with the app, so everything here is data, which the Microsoft Store version may download too.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const { assertEnoughDiskSpace, isAllowedDownloadUrl } = require('../ai-addon/download-helpers');
const { downloadFromSources, modelFileUrls } = require('../ai-addon/model-mirrors');
const { describeDownload, withoutSavedBytes } = require('../ai-addon/download-facts');
const { createResumeReport, downloadKept, forgetParts, getSavedBytes } = require('../ai-addon/download-parts');
const { inspectPackagedTinyAsrCli } = require('../ai-addon/tinyasr-cli-integrity');
const { directorySizeBytes } = require('./parakeet/target');
const { INSTALL_RECORD, assertSafePathInsideRoot, verifyQwen3AsrModelFiles } = require('./qwen3-asr-runtime');
const { promoteStagedDirectory, writeJsonAtomic } = require('./qwen3-asr-setup');
const { DETECTOR, ENGINE_TINYASR, LANGUAGE_DETECTOR, SHARED_PARTS, getTinyAsrModelSpec, listTinyAsrModelSpecs } = require('./tinyasr-catalog');
const { LOCK, unpackModelFile } = require('./tinyasr-model-files');

const LABEL = 'TinyASR';
const PROGRAM_DAMAGED = 'The TinyASR program that ships with AvaNevis is missing or damaged.';

// Folders whose files did not have their pinned bytes when they were read in full. The status reads only names and
// sizes, so without this it would call such a model ready.
const damagedFolders = new Set();

function fail(code, message) {
  return Object.assign(new Error(message), { code });
}

function throwIfCanceled(cancelSignal) {
  if (cancelSignal && cancelSignal.aborted) {
    throw fail('AI_ADDON_SETUP_CANCELLED', `${LABEL} setup was cancelled.`);
  }
}

function throwIfQuitCommitted(isQuitCommitted) {
  if (typeof isQuitCommitted === 'function' && isQuitCommitted()) {
    throw fail('QUIT_IN_PROGRESS', `${LABEL} setup was skipped because the app is quitting.`);
  }
}

function getTinyAsrModelsRoot(userDataDir) {
  return path.join(userDataDir, 'ai-addons', 'models', 'transcription', 'tinyasr');
}

function getTinyAsrStagingRoot(userDataDir) {
  return path.join(userDataDir, 'ai-addons', 'staging', 'tinyasr');
}

/** The folder of a model or of the detector. */
function getTinyAsrDir(userDataDir, spec) {
  return path.join(getTinyAsrModelsRoot(userDataDir), spec.id);
}

function requireModelSpec(modelId) {
  const spec = getTinyAsrModelSpec(modelId);
  if (!spec) {
    throw fail('TINYASR_SELECTION_UNAVAILABLE', `Unknown ${LABEL} model "${modelId}".`);
  }
  return spec;
}

/** The path of the program that ships with the app. Throws when it is not the one that was built. */
function requireTinyAsrProgram({ resourcesPath, platform = process.platform, fsModule = fs }) {
  const found = inspectPackagedTinyAsrCli({ platform, resourcesPath, fsModule });
  if (!found.ok) {
    throw fail('TINYASR_PROGRAM_INVALID', PROGRAM_DAMAGED);
  }
  return found.cliPath;
}

/** Reads the files of a model or of the detector in full. A job may reuse what an earlier one matched. */
async function verifyFolder(userDataDir, spec, options = {}) {
  const dir = getTinyAsrDir(userDataDir, spec);
  try {
    await verifyQwen3AsrModelFiles(dir, spec, { ...options, rootDir: userDataDir });
  } catch (error) {
    if (error.code === 'AI_ADDON_SETUP_CANCELLED') {
      throw fail(error.code, `${LABEL} verification was cancelled.`);
    }
    if (error.code !== 'QWEN3_ASR_ARTIFACT_INVALID') throw error;
    damagedFolders.add(dir);
    // The check is shared and names the other engine.
    throw fail('TINYASR_ARTIFACT_INVALID', error.message.replaceAll('Qwen3-ASR', LABEL));
  }
  damagedFolders.delete(dir);
}

/**
 * The check before a job: the program, the model and the detector are the pinned ones. Resolves with the paths that
 * the program is started with.
 */
async function verifyTinyAsrForJob({ userDataDir, resourcesPath, modelId, cancelSignal = null, fsModule = fs, reuseVerifiedHashes = false }) {
  const spec = requireModelSpec(modelId);
  const programPath = requireTinyAsrProgram({ resourcesPath, fsModule });
  // Never downloaded or removed since. A model that is there without the detector needs a Repair instead.
  if (!inspectFolder(userDataDir, spec, fsModule).installed) {
    throw fail('TINYASR_NOT_INSTALLED', 'TinyASR model is not on this computer.');
  }
  for (const part of [spec, ...SHARED_PARTS]) {
    await verifyFolder(userDataDir, part, { fsModule, cancelSignal, reuseVerifiedHashes });
  }
  return {
    programPath,
    modelPath: path.join(getTinyAsrDir(userDataDir, spec), spec.files[0].path),
    detectorPath: path.join(getTinyAsrDir(userDataDir, DETECTOR), DETECTOR.files[0].path),
  };
}

/** Whether a folder has its files with their sizes, without reading them. */
function inspectFolder(userDataDir, spec, fsModule) {
  const dir = getTinyAsrDir(userDataDir, spec);
  const options = { fsModule, code: 'TINYASR_ARTIFACT_INVALID' };
  let installed = false;
  try {
    installed = assertSafePathInsideRoot(userDataDir, dir, { ...options, expectDirectory: true }).exists;
    const valid = installed && !damagedFolders.has(dir) && spec.files.every((file) => {
      const filePath = path.join(dir, file.path);
      if (!assertSafePathInsideRoot(userDataDir, filePath, options).exists) return false;
      const stat = fsModule.lstatSync(filePath);
      return stat.isFile() && stat.size === file.sizeBytes;
    });
    return { installed, valid };
  } catch (_error) {
    // Something is there that this app did not make.
    return { installed: true, valid: false };
  }
}

const sumBytes = (files, sizeOf) => files.reduce((total, file) => total + sizeOf(file), 0);

/**
 * The pinned downloads of the parts of a model that are missing, or, without any, those of the whole lock
 * (scripts/check-pinned-downloads.js). The sizes and hashes are of the files as they are downloaded.
 */
function downloadPlan(parts = null) {
  const kindOf = (part) => {
    if (part === LANGUAGE_DETECTOR) return 'language';
    return SHARED_PARTS.includes(part) ? 'vad' : 'model';
  };
  const files = parts
    ? parts.flatMap((part) => part.files.map((file) => ({ file, kind: kindOf(part) })))
    : [...LOCK.models.map(({ file }) => ({ file, kind: 'model' })), { file: LOCK.voiceActivity, kind: 'vad' }, { file: LOCK.languageDetector, kind: 'language' }];
  return files.map(({ file, kind }) => ({
    kind,
    repository: LOCK.repository,
    revision: LOCK.revision,
    license: file === LOCK.voiceActivity ? 'MIT' : 'Apache-2.0',
    relativePath: file.packed.path,
    urls: modelFileUrls(LOCK.repository, LOCK.revision, file.packed.path),
    sizeBytes: file.packed.sizeBytes,
    sha256: file.packed.sha256,
    file,
  }));
}

/** Both the archive and the file are there while it is unpacked. 15 % more is kept free. */
function estimateFreeBytes(parts) {
  return Math.ceil(sumBytes(parts.flatMap((part) => part.files), (file) => file.sizeBytes + file.packed.sizeBytes) * 1.15);
}

function describeModel(userDataDir, spec, missingShared, { programReady, fsModule }) {
  const { installed, valid } = inspectFolder(userDataDir, spec, fsModule);
  const missing = [...(valid ? [] : [spec]), ...missingShared];
  const ready = programReady && missing.length === 0;
  let status = installed ? 'repair-required' : 'not-installed';
  if (ready) status = 'ready';
  if (!programReady) status = 'unsupported';
  const downloadFacts = ready || !programReady ? null : describeDownload(() => downloadPlan(missing), { userDataDir, fsModule });
  return {
    id: spec.id,
    languages: [...spec.languages],
    displayName: spec.displayName,
    revision: spec.revision,
    installed,
    ready,
    needsRepair: status === 'repair-required',
    status,
    // What a person sees as the size of a model has the shared files in it, which every model needs.
    modelBytes: sumBytes([spec, ...SHARED_PARTS].flatMap((part) => part.files), (file) => file.sizeBytes),
    downloadBytes: ready ? 0 : sumBytes(downloadPlan(missing), (file) => file.sizeBytes),
    requiredFreeBytes: ready ? 0 : withoutSavedBytes(estimateFreeBytes(missing), downloadFacts),
    downloadFacts,
    // Source, license and size of every file of the model, also once it is installed.
    modelFacts: describeDownload(() => downloadPlan([spec, ...SHARED_PARTS])),
  };
}

/** The state of every model. It reads names and sizes only, and the program. */
function getStatus({ userDataDir, resourcesPath, platform = process.platform, includeStorage = true, fsModule = fs }) {
  let problem = null;
  try {
    requireTinyAsrProgram({ resourcesPath, platform, fsModule });
  } catch (error) {
    problem = { code: error.code, message: error.message };
  }
  const programReady = !problem;
  const missingShared = SHARED_PARTS.filter((part) => !inspectFolder(userDataDir, part, fsModule).valid);
  const models = listTinyAsrModelSpecs().map((spec) => describeModel(userDataDir, spec, missingShared, { programReady, fsModule }));
  const installedModels = models.filter((model) => model.ready).map((model) => model.id);
  const needsRepair = models.some((model) => model.needsRepair);
  let status = 'not-installed';
  if (installedModels.length > 0) status = 'ready';
  else if (needsRepair) status = 'repair-required';
  if (!programReady) status = 'unsupported';
  return {
    ok: true,
    engine: ENGINE_TINYASR,
    status,
    supported: programReady,
    ready: status === 'ready',
    installed: models.some((model) => model.installed),
    needsRepair,
    device: 'cpu',
    ...problem,
    installedModels,
    models,
    ...(includeStorage ? { storageBytes: directorySizeBytes(getTinyAsrModelsRoot(userDataDir), fsModule) } : {}),
  };
}

/** Downloads one file, checks it, unpacks it into the staged folder and checks it again. */
async function stageFile({ entry, stageDir, downloadDir, unreachableSources, setup, report }) {
  const { downloader, userDataDir, cancelSignal, isQuitCommitted, fsModule } = setup;
  throwIfQuitCommitted(isQuitCommitted);
  throwIfCanceled(cancelSignal);
  for (const url of entry.urls) {
    if (!isAllowedDownloadUrl(url)) {
      throw fail('TINYASR_SETUP_INVALID', `Download URL is not on the allowlist: ${url}`);
    }
  }
  const packedPath = path.join(downloadDir, path.basename(entry.relativePath));
  report.downloading({ downloadedBytes: 0 });
  await downloadFromSources(downloader, {
    userDataDir,
    onStartedAgain: report.startedAgain,
    urls: entry.urls,
    unreachableSources,
    destinationPath: packedPath,
    expectedSizeBytes: entry.sizeBytes,
    expectedSha256: entry.sha256,
    cancelSignal,
    fsModule,
    onProgress: (progress) => report.downloading(progress || {}),
  });
  throwIfCanceled(cancelSignal);
  report.finished(entry.sizeBytes);
  try {
    // It reads the archive again and refuses one that is not the pinned one, whatever the download said.
    await unpackModelFile(packedPath, path.join(stageDir, entry.file.path), entry.file, { signal: cancelSignal || undefined });
  } catch (error) {
    throwIfCanceled(cancelSignal);
    if (error.code !== 'TINYASR_MODEL_DAMAGED') throw error;
    throw fail('TINYASR_ARTIFACT_INVALID', error.message);
  }
  await fsModule.promises.rm(packedPath, { force: true });
}

function createReport({ onProgress, spec, totalBytes, savedBytes = 0 }) {
  let completedBytes = 0;
  const resume = createResumeReport({ savedBytes, emit: (event) => onProgress?.(event) });
  const emit = (phase, percent, message, extra = {}) => resume.emit({
    phase, percent, message, modelId: spec.id, downloadedBytes: completedBytes, totalBytes, ...extra,
  });
  return {
    emit,
    startedAgain: resume.onStartedAgain,
    finished: (bytes) => { completedBytes += bytes; },
    downloading: ({ downloadedBytes, downloaded, speedBytesPerSec, etaSeconds }) => {
      const bytes = Math.min(totalBytes, completedBytes + Math.max(0, Number(downloadedBytes ?? downloaded) || 0));
      emit('downloading-model', totalBytes > 0 ? Math.round((bytes / totalBytes) * 85) : 0, `Downloading ${spec.displayName}…`, {
        downloadedBytes: bytes, speedBytesPerSec, etaSeconds,
      });
    },
  };
}

/** The parts that are not in place with their pinned bytes. Every file that is there is read in full. */
async function findMissingParts({ userDataDir, parts, cancelSignal, fsModule }) {
  const missing = [];
  for (const part of parts) {
    const dir = getTinyAsrDir(userDataDir, part);
    const jail = { fsModule, code: 'TINYASR_SETUP_INVALID', expectDirectory: true };
    if (assertSafePathInsideRoot(userDataDir, dir, jail).exists) {
      await verifyFolder(userDataDir, part, { fsModule, cancelSignal }).catch(() => { missing.push(part); });
    } else {
      missing.push(part);
    }
  }
  // A cancel also makes the checks above fail, which must not look like a damaged install.
  throwIfCanceled(cancelSignal);
  return missing;
}

/** Downloads and checks the parts, each into its own folder below `stageRoot`, with its install record. */
async function stageParts({ parts, stageRoot, setup, report }) {
  const { cancelSignal, fsModule } = setup;
  const downloadDir = path.join(stageRoot, 'downloads');
  if (parts.length > 0) fsModule.mkdirSync(downloadDir, { recursive: true });
  const unreachableSources = new Set();
  for (const part of parts) {
    const stageDir = path.join(stageRoot, part.id);
    fsModule.mkdirSync(stageDir, { recursive: true });
    for (const entry of downloadPlan([part])) {
      await stageFile({ entry, stageDir, downloadDir, unreachableSources, setup, report });
    }
    await writeJsonAtomic(path.join(stageDir, INSTALL_RECORD), {
      schemaVersion: 1,
      modelId: part.id,
      revision: part.revision,
      files: part.files.map(({ path: name, sizeBytes, sha256 }) => ({ path: name, sizeBytes, sha256 })),
    }, fsModule, cancelSignal);
  }
}

/** The folder where one operation keeps its downloads until they are in place. */
function resolveStageRoot({ userDataDir, operationId, fsModule }) {
  const stageRoot = path.join(getTinyAsrStagingRoot(userDataDir), operationId);
  assertSafePathInsideRoot(userDataDir, stageRoot, { fsModule, code: 'TINYASR_SETUP_INVALID', expectDirectory: true });
  return stageRoot;
}

/** What cannot be deleted now is removed at the next start. */
const removeStageRoot = (stageRoot, fsModule) => fsModule.promises
  .rm(stageRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => {});

/**
 * Sets up or repairs one model: what is missing or damaged is downloaded, checked, unpacked, checked again and tried
 * with the program. Only then does it take its place, in one rename for each folder. `runSmokeValidation` starts the
 * program; `runPromotion` waits until no model runs.
 */
async function setupTinyAsr({
  userDataDir, resourcesPath, modelId, onProgress = null, cancelSignal = null, isQuitCommitted = null,
  runPromotion = ({ action }) => action(), runSmokeValidation, downloader = downloadKept, fsModule = fs,
  operationId = crypto.randomUUID(),
}) {
  throwIfQuitCommitted(isQuitCommitted);
  throwIfCanceled(cancelSignal);
  const spec = requireModelSpec(modelId);
  // Without the program a model is of no use, so nothing is downloaded for it.
  const programPath = requireTinyAsrProgram({ resourcesPath, fsModule });
  const missing = await findMissingParts({ userDataDir, parts: [spec, ...SHARED_PARTS], cancelSignal, fsModule });

  const plan = downloadPlan(missing);
  const savedBytes = getSavedBytes({ userDataDir, files: plan, fsModule });
  const report = createReport({ onProgress, spec, totalBytes: sumBytes(plan, (entry) => entry.sizeBytes), savedBytes });
  const stageRoot = resolveStageRoot({ userDataDir, operationId, fsModule });
  if (missing.length > 0) {
    assertEnoughDiskSpace({
      targetPath: userDataDir, requiredBytes: estimateFreeBytes(missing) - savedBytes, label: `${spec.displayName} setup`, fsModule,
    });
  }

  const stagedDir = (part) => path.join(stageRoot, part.id);
  const currentPath = (part) => path.join(missing.includes(part) ? stagedDir(part) : getTinyAsrDir(userDataDir, part), part.files[0].path);
  const setup = { downloader, userDataDir, cancelSignal, isQuitCommitted, fsModule };
  let promotions = [];
  try {
    await stageParts({ parts: missing, stageRoot, setup, report });

    await runPromotion({
      cancelSignal,
      onWaiting: () => report.emit('waiting-for-validation', 94, `Waiting for active AI work to finish before testing ${spec.displayName}…`),
      action: async () => {
        report.emit('validating', 96, `Testing ${spec.displayName}…`);
        await runSmokeValidation({
          programPath, modelPath: currentPath(spec), detectorPath: currentPath(DETECTOR), modelId: spec.id, cancelSignal,
        });
        throwIfQuitCommitted(isQuitCommitted);
        throwIfCanceled(cancelSignal);
        for (const part of missing) {
          promotions.push(await promoteStagedDirectory(
            userDataDir, stagedDir(part), getTinyAsrDir(userDataDir, part), operationId, fsModule, cancelSignal, 'TINYASR_SETUP_INVALID',
          ));
        }
        // Every part is in place. From here on a failure must not roll the finished install back.
        const finished = promotions;
        promotions = [];
        for (const part of missing) damagedFolders.delete(getTinyAsrDir(userDataDir, part));
        for (const promotion of finished) promotion.commit();
      },
    });
    forgetParts({ userDataDir, files: plan, fsModule });
    return { ok: true, engine: ENGINE_TINYASR, modelId: spec.id, revision: spec.revision };
  } catch (error) {
    for (const promotion of promotions.reverse()) await promotion.rollback();
    throwIfCanceled(cancelSignal);
    throw error;
  } finally {
    await removeStageRoot(stageRoot, fsModule);
  }
}

const isBackupOf = (name, id) => name.startsWith(`${id}.backup-`);

/** Removes one model, and the shared files with the last one. Nothing is followed out of userData. */
function removeTinyAsrModel({ userDataDir, modelId, fsModule = fs }) {
  const spec = requireModelSpec(modelId);
  const root = getTinyAsrModelsRoot(userDataDir);
  const jail = { fsModule, code: 'TINYASR_REMOVE_REFUSED', expectDirectory: true };
  forgetParts({ userDataDir, files: downloadPlan([spec]), fsModule });
  if (!assertSafePathInsideRoot(userDataDir, root, jail).exists) {
    return { ok: true, removedModels: [], removedShared: [] };
  }
  const removeFolder = (id) => {
    const names = fsModule.readdirSync(root).filter((name) => name === id || isBackupOf(name, id));
    for (const name of names) {
      const { resolvedTarget } = assertSafePathInsideRoot(userDataDir, path.join(root, name), jail);
      fsModule.rmSync(resolvedTarget, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
    damagedFolders.delete(path.join(root, id));
    return names.length > 0;
  };
  const removed = removeFolder(spec.id);
  // The folder of a model that only another version of the app knows needs the shared files too.
  const isLast = !fsModule.readdirSync(root).some((name) => name.startsWith('tinyasr-'));
  const removedShared = isLast ? SHARED_PARTS.filter((part) => removeFolder(part.id)).map((part) => part.id) : [];
  if (fsModule.readdirSync(root).length === 0) fsModule.rmdirSync(root);
  return { ok: true, removedModels: removed ? [spec.id] : [], removedShared };
}

module.exports = {
  createReport,
  downloadPlan,
  estimateFreeBytes,
  findMissingParts,
  getStatus,
  getTinyAsrDir,
  getTinyAsrModelsRoot,
  getTinyAsrStagingRoot,
  inspectFolder,
  removeStageRoot,
  removeTinyAsrModel,
  requireTinyAsrProgram,
  resolveStageRoot,
  setupTinyAsr,
  stageParts,
  sumBytes,
  verifyFolder,
  verifyTinyAsrForJob,
};
