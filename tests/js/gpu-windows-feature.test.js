'use strict';

/**
 * Full results of the Windows GPU gate: every text, link and DLL folder, not only the status.
 * `resolveFeatureGpuRuntime` takes the platform as an argument, so this runs the same everywhere.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const { resolveFeatureGpuRuntime } = require('../../src/main-process/gpu-runtime-resolver');
const { CUDA_DRIVER_MIN_VERSIONS, NVIDIA_OFFICIAL_URLS } = require('../../src/main-process/system-cuda-detector');
const { MICROSOFT_STORE_ADVICE } = require('../../src/renderer/app-repair-helpers');

const DRIVER_LINK = { label: 'Download NVIDIA Drivers', url: NVIDIA_OFFICIAL_URLS.nvidiaDrivers };
const CUDA_LINK = { label: 'CUDA Toolkit Downloads (CUDA 13)', url: NVIDIA_OFFICIAL_URLS.cudaToolkit };
const CUDNN_LINK = { label: 'Download cuDNN 9 (for CUDA 13)', url: NVIDIA_OFFICIAL_URLS.cudnn };

const DRIVER = { available: true, gpuName: 'RTX 4070', driverVersion: '585.10', computeCapability: '8.9', maxCudaMajor: 13 };
const CUDA_12 = { version: '12.8', binDir: 'C:\\CUDA\\v12.8\\bin' };
const CUDA_13 = { version: '13.5', binDir: 'C:\\CUDA\\v13.5\\bin' };
const CUDNN_DIR = 'C:\\CUDNN\\v9\\bin\\13';
const CUDNN = { found: true, cudaMajor: 13, binDir: CUDNN_DIR };

const RECHECK = 'then select Re-check.';
const CPU_LATER = 'Download the CUDA 13 runtime from Settings > Transcription. CPU (int8) transcription is also available.';
const NO_SETUP = 'CPU (int8) transcription does not need GPU setup.';
const SUMMARY_LATER = 'Download the pinned CUDA 13 runtime in app when setting up Summaries & Chat in Settings.';

/** The nine fields of every result. A case names only what differs from "nothing usable". */
const result = (fields) => ({
  ready: false, status: 'unavailable', source: 'none', action: 'none', missingPiece: null,
  reason: '', guidance: '', links: [], binDirs: [], ...fields,
});
const ready = (source, reason, binDirs = []) => result({ ready: true, status: 'ready', source, reason, binDirs });
const notChecked = result({
  status: 'not_checked', action: 'recheck', missingPiece: 'NVIDIA GPU and CUDA check',
  reason: 'NVIDIA GPU and CUDA readiness have not been verified yet.',
  guidance: 'Select Re-check in Settings > GPU Acceleration to check your NVIDIA driver and CUDA 13 setup.',
});
const noGpu = (label) => result({
  status: 'no_gpu', action: 'cpu_only', missingPiece: 'NVIDIA GPU and driver',
  reason: `No NVIDIA GPU or driver was detected. ${label} requires an NVIDIA GPU.`,
  guidance: 'Recording and CPU (int8) transcription do not need an NVIDIA GPU. Install an NVIDIA driver if this computer has an NVIDIA GPU.',
  links: [DRIVER_LINK],
});
const oldGpu = (name) => result({
  status: 'unsupported_gpu', action: 'cpu_only', missingPiece: 'Turing or newer NVIDIA GPU (compute capability 7.5+)',
  reason: `${name} is older than CUDA 13 supports (requires compute capability 7.5 or newer, Turing or later).`,
  guidance: 'Transcription can use the CPU (int8). GPU acceleration requires a Turing or newer NVIDIA GPU.',
});
const oldDriver = (minimum, reason) => result({
  status: 'driver_too_old', action: 'update_driver_and_recheck', missingPiece: `NVIDIA driver (${minimum}+)`, reason,
  guidance: `Update your NVIDIA driver to ${minimum} or newer from NVIDIA, ${RECHECK}`, links: [DRIVER_LINK],
});
const install = (status, missingPiece, reason, guidance, links) => result({
  status, action: 'install_nvidia_and_recheck', missingPiece, reason, guidance, links,
});
const download = (status, missingPiece, reason, guidance) => result({
  status, action: 'download_in_app', missingPiece, reason, guidance,
});
const unverifiedLlama = (reason, guidance) => result({
  status: 'runtime_unverified', action: 'recheck', missingPiece: 'Bundled Summaries & Chat runtime', reason, guidance,
});

const windows = (channel, feature, systemCuda, existingManaged = false) => resolveFeatureGpuRuntime({
  platform: 'win32', arch: 'x64', channel, feature, systemCuda, existingManaged,
});

