'use strict';

// What an interrupted set-up of Parakeet, Qwen3-ASR or TinyASR leaves in userData.
//
// Quitting in the middle of a set-up leaves its staging folder. Quitting between the two renames
// that put a new folder in place leaves the older, working copy under its backup name:
// `<folder>.previous` (Parakeet) or `<folder>.backup-<operation id>` (Qwen3-ASR and TinyASR).
//
// The path jail is the one of the other start-up clean-ups: no link anywhere below userData, and each
// folder is checked again right before it is moved or removed. Runs in the GPU resource queue, where
// set-ups move their folders, so none of them can do that at the same time.

const defaultFs = require('fs');
const path = require('path');

const { cleanJail, createReport, resolveJail } = require('../../main-process/retired-whisper-cleanup');
const { cleanupStagingLeftovers, resolveActiveOperationIds } = require('../../main-process/parakeet-staging-cleanup');
const { renameWithRetry } = require('../../main-process/rename-retry');
const { ADAPTERS } = require('../transcription-engine-catalog');
const { QWEN3_ASR_MODELS } = require('../qwen3-asr-catalog');
const { assertSafePathInsideRoot } = require('../qwen3-asr-runtime');

const MODELS = ['ai-addons', 'models', 'transcription'];
const RUNTIMES = ['ai-addons', 'runtimes'];
const PARAKEET_BACKUP = /^(.+)\.previous$/;
const OPERATION_BACKUP = /^(.+)\.backup-[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i;

const BACKUP_FOLDERS = [
  { segments: [...MODELS, 'parakeet'], pattern: PARAKEET_BACKUP },
  { segments: [...MODELS, 'parakeet', 'vad'], pattern: PARAKEET_BACKUP },
  ...Object.values(ADAPTERS).map((id) => ({ segments: [...RUNTIMES, 'parakeet', id], pattern: PARAKEET_BACKUP })),
  ...Array.from(QWEN3_ASR_MODELS, (id) => ({ segments: [...MODELS, 'qwen3-asr', id], pattern: OPERATION_BACKUP })),
  { segments: [...RUNTIMES, 'qwen3-asr'], pattern: OPERATION_BACKUP },
  { segments: [...MODELS, 'tinyasr'], pattern: OPERATION_BACKUP },
];

/** True when every file that the set-up recorded for `dir` is there with its size. */
function isCompleteInstall(userDataDir, dir, fsModule) {
  try {
    assertSafePathInsideRoot(userDataDir, dir, { fsModule, expectDirectory: true });
    const record = JSON.parse(fsModule.readFileSync(path.join(dir, 'install.json'), 'utf8'));
    // A Qwen3-ASR runtime lists the files of its `extract` folder.
    const root = record.extractedFiles ? path.join(dir, 'extract') : dir;
    const files = record.extractedFiles || record.files;
    return files.length > 0 && files.every((file) => {
      const stat = fsModule.lstatSync(path.join(root, ...file.path.split('/')));
      return stat.isFile() && stat.size === file.sizeBytes;
    });
  } catch (_error) {
    return false;
  }
}

function isMissing(target, fsModule) {
  try {
    fsModule.lstatSync(target);
    return false;
  } catch (error) {
    if (error.code === 'ENOENT') return true;
    throw error;
  }
}

async function cleanBackupFolder(report, { segments, pattern }, { userDataDir, activeOperationIds, ...options }) {
  const { fsModule, shouldContinue } = options;
  const jail = await resolveJail(userDataDir, segments, options);
  const backups = new Map();
  if (jail.status === 'ok') {
    for (const name of (await fsModule.promises.readdir(jail.jailPath)).sort()) {
      const match = pattern.exec(name);
      if (match) backups.set(match[1], [...(backups.get(match[1]) || []), name]);
    }
  }
  const active = resolveActiveOperationIds(activeOperationIds);
  const stale = [];
  for (const [targetName, names] of backups) {
    const target = path.join(jail.jailPath, targetName);
    const pathOf = (name) => path.join(jail.jailPath, name);
    if (!active || active.size > 0) {
      report.kept.push(...names.map(pathOf));
      continue;
    }
    if (!shouldContinue()) {
      report.stopped = true;
      return;
    }
    let left = names;
    if (isMissing(target, fsModule)) {
      const best = names.find((name) => isCompleteInstall(userDataDir, pathOf(name), fsModule)) || names[0];
      try {
        assertSafePathInsideRoot(userDataDir, pathOf(best), { fsModule, expectDirectory: true });
      } catch (error) {
        report.refused.push({ path: pathOf(best), reason: error.message });
        continue;
      }
      await renameWithRetry(pathOf(best), target, fsModule);
      report.restored.push(target);
      left = names.filter((name) => name !== best);
    }
    // Next to a damaged install the backup may be the only copy that works.
    if (isCompleteInstall(userDataDir, target, fsModule)) stale.push(...left);
    else report.kept.push(...left.map(pathOf));
  }
  await cleanJail(report, jail, stale.map((name) => ({ name, kind: 'directory' })), { ...options, removeJailWhenEmpty: false });
}

/**
 * Put back backups whose own folder is missing, and remove stale backups and staging folders of the
 * engines. Idempotent. `activeOperationIds` lists (or returns) the set-ups of this process: their staging
 * folders stay, and no backup is touched while there is one. `shouldContinue` is checked before each change.
 */
async function cleanupEngineSetupLeftovers({
  userDataDir, activeOperationIds = [], platform = process.platform, fsModule = defaultFs, shouldContinue = () => true,
} = {}) {
  const report = { ...createReport(), restored: [] };
  if (!userDataDir) return report;
  const options = { userDataDir, activeOperationIds, platform, fsModule, pathModule: path, shouldContinue };
  for (const folder of BACKUP_FOLDERS) {
    if (report.stopped) break;
    try {
      await cleanBackupFolder(report, folder, options);
    } catch (error) {
      report.errors.push({ path: path.join(userDataDir, ...folder.segments), message: error.message });
    }
  }
  for (const engine of ['parakeet', 'qwen3-asr', 'tinyasr']) {
    if (report.stopped) break;
    const staging = await cleanupStagingLeftovers({ ...options, segments: ['ai-addons', 'staging', engine] });
    for (const list of ['removed', 'refused', 'errors', 'kept']) report[list].push(...staging[list]);
    report.freedBytes += staging.freedBytes;
    report.stopped = staging.stopped;
  }
  return report;
}

module.exports = { cleanupEngineSetupLeftovers };
