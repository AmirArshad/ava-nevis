'use strict';

// Leftovers of the retired Linux managed CUDA 12 runtime (removed in v0.5.0,
// slice H-7). Linux Speaker ID and Summaries & Chat use the NVIDIA driver
// directly, so AvaNevis no longer installs or repairs this runtime.
//
// Jail: userData/ai-addons/cuda (same path-jail rules as the H-4 Whisper
// cleanup: no link anywhere below userData, real path must match, each target
// re-verified right before removal). Only exact names are touched:
//
// - `wheelhouse`, `wheel-stage-*`, `python.staging-*`, `python.tombstone-*`:
//   wheel downloads and interrupted install/uninstall leftovers. Nothing reads
//   them, so they are always removed.
// - `python`: the managed CUDA 12 tree. Legacy pre-H-6 Summaries & Chat
//   runtimes (CUDA 12 llama.cpp builds) still load it until Repair moves them
//   to CUDA 13, so it is removed only when none of those runtimes is on disk.
//   Repair and model removal delete those runtime folders, so the next start
//   after Repair removes the tree.
//
// Anything else (for example `windows`, owned by the Whisper cleanup) is kept
// and reported. The jail folder itself is removed only when it ends up empty.

const defaultFs = require('fs');
const defaultPath = require('path');

const { cleanJail, createReport, resolveJail } = require('./retired-whisper-cleanup');

const LINUX_CUDA_JAIL_SEGMENTS = Object.freeze(['ai-addons', 'cuda']);
const LINUX_CUDA_RUNTIME_DIR_NAME = 'python';
const LINUX_CUDA_WHEELHOUSE_DIR_NAME = 'wheelhouse';
const LINUX_CUDA_RECOVERY_DIR_PATTERN = /^(?:wheel-stage-[^/\\]+|python\.(?:staging|tombstone)-[^/\\]+)$/;

function listLegacyCuda12SummaryRuntimeIds(catalog) {
  const { isLegacyCuda12SummaryRuntime } = require('../ai-addon-state');
  const summary = catalog && catalog.summary ? catalog.summary : {};
  const ids = new Set();
  for (const [key, value] of Object.entries(summary)) {
    if (!/[Rr]untimeArtifacts$/.test(key) || !value || typeof value !== 'object') continue;
    const artifact = value['linux-x64'];
    if (artifact && artifact.id && isLegacyCuda12SummaryRuntime(artifact)) {
      ids.add(artifact.id);
    }
  }
  return [...ids].sort();
}

/**
 * True when any legacy CUDA 12 Summaries & Chat runtime is on disk: a shared
 * runtime folder under ai-addons/runtimes/llama-cpp or a pre-shared per-model
 * runtime folder. Errs on the side of true (keep the managed tree).
 */
function hasLegacyCuda12SummaryRuntime({
  userDataDir,
  catalog,
  fsModule = defaultFs,
  pathModule = defaultPath,
} = {}) {
  try {
    const { AI_MODEL_CATALOG } = require('../ai-addon-state');
    const resolvedCatalog = catalog || AI_MODEL_CATALOG;
    const addonRoot = pathModule.join(userDataDir, 'ai-addons');
    for (const runtimeId of listLegacyCuda12SummaryRuntimeIds(resolvedCatalog)) {
      if (fsModule.existsSync(pathModule.join(addonRoot, 'runtimes', 'llama-cpp', runtimeId))) {
        return true;
      }
    }
    const summaryModelsDir = pathModule.join(addonRoot, 'models', 'summary');
    if (fsModule.existsSync(summaryModelsDir)) {
      for (const modelDir of fsModule.readdirSync(summaryModelsDir)) {
        if (fsModule.existsSync(pathModule.join(summaryModelsDir, modelDir, 'runtime', 'linux-x64'))) {
          return true;
        }
      }
    }
    return false;
  } catch (_error) {
    return true;
  }
}

/**
 * Remove leftovers of the retired Linux managed CUDA 12 runtime. Idempotent; a
 * profile with nothing to clean returns an empty report. `shouldContinue` is
 * checked before every removal (quit, new work). Linux only.
 */
async function cleanupRetiredLinuxCudaArtifacts({
  userDataDir,
  platform = process.platform,
  catalog = null,
  fsModule = defaultFs,
  pathModule = defaultPath,
  shouldContinue = () => true,
} = {}) {
  const report = createReport();
  report.keptManagedRuntimeForLegacySummaries = false;
  if (platform !== 'linux' || !userDataDir) {
    return report;
  }
  const options = { fsModule, pathModule, platform };
  try {
    const jail = await resolveJail(userDataDir, LINUX_CUDA_JAIL_SEGMENTS, options);
    let entries = [];
    if (jail.status === 'ok') {
      const legacySummaries = hasLegacyCuda12SummaryRuntime({ userDataDir, catalog, fsModule, pathModule });
      const names = await fsModule.promises.readdir(jail.jailPath);
      for (const name of names.sort()) {
        if (name === LINUX_CUDA_WHEELHOUSE_DIR_NAME || LINUX_CUDA_RECOVERY_DIR_PATTERN.test(name)) {
          entries.push({ name, kind: 'directory' });
        } else if (name === LINUX_CUDA_RUNTIME_DIR_NAME && !legacySummaries) {
          entries.push({ name, kind: 'directory' });
        } else {
          if (name === LINUX_CUDA_RUNTIME_DIR_NAME) {
            report.keptManagedRuntimeForLegacySummaries = true;
          }
          report.kept.push(pathModule.join(jail.jailPath, name));
        }
      }
      // Remove the active tree last so an interrupted run leaves only
      // recovery leftovers, never a half-removed tree beside them.
      entries = [
        ...entries.filter((entry) => entry.name !== LINUX_CUDA_RUNTIME_DIR_NAME),
        ...entries.filter((entry) => entry.name === LINUX_CUDA_RUNTIME_DIR_NAME),
      ];
    }
    await cleanJail(report, jail, entries, {
      ...options,
      shouldContinue,
      removeJailWhenEmpty: report.kept.length === 0,
    });
  } catch (error) {
    report.errors.push({ path: pathModule.join(userDataDir, ...LINUX_CUDA_JAIL_SEGMENTS), message: error.message });
  }
  return report;
}

module.exports = {
  LINUX_CUDA_JAIL_SEGMENTS,
  LINUX_CUDA_RECOVERY_DIR_PATTERN,
  cleanupRetiredLinuxCudaArtifacts,
  hasLegacyCuda12SummaryRuntime,
  listLegacyCuda12SummaryRuntimeIds,
};
