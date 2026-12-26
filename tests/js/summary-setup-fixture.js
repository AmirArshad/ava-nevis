'use strict';

// A profile folder with a small model catalog, for tests that run the summary
// setup from start to end. The files are real; downloads and the llama.cpp smoke
// test are not. A run gives back everything a user could notice afterwards.

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const state = require('../../src/ai-addon-state');
const store = require('../../src/ai-addon/manifest-store');
const { createAiAddonCancelError } = require('../../src/ai-addon/progress-events');
const { setupSummaryModel } = require('../../src/ai-addon/summary-setup');
const { getLinuxCudaDriverLibraryAllowlist } = require('../../src/main-process/linux-cuda-runtime-catalog');

const NOW = '2026-01-02T03:04:05.000Z';
const GIB = 2 ** 30;
const MODEL_IDS = { single: 'qwen3.5-9b-q4-k-m', sharded: 'qwen4-35b-a3b', retired: 'qwen3.5-4b-q4-k-m' };
const WEIGHTS = { single: ['weights'], sharded: ['shard one', 'shard two, longer'], retired: ['weights'] };
const READY_CUDA_12 = {
  statusCode: 'ready', installed: true, deviceAvailable: true, runtimeLoadable: true, missingLibraries: [], matchedProfile: 'cuda12',
};

const sha256 = (text) => crypto.createHash('sha256').update(text).digest('hex');
const cancel = () => { throw createAiAddonCancelError('cancelled by the test'); };
const failWith = (message, extra = {}) => () => { throw Object.assign(new Error(message), extra); };

// A file system with the driver and system libraries that a Linux runtime needs, on any machine.
function withLinuxLibraries(fsModule = fs) {
  const { currentRuntimeArtifacts, b12631RuntimeArtifacts } = state.AI_MODEL_CATALOG.summary;
  const libraries = [currentRuntimeArtifacts, b12631RuntimeArtifacts]
    .flatMap((runtimes) => runtimes['linux-x64'].requiredDynamicLibraries)
    .filter((library) => ['nvidia-driver', 'system'].includes(library.source))
    .map((library) => library.fileName);
  const folders = getLinuxCudaDriverLibraryAllowlist().map((dir) => path.normalize(dir));
  const isFolder = (target) => folders.includes(path.normalize(String(target)));
  const isLibrary = (target) => isFolder(path.dirname(String(target))) && libraries.includes(path.basename(String(target)));
  return {
    ...fsModule,
    existsSync: (target) => isLibrary(target) || fsModule.existsSync(target),
    statSync: (target, ...rest) => (isLibrary(target) ? { isFile: () => true } : fsModule.statSync(target, ...rest)),
    realpathSync: (target, ...rest) => (isLibrary(target) || isFolder(target)
      ? path.normalize(String(target)) : fsModule.realpathSync(target, ...rest)),
  };
}

function pin(target, text) {
  target.sha256 = sha256(text);
  target.sizeBytes = Buffer.byteLength(text);
}

// The current runtime and the weights of one model, pinned to a few bytes.
function createCatalog({ platform, arch, kind }) {
  const catalog = structuredClone(state.AI_MODEL_CATALOG);
  const key = `${platform}-${arch}`;
  if (platform === 'linux') {
    catalog.summary.currentRuntimeArtifacts[key] = structuredClone(catalog.summary.b12631RuntimeArtifacts[key]);
  }
  const runtime = catalog.summary.currentRuntimeArtifacts[key];
  runtime.artifacts.forEach((archive, index) => {
    pin(archive, `archive ${index}`);
    if (platform !== 'linux') archive.requiredFiles = index === 0 ? [{ path: runtime.executableName }] : [];
    archive.requiredFiles.forEach((file) => pin(file, `new ${file.path}`));
  });
  if (platform !== 'linux') {
    // The build before the current one has file pins too. Here its program holds the text 'old'.
    catalog.summary.b13171RuntimeArtifacts[key].artifacts.forEach((archive, index) => {
      archive.requiredFiles = index === 0 ? [{ path: runtime.executableName }] : [];
      archive.requiredFiles.forEach((file) => pin(file, 'old'));
    });
  }
  const model = [...catalog.summary.models, ...catalog.summary.retiredModels].find((item) => item.id === MODEL_IDS[kind]);
  const weights = WEIGHTS[kind];
  const total = weights.join('').length;
  for (const holder of [model.artifact, ...Object.values(model.artifact.platformArtifacts)]) {
    for (const files of [holder.files, holder.source?.files]) files?.forEach((file, index) => pin(file, weights[index]));
    Object.assign(holder, { sha256: sha256(weights[0]), estimatedSizeBytes: total });
    if (holder.source) Object.assign(holder.source, { lfsSha256: sha256(weights[0]), sizeBytes: total });
  }
  model.memoryGuidance = {
    ...model.memoryGuidance, minRuntimeBytes: total, residentWeightBytes: total, minLinuxCudaRuntimeBytes: 0,
  };
  return { catalog, runtime, model, weights };
}

