'use strict';

// Small steps that the setup, the check and the removal of a summary model share.

const path = require('path');
const {
  getCompatibleLegacySummaryRuntimes,
  getRetiredSummaryModelById,
  getSummaryArtifactForPlatform,
  getSummaryRuntimeArtifactForPlatform,
  getSummaryRuntimeCudaMajor,
} = require('../../ai-addon-state');
const {
  checkAiAddonSetupStatus,
  getSummaryModelCacheDir,
  getSharedSummaryRuntimeDir,
  getLegacySummaryRuntimeDir,
  bindFsMethod,
  loadManifest,
  saveAiAddonManifest,
  createValidation,
  getSummaryArtifactFiles,
} = require('../manifest-store');

function formatTargetSummaryRuntimeLabel(targetRuntimeArtifact) {
  if (targetRuntimeArtifact?.runtime && targetRuntimeArtifact?.version) {
    return `the ${targetRuntimeArtifact.runtime} ${targetRuntimeArtifact.version} runtime`;
  }
  if (typeof targetRuntimeArtifact?.label === 'string' && targetRuntimeArtifact.label.trim()) {
    const trimmed = targetRuntimeArtifact.label.trim();
    return /\bruntime$/i.test(trimmed) ? `the ${trimmed}` : `the ${trimmed} runtime`;
  }
  if (typeof targetRuntimeArtifact?.version === 'string' && targetRuntimeArtifact.version.trim()) {
    return `the ${targetRuntimeArtifact.version.trim()} runtime`;
  }
  return 'the updated runtime';
}

function isMacMetalSummaryRuntime(runtimeArtifact) {
  if (!runtimeArtifact || typeof runtimeArtifact !== 'object') {
    return false;
  }
  if (runtimeArtifact.platform === 'darwin' && runtimeArtifact.acceleration === 'metal') {
    return true;
  }
  const runtimeId = typeof runtimeArtifact.id === 'string' ? runtimeArtifact.id : '';
  return runtimeId.includes('darwin') && runtimeId.includes('metal');
}

function describeLegacySummaryRuntimeRepair(legacyRuntimeCache, targetRuntimeArtifact = null) {
  const legacyArtifact = legacyRuntimeCache?.runtimeArtifact || null;
  const isLegacyCuda12 = legacyRuntimeCache?.legacyCudaMajor === 12
    || getSummaryRuntimeCudaMajor(legacyArtifact) === 12;
  if (isLegacyCuda12) {
    const targetCudaMajor = getSummaryRuntimeCudaMajor(targetRuntimeArtifact) || 13;
    return {
      legacyLabel: 'its CUDA 12 runtime',
      targetLabel: `the CUDA ${targetCudaMajor} runtime`,
    };
  }
  if (isMacMetalSummaryRuntime(legacyArtifact) || isMacMetalSummaryRuntime(targetRuntimeArtifact)) {
    return {
      legacyLabel: 'its older macOS Metal runtime',
      targetLabel: formatTargetSummaryRuntimeLabel(targetRuntimeArtifact),
    };
  }
  return {
    legacyLabel: 'its older runtime',
    targetLabel: formatTargetSummaryRuntimeLabel(targetRuntimeArtifact),
  };
}

function clearCanceledNewSummaryModelEntry({
  userDataDir,
  selectedModelId,
  profile,
  message,
  now,
  fsModule,
  catalog,
}) {
  const manifest = loadManifest({ userDataDir, fsModule, catalog });
  if (manifest.summaryLibrary.models[selectedModelId]) {
    delete manifest.summaryLibrary.models[selectedModelId];
  }
  if (manifest.summaryLibrary.defaultModelId === selectedModelId) {
    const [nextDefaultId] = Object.entries(manifest.summaryLibrary.models)
      .find(([id, entry]) => entry.status === 'ready' && !getRetiredSummaryModelById(id, catalog)) || [null];
    manifest.summaryLibrary.defaultModelId = nextDefaultId;
  }
  const defaultEntry = manifest.summaryLibrary.defaultModelId
    ? manifest.summaryLibrary.models[manifest.summaryLibrary.defaultModelId]
    : null;
  manifest.features.summary = defaultEntry || {
    status: 'notConfigured',
    modelId: selectedModelId,
    artifactId: null,
    profile,
    lastValidation: createValidation('notConfigured', message, now),
    error: null,
  };
  return saveAiAddonManifest({ userDataDir, manifest, fsModule, catalog });
}

