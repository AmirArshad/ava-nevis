'use strict';

// Small Parakeet locks for each supported computer, and real folders with an install of them.

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const catalog = require('../../src/main/transcription-engine-catalog');
const { modelDir, runtimeDir, vadDir } = require('../../src/main/parakeet-setup');
const { getBundledBaseParakeetRuntimeDir, getBundledParakeetRuntimeDir } = require('../../src/main/parakeet-runtime');

const TARGETS = [
  { platform: 'win32', arch: 'x64', osRelease: '10.0.26100', base: 'parakeet-onnx-win-cpu-v1', gpu: 'parakeet-onnx-win-cuda-v1', baseDevice: 'cpu' },
  { platform: 'linux', arch: 'x64', osRelease: '6.8.0', base: 'parakeet-onnx-linux-cpu-v1', gpu: 'parakeet-onnx-linux-cuda-v1', baseDevice: 'cpu' },
  { platform: 'darwin', arch: 'arm64', osRelease: '24.0.0', base: 'parakeet-mlx-metal-v1', gpu: null, baseDevice: 'metal' },
];
const LINUX = TARGETS[1];
const STORE = { distributionMode: 'store', isStoreBuild: true, allowsRuntimeCodeDownload: false };
const DIRECT = { distributionMode: 'direct', isStoreBuild: false, allowsRuntimeCodeDownload: true };
const BYTES = { 'config.json': Buffer.from('model-bytes'), 'silero_vad.onnx': Buffer.from('vad-bytes'), 'demo.whl': Buffer.from('wheel-bytes') };
const RUNTIME_BYTES = Buffer.from('runtime-bytes');

const record = (file, bytes) => ({ path: file, sizeBytes: bytes.length, sha256: crypto.createHash('sha256').update(bytes).digest('hex') });

function makeLock(device, { vad = true, ...rest } = {}) {
  const { path: fileName, ...wheel } = record('demo.whl', BYTES['demo.whl']);
  return {
    lockDigest: 'ab'.repeat(32), device,
    executionPrecision: device === 'cpu' ? catalog.EXECUTION_PRECISION_INT8 : catalog.EXECUTION_PRECISION,
    model: { repository: 'istupakov/parakeet-tdt-0.6b-v3-onnx', revision: catalog.ONNX_MODEL_REVISION, files: [record('config.json', BYTES['config.json'])] },
    vad: vad ? { repository: 'istupakov/silero-vad-onnx', revision: catalog.VAD_REVISION, files: [record('silero_vad.onnx', BYTES['silero_vad.onnx'])] } : null,
    wheels: [{ fileName, url: 'https://files.pythonhosted.org/packages/aa/demo.whl', ...wheel, extractedFiles: [record('pkg/data.bin', RUNTIME_BYTES)] }],
    ...rest,
  };
}

function tempRoot(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-parakeet-install-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const paths = { root, userDataDir: path.join(root, 'user-data'), resourcesPath: path.join(root, 'resources') };
  fs.mkdirSync(paths.userDataDir);
  fs.mkdirSync(paths.resourcesPath);
  return paths;
}

function write(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof content === 'string' || Buffer.isBuffer(content) ? content : JSON.stringify(content));
}

/** Where every part of an install lives. */
function placesOf({ userDataDir, resourcesPath }, lock, adapterId) {
  return {
    model: modelDir(userDataDir, lock.model.revision, lock.executionPrecision),
    vad: vadDir(userDataDir, catalog.VAD_REVISION),
    runtime: runtimeDir(userDataDir, adapterId, lock.lockDigest),
    base: getBundledBaseParakeetRuntimeDir(resourcesPath, adapterId, lock.lockDigest),
    store: getBundledParakeetRuntimeDir(resourcesPath),
  };
}

/** Write the named parts: model, vad, runtime (with its device record), base, store. */
function install(places, parts, { device = 'cpu', marker = '' } = {}) {
  for (const part of parts) {
    if (part === 'model') write(path.join(places.model, 'config.json'), BYTES['config.json']);
    else if (part === 'vad') write(path.join(places.vad, 'silero_vad.onnx'), BYTES['silero_vad.onnx']);
    else write(path.join(places[part], 'pkg', 'data.bin'), RUNTIME_BYTES);
    if (part === 'runtime') write(path.join(places.runtime, 'device.json'), { deviceAvailable: true, device });
    if (marker) write(path.join(places[part], 'marker.txt'), marker);
  }
}

module.exports = { BYTES, DIRECT, LINUX, RUNTIME_BYTES, STORE, TARGETS, install, makeLock, placesOf, record, tempRoot, write };
