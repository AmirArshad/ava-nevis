'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { parentPort, workerData } = require('node:worker_threads');
const { getBundledSummaryRuntimeDir } = require('../ai-addon/manifest-store');
const { resolveLlamaServerBinary } = require('../main/history-qa-service');
const { detectWindowsSystemCuda, verifyRegularNonSymlinkFile } = require('./system-cuda-detector');
const { readStoreLlamaCudaMajor } = require('./store-llama-cuda');

const { platform, env, resourcesPath, isStoreBuild = true } = workerData;
let llamaCudaMajor = isStoreBuild ? null : 13;
if (platform === 'win32' && isStoreBuild) {
  const runtime = resolveLlamaServerBinary({
    runtimeDir: getBundledSummaryRuntimeDir(resourcesPath),
    platform,
    fsModule: fs,
    pathModule: path,
    bundledRuntime: true,
  });
  if (runtime.mode === 'server') {
    const backend = verifyRegularNonSymlinkFile(path.join(runtime.workingDir, 'ggml-cuda.dll'), {
      containingDir: runtime.workingDir,
    });
    if (backend.ok) llamaCudaMajor = readStoreLlamaCudaMajor(backend.path);
  }
}
parentPort.postMessage(detectWindowsSystemCuda({ platform, env, llamaCudaMajor }));