function runCases(cases) {
  for (const [name, channel, feature, systemCuda, expected, managed] of cases) {
    assert.deepEqual(windows(channel, feature, systemCuda, managed), expected, name);
  }
}

test('before the driver was read, only a verified managed runtime of a direct build is ready', () => {
  const summaries = ready('managed_cuda_13', 'Ready with AvaNevis managed CUDA 13 runtime.');
  runCases([
    ['direct summaries', 'direct', 'summaries', null, summaries, true],
    ['direct Parakeet', 'direct', 'parakeetGpu', null, summaries, true],
    ['direct Speaker ID', 'direct', 'diarization', null, ready('driver', 'Ready with NVIDIA driver.'), true],
    ['a reading that is not an object', 'direct', 'summaries', 'yes', notChecked],
    ['Store never trusts a managed runtime', 'store', 'summaries', null, notChecked, true],
    ['nothing installed', 'direct', 'summaries', null, notChecked],
  ]);
});

test('no driver, an old GPU and an old driver are refused before any feature is looked at', () => {
  const { cuda12, cuda13 } = CUDA_DRIVER_MIN_VERSIONS;
  const at = (driver, more = {}) => ({ driver: { ...DRIVER, ...driver }, ...more });
  const unsupported = { status: 'unsupported_gpu' };
  runCases([
    ['no driver key', 'direct', 'parakeetGpu', {}, noGpu('Parakeet GPU transcription')],
    ['driver and checks are null', 'direct', 'summaries', { driver: null, backends: null }, noGpu('Summaries & Chat')],
    ['checks are null', 'direct', 'diarization', at({}, { backends: null }), ready('driver', 'Ready (uses NVIDIA driver directly; no CUDA Toolkit required).')],
    ['driver is not an object', 'direct', 'summaries', { driver: 'yes' }, noGpu('Summaries & Chat')],
    ['driver not available', 'store', 'diarization', at({ available: false }), noGpu('Speaker Identification')],
    ['low compute capability', 'direct', 'summaries', at({ computeCapability: '6.1', gpuName: 'GTX 1080' }), oldGpu('GTX 1080')],
    ['no GPU name', 'direct', 'summaries', at({ computeCapability: '6.1', gpuName: '' }), oldGpu('This NVIDIA GPU')],
    ['Parakeet check refused it', 'direct', 'diarization', at({}, { backends: { parakeetGpu: unsupported } }), oldGpu('RTX 4070')],
    ['llama.cpp check refused it', 'direct', 'diarization', at({}, { backends: { llamaCpp: unsupported } }), oldGpu('RTX 4070')],
    ['Speaker ID, old driver', 'direct', 'diarization', at({ maxCudaMajor: 11, driverVersion: '520.00' }),
      oldDriver(cuda12, 'NVIDIA driver 520.00 is too old for Speaker Identification.')],
    ['Speaker ID, unknown driver version', 'direct', 'diarization', at({ maxCudaMajor: 11, driverVersion: '' }),
      oldDriver(cuda12, 'NVIDIA driver installed is too old for Speaker Identification.')],
    ['CUDA 12 driver', 'direct', 'summaries', at({ maxCudaMajor: 12, driverVersion: '560.94' }),
      oldDriver(cuda13, 'NVIDIA driver 560.94 does not support CUDA 13.')],
    ['CUDA 12 driver, unknown version', 'store', 'parakeetGpu', at({ maxCudaMajor: 12, driverVersion: '' }),
      oldDriver(cuda13, 'NVIDIA driver installed does not support CUDA 13.')],
    ['Speaker ID needs the driver only', 'store', 'diarization', at({ maxCudaMajor: 12 }),
      ready('driver', 'Ready (uses NVIDIA driver directly; no CUDA Toolkit required).')],
  ]);
});

