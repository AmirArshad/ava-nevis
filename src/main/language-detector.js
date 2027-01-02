'use strict';

// The two small files behind "This may not be <language>": what tells the language, and what finds speech for it. They
// come with every set-up or Repair of a transcription model and go with the last one. No model needs them: when they
// are missing, damaged or could not be downloaded, the model stays ready and there is only no warning. Somebody whose
// models came from an earlier version gets them alone, from "Update your models".

const path = require('path');

const { assertEnoughDiskSpace } = require('../ai-addon/download-helpers');
const { describeDownload, joinDownloadFacts, withoutSavedBytes } = require('../ai-addon/download-facts');
const { downloadKept, forgetParts, getSavedBytes } = require('../ai-addon/download-parts');
const { directorySizeBytes } = require('./parakeet/target');
const { assertSafePathInsideRoot } = require('./qwen3-asr-runtime');
const { promoteStagedDirectory } = require('./qwen3-asr-setup');
const { ENGINE_TINYASR, LANGUAGE_DETECTOR, SHARED_PARTS } = require('./tinyasr-catalog');
const {
  createReport, downloadPlan, estimateFreeBytes, findMissingParts, getTinyAsrDir, getTinyAsrModelsRoot, inspectFolder,
  removeStageRoot, requireTinyAsrProgram, resolveStageRoot, stageParts, sumBytes, verifyFolder,
} = require('./tinyasr-setup');

const [LANGUAGE_FILE, SPEECH_FILE] = LANGUAGE_DETECTOR.files;
const INSTALLED_BYTES = sumBytes(LANGUAGE_DETECTOR.files, (file) => file.sizeBytes);
const DOWNLOAD_BYTES = sumBytes(LANGUAGE_DETECTOR.files, (file) => file.packed.sizeBytes);

// What is beside the models of an engine: files that a model needs, and what was found out about the device.
const NO_MODELS = new Set(['vad', 'device', LANGUAGE_DETECTOR.id, ...SHARED_PARTS.map((part) => part.id)]);

/** Whether files of a transcription model of any engine or version are on the device. In doubt there are some. */
function hasTranscriptionModel(userDataDir, fsModule) {
  const root = path.dirname(getTinyAsrModelsRoot(userDataDir));
  return ['parakeet', 'qwen3-asr', 'tinyasr'].some((engine) => {
    let names;
    try {
      names = fsModule.readdirSync(path.join(root, engine));
    } catch (error) {
      return error.code !== 'ENOENT';
    }
    return names.some((name) => !NO_MODELS.has(name) && !name.startsWith(`${LANGUAGE_DETECTOR.id}.`)
      && directorySizeBytes(path.join(root, engine, name), fsModule) > 0);
  });
}