function createSummaryFixture(t, { platform = 'win32', arch = 'x64', kind = 'single' } = {}) {
  const { catalog, runtime, model, weights } = createCatalog({ platform, arch, kind });
  const modelId = model.id;
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'summary-setup-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const userDataDir = path.join(root, 'profile');
  const artifact = {
    ...state.getSummaryArtifactForPlatform(modelId, platform, arch, catalog), runtimeArtifactId: runtime.id,
  };
  const modelFiles = store.getSummaryArtifactFilePaths(userDataDir, artifact);
  const runtimeDir = store.getSharedSummaryRuntimeDir(userDataDir, artifact, catalog);
  const oldRuntime = state.getCompatibleLegacySummaryRuntimes(platform, arch, catalog, modelId)[0];
  const oldRuntimeDir = path.join(path.dirname(runtimeDir), oldRuntime.id);
  const privateRuntimeDir = store.getLegacySummaryRuntimeDir(userDataDir, artifact);
  const { manifestPath, rootDir } = state.getAiAddonPaths(userDataDir);

  // Short names, used in the files and steps of a run.
  const names = [
    ...modelFiles.map((file, index) => [file.filePath, `weights ${index}`]),
    [oldRuntimeDir, 'old runtime'], [privateRuntimeDir, 'private runtime'], [runtimeDir, 'runtime'],
  ];
  const nameOf = (target) => {
    const found = names.find(([known]) => String(target).startsWith(known));
    const name = found ? `${found[1]}${String(target).slice(found[0].length)}` : path.relative(rootDir, String(target));
    return name.split(path.sep).join('/');
  };

  const put = (target, text) => {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, text);
  };
  const installRuntime = (dir = runtimeDir, tag = 'new') => {
    for (const file of runtime.artifacts.flatMap((archive) => archive.requiredFiles)) {
      put(path.join(dir, 'extract', ...file.path.split('/')), `${tag} ${file.path}`);
    }
  };
  const putWeights = (index, text = weights[index]) => put(modelFiles[index].filePath, text);

  const saveRecord = (status, extra = {}, { isDefault = true } = {}) => store.saveAiAddonManifest({
    userDataDir,
    catalog,
    manifest: {
      features: { summary: { status, modelId, ...extra } },
      summaryLibrary: { defaultModelId: isDefault ? modelId : null, models: { [modelId]: { status, modelId, ...extra } } },
    },
  });

  // Every file left behind. A runtime folder is told by the first word of its files.
  const files = () => {
    const found = {};
    const walk = (dir) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const target = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(target);
        } else if (target !== manifestPath) {
          const [name] = nameOf(target).split('/');
          const text = fs.readFileSync(target, 'utf8');
          found[name] = name.includes('runtime') ? text.split(' ')[0] : text;
        }
      }
    };
    if (fs.existsSync(rootDir)) walk(rootDir);
    return found;
  };

  const readRecord = () => {
    if (!fs.existsSync(manifestPath)) return null;
    const saved = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    return {
      isDefault: saved.summaryLibrary.defaultModelId === modelId,
      entry: saved.summaryLibrary.models[modelId] || null,
      feature: saved.features.summary,
    };
  };

  // Runs the setup. `on` maps a step to something that happens just before it,
  // such as a failure; `downloads` replaces a download by its name.
  const run = async ({ on = {}, downloads = {}, fsMethods = {}, options = {}, setup = setupSummaryModel } = {}) => {
    const steps = [];
    const events = [];
    let locked = false;
    const act = (name, action) => {
      on[name]?.();
      const value = action();
      steps.push(`${name}${name === 'save' ? ` ${readRecord().entry?.status || 'no record'}` : ''}${locked ? ' (locked)' : ''}`);
      return value;
    };
    const fsModule = {
      ...(platform === 'linux' ? withLinuxLibraries() : fs),
      renameSync: (from, to) => act(to === manifestPath ? 'save' : `${nameOf(from)} -> ${nameOf(to)}`, () => fs.renameSync(from, to)),
      rmSync: (target, ...rest) => (fs.existsSync(target) ? act(`delete ${nameOf(target)}`, () => fs.rmSync(target, ...rest)) : undefined),
      unlinkSync: (target) => (fs.existsSync(target) ? act(`delete ${nameOf(target)}`, () => fs.unlinkSync(target)) : fs.unlinkSync(target)),
      createReadStream: (target, ...rest) => {
        on[`read ${nameOf(target)}`]?.();
        return fs.createReadStream(target, ...rest);
      },
      ...fsMethods,
    };
    const downloader = async (request) => {
      const archive = runtime.artifacts.findIndex((item) => item.downloadUrl === request.url);
      const index = archive >= 0 ? archive : modelFiles.findIndex((file) => file.downloadUrl === request.url);
      const name = `${archive >= 0 ? 'archive' : 'weights'} ${index}`;
      steps.push(`download ${name}`);
      if (downloads[name]) return downloads[name](request);
      return fs.writeFileSync(request.destinationPath, archive >= 0 ? name : weights[index]);
    };
    const outcome = {};
    try {
      outcome.status = await setup({
        userDataDir, platform, arch, modelId, catalog, downloader, fsModule,
        now: () => NOW,
        profile: 'test-profile',
        deviceMemory: { totalBytes: 64 * GIB, availableBytes: 60 * GIB },
        getDeviceMemory: async () => {
          steps.push('read memory');
          return { totalBytes: 64 * GIB, availableBytes: 50 * GIB };
        },
        cudaStatus: platform === 'linux' ? READY_CUDA_12 : {},
        summaryCudaStatus: { statusCode: 'ready', ready: true },
        extractor: async (_archivePath, extractDir) => installRuntime(path.dirname(extractDir)),
        runtimeValidator: async () => { steps.push('smoke test'); on['smoke test']?.(); },
        runExclusiveMutation: async (operation) => {
          on.lock?.();
          locked = true;
          try {
            return await operation();
          } finally {
            locked = false;
          }
        },
        emitProgress: (event) => {
          events.push(event);
          // The progress of the runtime download has its own tests.
          if (event.phase.endsWith('-runtime') || event.message.includes('runtime download')) return;
          steps.push(`show ${[event.phase, event.status].filter(Boolean).join('/')}${event.percent === undefined ? '' : ` ${event.percent}%`}`);
        },
        ...options,
      });
    } catch (error) {
      outcome.error = error;
    }
    // Without what happens inside the staging folder, and the temporary file of a record.
    const notArchives = steps.filter((step) => !/archives|runtime\.staging\S|manifest\.json\./.test(step));
    return {
      ...outcome, steps: notArchives, events, files: files(), record: readRecord(),
      last: events.at(-1),
      // The steps that follow the last one with this name.
      after: (name) => notArchives.slice(notArchives.lastIndexOf(name) + 1),
    };
  };

  return {
    catalog, model, modelId, runtime, oldRuntime, artifact, modelFiles, weights, platform, arch, userDataDir, manifestPath,
    runtimeDir, oldRuntimeDir, privateRuntimeDir, put, installRuntime, putWeights, saveRecord, files, readRecord, run,
  };
}