test('Store Summaries & Chat needs the CUDA 13 Toolkit and a verified bundled runtime', () => {
  const guidance = `Install NVIDIA CUDA 13 Toolkit from NVIDIA, ${RECHECK}`;
  const missing = install('missing_components', 'CUDA 13 Toolkit', 'NVIDIA CUDA 13 Toolkit was not detected.', guidance, [CUDA_LINK]);
  const code = 'LLAMA_CUDA_RUNTIME_UNVERIFIED';
  const system = ready('system_cuda_13', 'Ready with system NVIDIA CUDA 13.5 Toolkit.', [CUDA_13.binDir]);
  const at = (llamaCpp, more = {}) => ({ driver: DRIVER, cuda13: CUDA_13, backends: { llamaCpp }, ...more });
  const ok = { ready: true, cudaMajor: 13 };
  runCases([
    ['unverified, own words', 'store', 'summaries', at({ code, reason: 'why', guidance: 'how' }), unverifiedLlama('why', 'how')],
    ['unverified, default words', 'store', 'summaries', at({ code }), unverifiedLlama(
      'Could not verify the bundled Summaries & Chat CUDA 13 runtime.', `${MICROSOFT_STORE_ADVICE} Then select Re-check.`)],
    ['ready with the folders of the check', 'store', 'summaries', at({ ...ok, binDirs: ['D:\\a', 'D:\\b'] }), { ...system, binDirs: ['D:\\a', 'D:\\b'] }],
    ['ready without folders', 'store', 'summaries', at(ok), system],
    ['ready with an empty list', 'store', 'summaries', at({ ...ok, binDirs: [] }), system],
    ['another CUDA major', 'store', 'summaries', at({ ready: true, cudaMajor: 12 }), missing],
    ['not ready', 'store', 'summaries', at({ ready: false, cudaMajor: 13 }), missing],
    ['no check result', 'store', 'summaries', { driver: DRIVER, cuda13: CUDA_13 }, missing],
    ['no toolkit', 'store', 'summaries', at(ok, { cuda13: undefined }), missing],
    ['both toolkits, not ready', 'store', 'summaries', at(null, { cuda12: CUDA_12 }), missing],
    ['CUDA 12 only', 'store', 'summaries', at(null, { cuda13: null, cuda12: CUDA_12 }), install('incompatible_cuda_major', 'CUDA 13 Toolkit',
      'CUDA 12.8 Toolkit was detected, but Summaries & Chat requires NVIDIA CUDA 13 Toolkit.', guidance, [CUDA_LINK])],
  ]);
});

test('direct Summaries & Chat downloads its own runtime and says what it saw', () => {
  const piece = 'CUDA 13 runtime';
  const seen = download('download_available', piece, 'NVIDIA GPU and CUDA 13 driver detected (system CUDA 13.5 Toolkit present). '
    + 'Summaries & Chat downloads its isolated pinned CUDA 13 runtime in app.', SUMMARY_LATER);
  runCases([
    ['installed', 'direct', 'summaries', { driver: DRIVER }, ready('managed_cuda_13', 'Ready with AvaNevis pinned CUDA 13 runtime.'), true],
    ['toolkit present', 'direct', 'summaries', { driver: DRIVER, cuda13: CUDA_13 }, seen],
    ['both toolkits', 'direct', 'summaries', { driver: DRIVER, cuda13: CUDA_13, cuda12: CUDA_12 }, seen],
    ['driver only', 'direct', 'summaries', { driver: DRIVER }, download('download_available', piece,
      'NVIDIA GPU and CUDA 13 driver detected. Summaries & Chat downloads its pinned CUDA 13 runtime in app.', SUMMARY_LATER)],
    ['CUDA 12 only', 'direct', 'summaries', { driver: DRIVER, cuda12: CUDA_12 }, download('incompatible_cuda_major', piece,
      'CUDA 12.8 Toolkit was detected, but Summaries & Chat requires CUDA 13.', SUMMARY_LATER)],
  ]);
});

test('direct Parakeet GPU downloads its own runtime and says what it saw', () => {
  const piece = 'Parakeet CUDA 13 runtime';
  const present = (version) => download('download_available', piece, `NVIDIA GPU and CUDA 13 driver detected (system CUDA ${version} and cuDNN 9 present). `
    + 'Parakeet GPU downloads its isolated pinned CUDA 13 runtime in app.', CPU_LATER);
  const plain = download('download_available', piece,
    'NVIDIA GPU and CUDA 13 driver detected. Parakeet GPU downloads its isolated pinned CUDA 13 runtime in app.', CPU_LATER);
  const backend = { ready: true, binDirs: ['D:\\gpu'] };
  runCases([
    ['installed', 'direct', 'parakeetGpu', { driver: DRIVER }, ready('managed_cuda_13', 'Ready with AvaNevis pinned CUDA 13 + cuDNN 9 runtime.'), true],
    ['toolkit and cuDNN', 'direct', 'parakeetGpu', { driver: DRIVER, cuda13: CUDA_13, cudnn9: CUDNN }, present('13.5')],
    ['ready by the check alone', 'direct', 'parakeetGpu', { driver: DRIVER, backends: { parakeetGpu: backend } }, present('13')],
    ['toolkit without cuDNN', 'direct', 'parakeetGpu', { driver: DRIVER, cuda13: CUDA_13, cuda12: CUDA_12 }, plain],
    ['driver only', 'direct', 'parakeetGpu', { driver: DRIVER }, plain],
    ['CUDA 12 only', 'direct', 'parakeetGpu', { driver: DRIVER, cuda12: CUDA_12 }, download('incompatible_cuda_major', piece,
      'CUDA 12.8 Toolkit was detected, but Parakeet GPU requires CUDA 13 and cuDNN 9.', CPU_LATER)],
  ]);
});