function createLanguageDetector({ getUserDataDir, getResourcesPath, fsModule, downloader = downloadKept }) {
  const describeFiles = () => describeDownload(() => downloadPlan([LANGUAGE_DETECTOR]), { userDataDir: getUserDataDir(), fsModule });
  /** Whether the files are there with their sizes, and were not found damaged. */
  const isInstalled = () => inspectFolder(getUserDataDir(), LANGUAGE_DETECTOR, fsModule).valid;

  /** Throws when the program or one of the files is not the pinned one. Resolves with their paths. */
  async function verify({ cancelSignal = null } = {}) {
    const userDataDir = getUserDataDir();
    const programPath = requireTinyAsrProgram({ resourcesPath: getResourcesPath(), fsModule });
    await verifyFolder(userDataDir, LANGUAGE_DETECTOR, { fsModule, cancelSignal, reuseVerifiedHashes: true });
    const dir = getTinyAsrDir(userDataDir, LANGUAGE_DETECTOR);
    return {
      programPath,
      languagePath: path.join(dir, LANGUAGE_FILE.path),
      speechPath: path.join(dir, SPEECH_FILE.path),
      sha256: LANGUAGE_FILE.sha256,
    };
  }

  async function downloadMissing({ operationId, cancelSignal, isQuitCommitted, onProgress, runPromotion = ({ action }) => action() }) {
    const userDataDir = getUserDataDir();
    requireTinyAsrProgram({ resourcesPath: getResourcesPath(), fsModule });
    const parts = await findMissingParts({ userDataDir, parts: [LANGUAGE_DETECTOR], cancelSignal, fsModule });
    if (parts.length === 0) return;
    const files = downloadPlan(parts);
    const savedBytes = getSavedBytes({ userDataDir, files, fsModule });
    assertEnoughDiskSpace({
      targetPath: userDataDir, requiredBytes: estimateFreeBytes(parts) - savedBytes, label: LANGUAGE_DETECTOR.displayName, fsModule,
    });
    const stageRoot = resolveStageRoot({ userDataDir, operationId, fsModule });
    try {
      const report = createReport({ onProgress, spec: LANGUAGE_DETECTOR, totalBytes: DOWNLOAD_BYTES, savedBytes });
      await stageParts({ parts, stageRoot, setup: { downloader, userDataDir, cancelSignal, isQuitCommitted, fsModule }, report });
      // After a model no slot is needed: a job never starts the program with files that are not in place and whole.
      await runPromotion({
        onWaiting: () => report.emit('waiting-for-validation', 94, 'Waiting for active AI work to finish…'),
        action: async () => {
          const promotion = await promoteStagedDirectory(
            userDataDir, path.join(stageRoot, LANGUAGE_DETECTOR.id), getTinyAsrDir(userDataDir, LANGUAGE_DETECTOR),
            operationId, fsModule, cancelSignal, 'TINYASR_SETUP_INVALID',
          );
          promotion.commit();
        },
      });
      await verifyFolder(userDataDir, LANGUAGE_DETECTOR, { fsModule });
      forgetParts({ userDataDir, files, fsModule });
    } finally {
      await removeStageRoot(stageRoot, fsModule);
    }
  }

  /** The files alone, for somebody whose models are fine. It fails like the set-up of a model. */
  async function setUp(options) {
    if (!hasTranscriptionModel(getUserDataDir(), fsModule)) {
      throw Object.assign(new Error('No transcription model is on this computer, so the language check is not needed.'), { code: 'LANGUAGE_CHECK_NOT_NEEDED' });
    }
    await downloadMissing(options);
  }

  /** Downloads what is missing or damaged, after a model was set up. It never fails: the model is good without it. */
  async function install(options) {
    try {
      await downloadMissing(options);
    } catch (error) {
      console.warn('The files of the language check were not set up:', error.message);
    }
  }

  /** Removes the files when no transcription model is left. It never fails. */
  function removeWhenUnused() {
    try {
      const userDataDir = getUserDataDir();
      if (hasTranscriptionModel(userDataDir, fsModule)) return;
      forgetParts({ userDataDir, files: downloadPlan([LANGUAGE_DETECTOR]), fsModule });
      const root = getTinyAsrModelsRoot(userDataDir);
      const jail = { fsModule, code: 'TINYASR_REMOVE_REFUSED', expectDirectory: true };
      if (!assertSafePathInsideRoot(userDataDir, root, jail).exists) return;
      for (const name of fsModule.readdirSync(root)) {
        if (name !== LANGUAGE_DETECTOR.id && !name.startsWith(`${LANGUAGE_DETECTOR.id}.backup-`)) continue;
        const { resolvedTarget } = assertSafePathInsideRoot(userDataDir, path.join(root, name), jail);
        fsModule.rmSync(resolvedTarget, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      }
      if (fsModule.readdirSync(root).length === 0) fsModule.rmdirSync(root);
    } catch (error) {
      console.warn('The files of the language check were not removed:', error.message);
    }
  }

  const canComeAlong = () => {
    try {
      requireTinyAsrProgram({ resourcesPath: getResourcesPath(), fsModule });
      return true;
    } catch (_error) {
      return false;
    }
  };

  /** In the words of a model's status. 'unknown' is a folder that cannot be read: its files can be there. */
  function readState() {
    if (!canComeAlong()) return 'unsupported';
    const userDataDir = getUserDataDir();
    const { installed, valid } = inspectFolder(userDataDir, LANGUAGE_DETECTOR, fsModule);
    if (valid) return 'ready';
    const dir = getTinyAsrDir(userDataDir, LANGUAGE_DETECTOR);
    for (const target of [dir, ...LANGUAGE_DETECTOR.files.map((file) => path.join(dir, file.path))]) {
      try {
        fsModule.lstatSync(target);
      } catch (error) {
        if (!['ENOENT', 'ENOTDIR'].includes(error.code)) return 'unknown';
      }
    }
    return installed ? 'repair-required' : 'not-installed';
  }

  /** What a set-up of these files alone would fetch. */
  function describeOwn() {
    const status = readState();
    const isNeeded = ['not-installed', 'repair-required'].includes(status);
    const downloadFacts = isNeeded ? describeFiles() : null;
    return {
      status,
      downloadFacts,
      requiredFreeBytes: isNeeded ? withoutSavedBytes(estimateFreeBytes([LANGUAGE_DETECTOR]), downloadFacts) : 0,
    };
  }

  /**
   * The status of an engine with the size of these files in it, as a set-up or Repair would fetch them now. It never
   * changes whether a model is ready. A ready model offers no download, so what its Repair would fetch is in `repairFacts`.
   * The status of TinyASR, which every build has and which is read anew each time, has their own state in `languageCheck`.
   */
  function addTo(answer) {
    if (!answer || typeof answer !== 'object') return answer;
    const status = answer.engine === ENGINE_TINYASR && Array.isArray(answer.models) ? { ...answer, languageCheck: describeOwn() } : answer;
    const installed = isInstalled();
    if (!installed && !canComeAlong()) return status;
    const facts = installed ? null : describeFiles();
    const freeBytes = installed ? 0 : withoutSavedBytes(estimateFreeBytes([LANGUAGE_DETECTOR]), facts);
    const plus = (entry, key, bytes) => (entry[key] > 0 && bytes > 0 ? { [key]: entry[key] + bytes } : {});
    const describe = (entry) => {
      const isReady = entry.ready === true || entry.status === 'ready';
      const downloads = facts && entry.downloadFacts;
      return {
        ...entry,
        ...(downloads ? { downloadFacts: joinDownloadFacts(entry.downloadFacts, facts) } : {}),
        ...(facts && isReady ? { repairFacts: joinDownloadFacts(entry.repairFacts, facts) } : {}),
        ...(downloads ? { ...plus(entry, 'downloadBytes', DOWNLOAD_BYTES), ...plus(entry, 'requiredFreeBytes', freeBytes) } : {}),
        // The size of a model has every file in it that came with it.
        ...(installed || !isReady ? plus(entry, 'modelBytes', INSTALLED_BYTES) : {}),
      };
    };
    return {
      ...describe(status),
      // TinyASR measures the folder where these files are.
      ...(installed && status.engine !== ENGINE_TINYASR ? plus(status, 'storageBytes', INSTALLED_BYTES) : {}),
      ...(Array.isArray(status.models) ? { models: status.models.map(describe) } : {}),
      ...(Array.isArray(status.availableAdapters) ? { availableAdapters: status.availableAdapters.map(describe) } : {}),
    };
  }

  return { addTo, install, isInstalled, removeWhenUnused, setUp, verify };
}

module.exports = { createLanguageDetector };