async function cleanupAdoptedLegacySummaryRuntimes({
  userDataDir,
  artifact,
  runtimeArtifact,
  sharedRuntimeDir,
  platform,
  arch,
  fsModule,
  catalog,
  runExclusiveMutation,
}) {
  if (!sharedRuntimeDir || !runtimeArtifact?.id || !fsModule.existsSync?.(sharedRuntimeDir)) {
    return;
  }
  const rmSync = bindFsMethod(fsModule, 'rmSync');
  const readdirSync = bindFsMethod(fsModule, 'readdirSync');
  if (!rmSync) {
    return;
  }
  const manifest = loadManifest({ userDataDir, fsModule, catalog });
  const candidateArtifacts = [
    artifact,
    ...Object.keys(manifest.summaryLibrary.models || {})
      .map((id) => getSummaryArtifactForPlatform(id, platform, arch, catalog)),
  ].filter(Boolean);
  const allModelIds = new Set([
    ...((catalog?.summary?.models || []).map((item) => item.id)),
    ...((catalog?.summary?.retiredModels || []).map((item) => item.id)),
    ...Object.keys(manifest.summaryLibrary.models || {}),
  ]);
  const primaryRuntimeIds = new Set(
    [...allModelIds]
      .map((id) => getSummaryRuntimeArtifactForPlatform(platform, arch, catalog, id)?.id)
      .filter(Boolean),
  );
  // An installed model pinned to another runtime, retired or not, still runs
  // on its legacy runtimes and its private runtime folder: keep them.
  const existsSync = bindFsMethod(fsModule, 'existsSync');
  const keptDirs = new Set();
  for (const id of allModelIds) {
    const otherArtifact = getSummaryArtifactForPlatform(id, platform, arch, catalog);
    const otherPrimaryId = getSummaryRuntimeArtifactForPlatform(platform, arch, catalog, id)?.id;
    if (!otherArtifact || !otherPrimaryId || otherPrimaryId === runtimeArtifact.id) {
      continue;
    }
    if (!manifest.summaryLibrary.models[id] && !existsSync?.(getSummaryModelCacheDir(userDataDir, id))) {
      continue;
    }
    keptDirs.add(getLegacySummaryRuntimeDir(userDataDir, otherArtifact));
    for (const legacyRuntime of getCompatibleLegacySummaryRuntimes(platform, arch, catalog, id)) {
      const legacySharedDir = getSharedSummaryRuntimeDir(userDataDir, { ...otherArtifact, runtimeArtifactId: legacyRuntime.id }, catalog);
      for (const variant of [legacySharedDir, `${legacySharedDir}.staging`, `${legacySharedDir}.backup`, `${legacySharedDir}.adopting`]) {
        keptDirs.add(variant);
      }
    }
  }
  const dirsToRemove = [];
  for (const candidateArtifact of candidateArtifacts) {
    if (getSummaryRuntimeArtifactForPlatform(platform, arch, catalog, candidateArtifact.modelId)?.id !== runtimeArtifact.id) {
      continue;
    }
    const legacyDir = getLegacySummaryRuntimeDir(userDataDir, candidateArtifact);
    if (legacyDir && legacyDir !== sharedRuntimeDir && fsModule.existsSync?.(legacyDir) && !dirsToRemove.includes(legacyDir)) {
      dirsToRemove.push(legacyDir);
    }
    for (const legacyRuntime of getCompatibleLegacySummaryRuntimes(platform, arch, catalog, candidateArtifact.modelId)) {
      if (!legacyRuntime?.id || legacyRuntime.id === runtimeArtifact.id || primaryRuntimeIds.has(legacyRuntime.id)) {
        continue;
      }
      const legacySharedDir = getSharedSummaryRuntimeDir(
        userDataDir,
        { ...candidateArtifact, runtimeArtifactId: legacyRuntime.id },
        catalog,
      );
      if (!legacySharedDir || legacySharedDir === sharedRuntimeDir) {
        continue;
      }
      for (const variant of [legacySharedDir, `${legacySharedDir}.staging`, `${legacySharedDir}.backup`, `${legacySharedDir}.adopting`]) {
        if (fsModule.existsSync?.(variant) && !dirsToRemove.includes(variant)) {
          dirsToRemove.push(variant);
        }
      }
    }
  }
  const removableDirs = dirsToRemove.filter((dir) => !keptDirs.has(dir));
  if (!removableDirs.length) {
    return;
  }
  await runExclusiveMutation(async () => {
    for (const legacyDir of removableDirs) {
      rmSync(legacyDir, { recursive: true, force: true });
      const runtimeParent = path.dirname(legacyDir);
      if (readdirSync && fsModule.existsSync?.(runtimeParent)) {
        try {
          if (readdirSync(runtimeParent).length === 0) {
            rmSync(runtimeParent, { recursive: true, force: true });
          }
        } catch (_) {
          // Best effort cleanup of empty legacy runtime parent.
        }
      }
    }
  });
}

function getSummaryStatusTargetModelId({ userDataDir, selectedModelId, fsModule, catalog }) {
  const defaultId = loadManifest({ userDataDir, fsModule, catalog }).summaryLibrary.defaultModelId;
  return defaultId ? undefined : selectedModelId;
}

// The status that a finished setup step gives back, with a new memory reading.
async function readSetupStatus(request, extra = {}) {
  const {
    userDataDir, platform, arch, selectedModelId, safeStorage, fsModule, catalog, cudaStatus, summaryCudaStatus,
    readLatestDeviceMemory, distributionMode, resourcesPath,
  } = request;
  return checkAiAddonSetupStatus({
    userDataDir,
    platform,
    arch,
    safeStorage,
    fsModule,
    catalog,
    cudaStatus,
    summaryCudaStatus,
    deviceMemory: await readLatestDeviceMemory(),
    summaryModelId: getSummaryStatusTargetModelId({ userDataDir, selectedModelId, fsModule, catalog }),
    distributionMode,
    resourcesPath,
    ...extra,
  });
}

/** The pinned files of a model and the archives of a runtime, as download-parts.js knows them. Either can be null. */
function listSummaryDownloads(artifact, runtimeArtifact) {
  return [...getSummaryArtifactFiles(artifact), ...(runtimeArtifact?.artifacts || [])]
    .map((file) => ({ ...file, urls: [file.downloadUrl] }));
}

module.exports = {
  listSummaryDownloads,
  describeLegacySummaryRuntimeRepair,
  clearCanceledNewSummaryModelEntry,
  cleanupAdoptedLegacySummaryRuntimes,
  getSummaryStatusTargetModelId,
  readSetupStatus,
};