test('Store Parakeet GPU needs the toolkit and cuDNN, and names exactly what is missing', () => {
  const both = 'CUDA 13 Toolkit and cuDNN 9 (for CUDA 13)';
  const missing = (piece, links, status = 'missing_components', reason = `${piece} was not detected.`) => install(
    status, piece, reason, `Install NVIDIA ${piece} from NVIDIA, ${RECHECK} ${NO_SETUP}`, links);
  const onlyCudnn = missing('cuDNN 9 (for CUDA 13)', [CUDNN_LINK]);
  const system = ready('system_cuda_13', 'Ready with system CUDA 13.5 and cuDNN 9.', [CUDA_13.binDir, CUDNN_DIR]);
  const at = (more, parakeetGpu) => ({ driver: DRIVER, ...more, ...(parakeetGpu ? { backends: { parakeetGpu } } : {}) });
  const full = { cuda13: CUDA_13, cudnn9: CUDNN };
  runCases([
    ['ready by the check, no toolkit entry', 'store', 'parakeetGpu', at({}, { ready: true, binDirs: ['D:\\gpu'] }),
      ready('system_cuda_13', 'Ready with system CUDA 13 and cuDNN 9.', ['D:\\gpu'])],
    ['the folders of the check win', 'store', 'parakeetGpu', at(full, { ready: true, binDirs: ['D:\\gpu'] }), { ...system, binDirs: ['D:\\gpu'] }],
    ['no check result', 'store', 'parakeetGpu', at(full), system],
    ['the check was not ready', 'store', 'parakeetGpu', at(full, { ready: false, binDirs: ['D:\\gpu'] }), system],
    ['the check gave no folder', 'store', 'parakeetGpu', at(full, { ready: true, binDirs: [] }), system],
    ['the check gave no list', 'store', 'parakeetGpu', at(full, { ready: true }), system],
    ['no cuDNN', 'store', 'parakeetGpu', at({ cuda13: CUDA_13 }), onlyCudnn],
    ['no cuDNN, both toolkits', 'store', 'parakeetGpu', at({ cuda13: CUDA_13, cuda12: CUDA_12 }), onlyCudnn],
    ['cuDNN without a folder', 'store', 'parakeetGpu', at({ cuda13: CUDA_13, cudnn9: { found: true, cudaMajor: 13 } }),
      onlyCudnn],
    ['toolkit without a folder', 'store', 'parakeetGpu', at({ cuda13: { version: '13.5' }, cudnn9: CUDNN }), missing('CUDA 13 Toolkit', [CUDA_LINK])],
    ['no toolkit', 'store', 'parakeetGpu', at({ cudnn9: CUDNN }), missing('CUDA 13 Toolkit', [CUDA_LINK])],
    ['ready by the check without a folder, no toolkit', 'store', 'parakeetGpu', at({}, { ready: true, binDirs: [] }), missing(both, [CUDA_LINK, CUDNN_LINK])],
    ['neither', 'store', 'parakeetGpu', at({}), missing(both, [CUDA_LINK, CUDNN_LINK])],
    ['CUDA 12 only', 'store', 'parakeetGpu', at({ cuda12: CUDA_12 }), missing(both, [CUDA_LINK, CUDNN_LINK], 'incompatible_cuda_major',
      `CUDA 12.8 Toolkit was detected, but Parakeet GPU requires ${both}.`)],
  ]);
});

test('an unknown feature and the other platforms do not reach the Windows gate', () => {
  const systemCuda = { driver: DRIVER, cuda13: CUDA_13, cudnn9: CUDNN };
  const unknown = result({ status: 'unsupported_platform', action: 'cpu_only', missingPiece: 'Supported feature', reason: 'Unknown GPU feature: video' });
  runCases([['unknown feature', 'direct', 'video', systemCuda, unknown]]);
  for (const [platform, arch, status] of [['darwin', 'arm64', 'ready'], ['darwin', 'x64', 'unsupported_platform'],
    ['linux', 'x64', 'not_checked'], ['win32', 'arm64', 'unsupported_platform'], ['linux', 'arm64', 'unsupported_platform']]) {
    for (const feature of ['parakeetGpu', 'summaries', 'diarization']) {
      const found = resolveFeatureGpuRuntime({ platform, arch, channel: 'store', feature, systemCuda });
      assert.equal(found.status, status, `${platform}/${arch} ${feature}`);
      assert.notEqual(found.source, 'system_cuda_13');
    }
  }
});