const describeEntry = (entry, shown) => {
  const check = entry.lastValidation;
  const message = check?.message && check.message !== shown ? `, "${check.message}"` : '';
  return `${entry.status}, check ${check?.status}${message}, error ${entry.error === shown ? 'as shown' : entry.error}`;
};

// A run in a few lines, for tables of cases: how it ended, the record it saved,
// the last thing it showed and the files it left. "checked" means that the
// status it gave back came from a full checksum check.
function outcomeOf(f, run) {
  const { error, status, last, record, files } = run;
  const shown = last?.message;
  const summary = status?.features.summary;
  const outcome = {
    ends: error
      ? `throws ${error.code ? `${error.code}: ` : ''}${error.message}`
      : `returns ${summary.status}${summary.cache.checksumStatus === 'match' ? ' (checked)' : ''}`,
    record: record?.entry ? describeEntry(record.entry, shown) : 'none',
    shows: last ? `${last.phase}${last.status ? `/${last.status}` : ''}${last.percent === undefined ? '' : ` ${last.percent}%`}: ${shown}` : 'nothing',
    files,
  };
  if (record && !record.entry) outcome.feature = describeEntry(record.feature, shown);
  if (record && record.isDefault) outcome.record += ' (default)';
  // Every record this run saved names the model file set and the time.
  if (record?.entry?.lastValidation?.checkedAt === NOW) {
    assert.equal(record.entry.artifactId, f.artifact.artifactId);
    assert.equal(record.entry.modelId, f.modelId);
  }
  if (last) assert.equal(last.modelId, f.modelId);
  // A later memory reading, where there was one, is the one the status uses.
  if (summary) assert.equal(summary.fit.availableMemoryBytes, (run.steps.includes('read memory') ? 50 : 60) * GIB);
  return outcome;
}

module.exports = {
  NOW, GIB, cancel, failWith, sha256, outcomeOf, createSummaryFixture, withLinuxLibraries,
};
