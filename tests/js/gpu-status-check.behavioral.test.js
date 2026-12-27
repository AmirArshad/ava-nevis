'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadRendererPage, plain, settle } = require('./renderer-page-helpers');

const TOPICS = ['updateGPUCTA', 'updateCudaRuntimeWarning', 'renderDirectGpuSettingsGuidance', 'renderStoreGpuStatusPanel', 'syncActivityPacingState', 'renderActivityList',
  'updateHomeAiAddonCTA', 'renderChatOnboardingAndComposer', 'refreshCurrentMeetingEmptySummaryPlaceholder', 'updateAiAddonSettings', 'renderCudaMigrationCard'];

/** The GPU settings of a page. An Error in `answers` rejects that call; `calls` holds each question and each view that is told. */
function open(answers, { isStoreBuild = false, missing, quiet = true } = {}) {
  const calls = [];
  const electronAPI = {};
  for (const name of ['getPlatform', 'getArch', 'checkGPU', 'checkCUDA', 'recheckSystemCuda']) {
    if (name === 'recheckSystemCuda' && !(name in answers)) continue;
    electronAPI[name] = async () => {
      calls.push(name);
      const answer = answers[name];
      if (answer instanceof Error) throw answer;
      return typeof answer === 'function' ? answer() : answer;
    };
  }
  const loaded = loadRendererPage({ electronAPI, missing });
  const { page, byId } = loaded;
  page.getCachedDistributionMode = async () => { calls.push('getDistributionMode'); return { isStoreBuild }; };
  if (quiet) for (const name of TOPICS) page[name] = (...args) => { calls.push([name, ...args.map(plain)]); };
  const row = (n) => `${byId(`gpu-label-${n}`).textContent}: ${byId(`gpu-value-${n}`).textContent}|${byId(`gpu-value-${n}`).className.replace(/info-value ?/, '')}`;
  return {
    ...loaded, calls, answers,
    rows: () => [1, 2, 3, 4].filter((n) => !byId(`gpu-row-${n}`).hidden).map(row),
    badge: () => `${byId('gpu-status-badge').textContent}|${byId('gpu-status-badge').className.replace(/setting-badge ?/, '')}`,
    buttons: () => ['gpu-actions', 'install-gpu-btn', 'uninstall-gpu-btn'].map((id) => byId(id).style.display ?? '').concat(byId('install-gpu-btn').disabled),
  };
}

const DRIVER = { available: true, driverVersion: ' 585.10 ', maxCudaMajor: 13 };
const CUDA = { overallStatus: 'ready', driver: DRIVER, cuda13: { version: '13.1', major: 13 }, cudnn9: { found: true, cudaMajor: 13 } };
const win = (systemCuda, gpuInfo = {}) => ({ getPlatform: 'win32', checkGPU: { hasGPU: true, gpuName: 'RTX', systemCuda, ...gpuInfo } });
const linux = (checkGPU, checkCUDA = {}) => ({ getPlatform: 'linux', checkGPU, checkCUDA });
const NO_GPU = ['GPU detected: No NVIDIA GPU detected|warning', 'NVIDIA driver: Not detected|warning', 'GPU setup: CPU (int8) transcription|'];
const UNCHECKED = ['GPU detected: Could not check|warning', 'NVIDIA driver: Could not check|warning', 'GPU setup: CPU (int8) transcription|'];
const OFF = ['none', '', '', true];
const LINUX_OFF = ['none', 'none', 'none', true];

test('each platform and GPU shows its rows, its badge and its buttons', async () => {
  const windows = 'Speaker Identification uses your NVIDIA driver directly.';
  const table = [
    ['Apple Silicon', { getPlatform: 'darwin', getArch: 'arm64' }, 'Enabled (Metal)|enabled', 'Uses Apple Silicon GPU',
      ['GPU: Apple Silicon (Metal)|success', 'Framework: MLX (Metal acceleration)|success', 'Status: Enabled by default|success', 'Diagnostics: Built in on Apple Silicon. No extra setup needed.|'], ['none', '', '', false]],
    ['Intel Mac', { getPlatform: 'darwin', getArch: 'x64' }, 'Apple Silicon required|disabled', 'Uses Apple Silicon GPU',
      ['Chip: Intel (x64)|', 'Acceleration: Unsupported on macOS (requires Apple Silicon)|warning', 'Framework: Apple Silicon required (Parakeet v3 / MLX / CoreML)|',
        'Diagnostics: Apple Silicon (arm64) is required on macOS for Parakeet v3 and local AI.|'], ['none', '', '', false]],
    ['another system', { getPlatform: 'freebsd' }, 'Unsupported|disabled', 'GPU acceleration is not supported on this platform.',
      ['Platform: freebsd|', 'Acceleration: CPU only|', 'GPU setup: Unsupported|warning', 'Diagnostics: No GPU runtime is configured for this operating system.|'], OFF],
    ['no system name', { getPlatform: '' }, 'Unsupported|disabled', 'GPU acceleration is not supported on this platform.',
      ['Platform: unknown|', 'Acceleration: CPU only|', 'GPU setup: Unsupported|warning', 'Diagnostics: No GPU runtime is configured for this operating system.|'], OFF],
    ['Windows with CUDA 13 and cuDNN', win(CUDA), 'CUDA 13 Ready|enabled', windows, ['GPU detected: RTX|success', 'NVIDIA driver: 585.10|', 'GPU setup: System CUDA 13.1 · cuDNN 9|'], OFF],
    ['Windows with several cuDNN', win({ ...CUDA, cudnn9: { found: true, cudaMajor: 12, installations: [{ cudaMajor: 12 }, { cudaMajor: 13 }] } }), 'CUDA 13 Ready|enabled', windows,
      ['GPU detected: RTX|success', 'NVIDIA driver: 585.10|', 'GPU setup: System CUDA 13.1 · cuDNN 9|'], OFF],
    ['Windows with cuDNN for CUDA 12', win({ ...CUDA, cudnn9: { found: true, cudaMajor: 13, installations: [{ cudaMajor: 12 }] } }), 'CUDA 13 Ready|enabled', windows,
      ['GPU detected: RTX|success', 'NVIDIA driver: 585.10|', 'GPU setup: System CUDA 13.1|'], OFF],
    ['Windows with a driver only', win(null, { gpuName: '' }), 'Driver detected|enabled', windows, ['GPU detected: NVIDIA GPU|success', 'NVIDIA driver: Detected|'], OFF],
    ['Windows with an old GPU', win({ driver: { ...DRIVER, computeCapability: '6.1' }, cuda13: CUDA.cuda13 }), 'CPU only|disabled', 'RTX is older than Turing',
      ['GPU detected: RTX|warning', 'NVIDIA driver: 585.10|', 'GPU setup: CPU (int8) transcription|'], OFF],
    ['Windows with a driver that is too old', win({ driver: { available: true, driverVersion: '500' }, cuda13: CUDA.cuda13, backends: { llamaCpp: { status: 'driver_too_old' } } }),
      'Driver update needed|disabled', 'RTX detected, but the NVIDIA driver is too old', ['GPU detected: RTX|success', 'NVIDIA driver: 500 · Update needed|warning'], OFF],
    ['Windows with an old driver of unknown version', win({ backends: { llamaCpp: { status: 'driver_too_old' } } }), 'Driver update needed|disabled', 'RTX detected, but the NVIDIA driver is too old',
      ['GPU detected: RTX|success', 'NVIDIA driver: Update needed|warning'], OFF],
    ['Windows without a GPU', win(null, { hasGPU: false }), 'CPU only|disabled', 'No NVIDIA GPU or driver was detected.', NO_GPU, OFF],
    ['Windows with a check that failed', win(null, { hasGPU: false, probeError: 'nvidia-smi did not answer in time.' }), 'Could not check|disabled', 'The check of the NVIDIA GPU did not work.', UNCHECKED, OFF],
    ['Linux', linux({ hasGPU: true, gpuName: 'RTX', driverVersion: ' 580.65.06 ' }), 'Driver detected|enabled', windows, ['GPU detected: RTX|success', 'NVIDIA driver: 580.65.06|'], LINUX_OFF],
    ['Linux, driver named by the CUDA check', linux({ hasGPU: true }, { driverVersion: ' 590 ' }), 'Driver detected|enabled', windows, ['GPU detected: NVIDIA GPU|success', 'NVIDIA driver: 590|'], LINUX_OFF],
    ['Linux with a driver that is too old', linux({ hasGPU: true, gpuName: 'RTX', driverVersion: '470.10' }), 'Driver update needed|disabled', 'RTX detected, but the NVIDIA driver is too old',
      ['GPU detected: RTX|success', 'NVIDIA driver: 470.10 · Update needed|warning'], LINUX_OFF],
    ['Linux with a check that failed', linux({ hasGPU: false, probeError: 'nvidia-smi timed out.' }), 'Could not check|disabled', 'The check of the NVIDIA GPU did not work.', UNCHECKED, LINUX_OFF],
    ['Linux with a GPU whose driver could not be read', linux({ hasGPU: true, gpuName: 'RTX', probeError: 'nvidia-smi timed out.' }), 'Could not check|disabled', 'RTX detected, but its driver could not be checked.',
      ['GPU detected: RTX|success', 'NVIDIA driver: Could not check|warning'], LINUX_OFF],
    ['Linux, no driver version', linux({ hasGPU: true, computeCapability: '7.5' }), 'Driver detected|enabled', windows, ['GPU detected: NVIDIA GPU|success', 'NVIDIA driver: Detected|'], LINUX_OFF],
    ['Linux with an old GPU', linux({ hasGPU: true, gpuName: 'GTX', computeCapability: '6.1' }), 'CPU transcription|disabled', 'GTX is older than Turing',
      ['GPU detected: GTX|warning', 'NVIDIA driver: Detected|', 'GPU setup: CPU (int8) transcription|'], LINUX_OFF],
    ['Linux without a GPU', linux({ hasGPU: false }), 'CPU transcription|disabled', 'No NVIDIA GPU was detected.', NO_GPU, LINUX_OFF],
    ['Linux with the older runtime', linux({ hasGPU: true, gpuName: 'RTX' }, { managedRuntimePresent: true }), 'Driver detected|enabled', windows,
      ['GPU detected: RTX|success', 'NVIDIA driver: Detected|', 'GPU setup: Older CUDA 12 runtime installed|warning'], ['flex', 'none', 'block', true]],
  ];
  // One page goes through all of them, so nothing of the state before may stay.
  const page = open({});
  for (const [name, answers, badge, description, rows, buttons] of table) {
    for (const button of ['gpu-actions', 'install-gpu-btn', 'uninstall-gpu-btn']) page.byId(button).style.display = '';
    page.byId('install-gpu-btn').disabled = false;
    page.byId('store-gpu-panel').hidden = false;
    page.byId('gpu-info').style.display = 'none';
    Object.assign(page.answers, { getArch: 'x64' }, answers);
    await page.page.checkGPUStatus();
    assert.deepEqual([page.badge(), page.rows(), page.buttons()], [badge, rows, buttons], name);
    assert.ok(page.byId('gpu-description').textContent.startsWith(description), `${name}: ${page.byId('gpu-description').textContent}`);
    assert.deepEqual([page.byId('store-gpu-panel').hidden, page.byId('gpu-info').style.display], [true, ''], name);
  }
});

test('a check starts from an empty card', async () => {
  let release;
  const { page, byId, badge, rows } = open({ getPlatform: () => new Promise((resolve) => { release = resolve; }), getArch: 'x64' });
  for (const n of [3, 4]) Object.assign(byId(`gpu-value-${n}`), { textContent: 'old', className: 'info-value warning' });
  byId('gpu-row-3').hidden = true;
  byId('gpu-row-3').style.display = 'none';
  byId('gpu-row-4').style.display = 'none';
  const checking = page.checkGPUStatus();
  await settle();
  assert.equal(badge(), 'Checking…|');
  assert.deepEqual(rows().slice(2), [': |']);
  assert.deepEqual([byId('gpu-row-3').style.display, byId('gpu-row-4').style.display, byId('gpu-row-4').hidden, byId('gpu-value-4').className, byId('gpu-value-4').textContent], ['', '', true, 'info-value', '']);
  const { textContent, title, dataset } = byId('install-gpu-btn');
  assert.deepEqual([textContent, title, dataset.mode], ['Install GPU acceleration', 'Install CUDA libraries needed by AvaNevis', 'install']);
  release('freebsd');
  await checking;
});

test('after a check every view that depends on the GPU is told once, in the same order', async () => {
  const gpuInfo = { hasGPU: true, systemCuda: null };
  const { page, calls, run, set } = open({ ...linux(gpuInfo, { installed: true }), getArch: 'arm64' });
  const status = { features: {} };
  set({ aiAddonStatusSnapshot: status, transcriptionQueueState: { jobs: [{ meetingId: '1' }] } });
  const state = { platform: 'linux', gpuInfo, cudaInfo: { installed: true }, distributionMode: { isStoreBuild: false } };
  const told = (arch) => [['updateGPUCTA', state], ['updateCudaRuntimeWarning', state], 'getArch',
    ['renderDirectGpuSettingsGuidance', { platform: 'linux', arch, gpuInfo, cudaInfo: state.cudaInfo, systemCuda: null, isStoreBuild: false }],
    ['syncActivityPacingState', [{ meetingId: '1' }]], ['renderActivityList'], ['updateHomeAiAddonCTA', status], ['renderChatOnboardingAndComposer'],
    ['refreshCurrentMeetingEmptySummaryPlaceholder'], ['updateAiAddonSettings', status], ['renderCudaMigrationCard']];
  await page.checkGPUStatus();
  assert.deepEqual(calls.splice(0), ['getPlatform', 'getDistributionMode', 'checkGPU', 'checkCUDA', ...told('arm64')]);
  const remembered = () => plain(run('[homePromptContext, lastGpuCheckInfo, lastCudaCheckInfo]'));
  assert.deepEqual(remembered(), [{ platform: 'linux', arch: 'arm64', hasNvidiaGpu: true, cudaInstalled: true }, gpuInfo, { installed: true }]);

  // The architecture of the check before stays when it cannot be read again.
  page.electronAPI.getArch = async () => { calls.push('getArch'); throw new Error('Gone.'); };
  await page.checkGPUStatus();
  assert.deepEqual(calls.splice(4), told('arm64'));
  set({ aiAddonStatusSnapshot: null });
  calls.length = 0;
  await page.checkGPUStatus();
  assert.ok(calls.every(([name]) => name !== 'updateAiAddonSettings'));

  // A system without these checks keeps the last results.
  page.electronAPI.getPlatform = async () => 'freebsd';
  await page.checkGPUStatus();
  assert.deepEqual(remembered(), [{ platform: 'freebsd', arch: 'arm64', hasNvidiaGpu: false, cudaInstalled: false }, gpuInfo, { installed: true }]);
});

test('the Store edition shows its own panel and leaves the rows alone', async () => {
  const systemCuda = { driver: { available: true, gpuName: 'RTX' }, overallStatus: 'ready' };
  const views = ['getArch', 'syncActivityPacingState', 'renderActivityList', 'updateHomeAiAddonCTA', 'renderChatOnboardingAndComposer', 'refreshCurrentMeetingEmptySummaryPlaceholder', 'renderCudaMigrationCard'];
  for (const [name, answers, asked, shown, gpuInfo] of [
    ['with the CUDA check', { checkCUDA: { systemCuda } }, ['checkCUDA'], systemCuda, { hasGPU: true, gpuName: 'RTX' }],
    ['with a second check', { checkCUDA: { installed: false }, recheckSystemCuda: { driver: { available: false } } }, ['checkCUDA', 'recheckSystemCuda'], { driver: { available: false } }, { hasGPU: false, gpuName: null }],
    ['without an answer', { checkCUDA: null }, ['checkCUDA'], null, { hasGPU: false, gpuName: null }],
  ]) {
    const { page, calls, run, byId, badge } = open({ getPlatform: 'win32', getArch: 'x64', ...answers }, { isStoreBuild: true });
    byId('store-gpu-panel').hidden = true;
    await page.checkGPUStatus();
    assert.deepEqual(calls.slice(0, 2 + asked.length + 1), ['getPlatform', 'getDistributionMode', ...asked, ['renderStoreGpuStatusPanel', shown, { isRechecking: false }]], name);
    assert.deepEqual(calls.map((call) => (Array.isArray(call) ? call[0] : call)).filter((call) => views.includes(call)), views, name);
    const guidance = calls.find(([call]) => call === 'renderDirectGpuSettingsGuidance')[1];
    assert.deepEqual([guidance.gpuInfo, guidance.isStoreBuild], [gpuInfo, true], name);
    assert.deepEqual(plain(run('lastStoreSystemCudaStatus')), shown, name);
    assert.deepEqual([byId('store-gpu-panel').hidden, badge(), byId('gpu-label-1').textContent], [true, 'Checking…|', ''], name);
  }
});

test('a failed check says so, whichever question failed, and still tells the views', async () => {
  for (const [name, answers] of [
    ['platform', { getPlatform: new Error('x') }],
    ['GPU', { getPlatform: 'win32', checkGPU: new Error('x') }],
    ['CUDA', linux({ hasGPU: true }, new Error('x'))],
    ['Mac chip', { getPlatform: 'darwin', getArch: new Error('x') }],
  ]) {
    const { page, calls, byId, badge, rows, buttons, run } = open({ getArch: 'x64', ...answers });
    byId('direct-gpu-guidance').hidden = false;
    await page.checkGPUStatus();
    assert.deepEqual([badge(), byId('gpu-description').textContent, rows().map((row) => row.split(': ')[1]), buttons()[0]],
      ['Error|disabled', 'Failed to detect system configuration.', ['Unavailable|', 'Unavailable|'], 'none'], name);
    assert.equal(byId('direct-gpu-guidance').hidden, true, name);
    const told = calls.map((call) => (Array.isArray(call) ? call[0] : call));
    assert.deepEqual([told.includes('renderDirectGpuSettingsGuidance'), told.at(-1)], [false, 'renderCudaMigrationCard'], name);
    assert.equal(run('homePromptContext').hasNvidiaGpu, name === 'CUDA' ? true : null, name);
  }
});

test('a page without the optional parts of the card still shows the rest', async () => {
  const missing = ['store-gpu-panel', 'gpu-info', 'gpu-row-3', 'gpu-row-4', 'gpu-label-4', 'gpu-value-4', 'direct-gpu-guidance'];
  for (const [answers, expected] of [
    [{ getPlatform: 'darwin', getArch: 'arm64' }, 'Enabled (Metal)|enabled'], [{ getPlatform: 'darwin', getArch: 'x64' }, 'Apple Silicon required|disabled'],
    [win(CUDA), 'CUDA 13 Ready|enabled'], [win(null), 'Driver detected|enabled'], [win(null, { hasGPU: false }), 'CPU only|disabled'],
    [linux({ hasGPU: true }), 'Driver detected|enabled'], [linux({ hasGPU: false }), 'CPU transcription|disabled'], [linux({ hasGPU: true }, { managedRuntimePresent: true }), 'Driver detected|enabled'],
    [{ getPlatform: 'freebsd' }, 'Unsupported|disabled'], [{ getPlatform: new Error('x') }, 'Error|disabled'],
  ]) {
    const { page, badge } = open({ getArch: 'x64', ...answers }, { missing });
    await page.checkGPUStatus();
    assert.equal(badge(), expected);
  }
});

test('of two checks at once the newest one is shown, also when it fails', async () => {
  for (const newestFails of [false, true]) {
    const asked = [];
    const page = open({ getPlatform: 'win32', getArch: 'x64', checkGPU: () => new Promise((resolve, reject) => { asked.push({ resolve, reject }); }) });
    const older = page.page.checkGPUStatus();
    await settle();
    const newest = page.page.checkGPUStatus();
    await settle();
    let olderDone = false;
    void older.then(() => { olderDone = true; });
    if (newestFails) asked[1].reject(new Error('no answer'));
    else asked[1].resolve({ hasGPU: true, gpuName: 'RTX', systemCuda: CUDA });
    await newest;
    const shown = [page.badge(), page.rows(), page.run('homePromptContext').hasNvidiaGpu];
    assert.equal(shown[0], newestFails ? 'Error|disabled' : 'CUDA 13 Ready|enabled');
    asked[0].resolve({ hasGPU: newestFails, gpuName: 'Old' });
    await older;
    assert.equal(olderDone, true);
    assert.deepEqual([page.badge(), page.rows(), page.run('homePromptContext').hasNvidiaGpu], shown);
  }
});

test('a caller whose check was replaced waits for the result that is shown', async () => {
  const asked = [];
  const { page, run } = open({ getPlatform: 'win32', getArch: 'x64', checkGPU: () => new Promise((resolve) => { asked.push(resolve); }) });
  let done = false;
  const older = page.checkGPUStatus().then(() => { done = true; });
  await settle();
  void page.checkGPUStatus();
  await settle();
  asked[0]({ hasGPU: false });
  await settle();
  assert.equal(done, false);
  asked[1]({ hasGPU: true });
  await older;
  assert.equal(run('homePromptContext').hasNvidiaGpu, true);
});

test('a re-check of the system CUDA and a check at the same time also show the newest one', async () => {
  const asked = [];
  const page = open({
    getPlatform: 'win32', getArch: 'x64', checkCUDA: () => ({ installed: true, systemCuda: CUDA }),
    recheckSystemCuda: () => new Promise((resolve, reject) => { asked.push({ resolve, reject }); }),
  }, { isStoreBuild: true });
  const recheck = page.page.recheckStoreSystemCuda();
  await page.page.checkGPUStatus();
  asked[0].resolve({ driver: { available: false } });
  await recheck;
  assert.equal(page.run('homePromptContext').hasNvidiaGpu, true);
  assert.equal(page.run('lastStoreSystemCudaStatus').driver.available, true);
});

test('a GPU that could not be read is never called missing, on any part of the page, and Re-check asks again', async () => {
  const probeError = 'nvidia-smi did not answer in time.';
  for (const answers of [win(null, { hasGPU: false, probeError }), linux({ hasGPU: false, probeError })]) {
    const opened = open({ getArch: 'x64', recheckSystemCuda: {}, ...answers }, { quiet: false });
    const { page, byId, run, calls } = opened;
    page.refreshTranscriptionEngineStatus = async () => { calls.push('engine'); };
    page.refreshAiAddonSettings = async () => { calls.push('addons'); };
    byId('direct-gpu-recheck-btn').hidden = true;
    await page.checkGPUStatus();
    assert.equal(run('homePromptContext').hasNvidiaGpu, null);
    assert.equal(byId('direct-gpu-guidance').hidden, false);
    assert.equal(byId('direct-gpu-guidance-title').textContent, 'Could not check the NVIDIA GPU');
    assert.equal(byId('direct-gpu-guidance-body').textContent, `${probeError} Select Re-check to try again.`);
    assert.equal(byId('direct-gpu-recheck-btn').hidden, false);
    for (const backend of ['parakeet', 'speakrs', 'summary']) {
      const guidance = page.gpuStatusHelpers.buildBackendGpuGuidance({ backend, platform: answers.getPlatform, gpuInfo: answers.checkGPU });
      assert.equal(guidance.title, 'Could not check the NVIDIA GPU', backend);
    }
    const upgrade = page.cudaMigrationHelpers.detectCudaMigrationState({
      platform: answers.getPlatform,
      gpuInfo: answers.checkGPU,
      parakeetCudaStatus: { status: 'repair-required', runtimeOutdated: true, device: 'cuda', legacyCudaMajor: 12 },
    });
    assert.equal(upgrade.parakeetCudaLegacy.blocked, false, 'an unknown GPU does not block the upgrade; main checks it again');

    // The next check finds the GPU. On Windows another part of the app may have scanned since, so a new scan is asked for.
    calls.length = 0;
    opened.answers.recheckSystemCuda = CUDA;
    opened.answers.checkGPU = { hasGPU: true, gpuName: 'RTX', driverVersion: '590.10' };
    await page.recheckDirectGpu();
    assert.deepEqual(calls.filter((name) => /^(recheck|checkGPU)/.test(name)), [answers.getPlatform === 'win32' ? 'recheckSystemCuda' : 'checkGPU']);
    assert.deepEqual(calls.slice(-2), ['engine', 'addons']);
    assert.equal(run('homePromptContext').hasNvidiaGpu, true);
    assert.deepEqual([byId('direct-gpu-guidance').hidden, byId('direct-gpu-recheck-btn').disabled], [true, false]);
  }
});

test('a GPU with a name and a driver that could not be read offers Re-check and promises no feature', async () => {
  const checkGPU = { hasGPU: true, gpuName: 'RTX', probeError: 'nvidia-smi timed out.' };
  const { page, byId, run } = open({ getArch: 'x64', ...linux(checkGPU) }, { quiet: false });
  byId('direct-gpu-recheck-btn').hidden = true;
  await page.checkGPUStatus();
  assert.equal(run('homePromptContext').hasNvidiaGpu, true);
  assert.equal(byId('direct-gpu-guidance-title').textContent, 'Could not check the NVIDIA driver');
  assert.equal(byId('direct-gpu-guidance-body').textContent, 'nvidia-smi timed out. Select Re-check to try again.');
  assert.equal(byId('direct-gpu-recheck-btn').hidden, false);
  for (const backend of ['parakeet', 'speakrs', 'summary']) {
    const guidance = page.gpuStatusHelpers.buildBackendGpuGuidance({ backend, platform: 'linux', gpuInfo: checkGPU });
    assert.equal(guidance.title, 'Could not check the NVIDIA driver', backend);
  }
});

const FAILED = { driver: { available: false, probeError: 'nvidia-smi timed out.' }, backends: {} };

test('Speaker Identification is promised only for a GPU that is known to work, not for the driver alone', async () => {
  const gpu = { hasGPU: true, gpuName: 'RTX', driverVersion: '550.54', statusCode: 'driverTooOld' };
  for (const [computeCapability, note, title] of [
    ['8.6', /Speaker Identification works with this GPU and driver\./, /ready/],
    [null, /Whether this GPU supports Speaker Identification could not be checked\./, /^Could not check the NVIDIA GPU$/],
  ]) {
    const checkGPU = { ...gpu, computeCapability };
    const { page, byId } = open({ getArch: 'x64', ...linux(checkGPU) }, { quiet: false });
    await page.checkGPUStatus();
    assert.match(byId('direct-gpu-guidance-body').textContent, note);
    assert.equal(byId('direct-gpu-recheck-btn').hidden, false);
    assert.match(page.gpuStatusHelpers.buildBackendGpuGuidance({ backend: 'speakrs', platform: 'linux', gpuInfo: checkGPU }).title, title);
  }
});

test('Re-check on Windows is one scan, and the whole page shows its result, also when it failed', async () => {
  for (const [answer, gpu, driver, hasNvidiaGpu] of [
    [{ ...CUDA, driver: { ...DRIVER, gpuName: 'RTX' } }, 'RTX', '585.10', true],
    [FAILED, 'Could not check', 'Could not check', null],
    [new Error('The scan did not end in time.'), 'Could not check', 'Could not check', null],
  ]) {
    // Another scan would find something else.
    const opened = open({ getArch: 'x64', recheckSystemCuda: answer, ...win(null, { hasGPU: false }) }, { quiet: false });
    opened.page.refreshTranscriptionEngineStatus = async () => {};
    opened.page.refreshAiAddonSettings = async () => { throw new Error('x'); };
    await opened.page.checkGPUStatus();
    assert.equal(opened.byId('direct-gpu-recheck-btn').hidden, false, 'also for a computer where no GPU was found');
    opened.calls.length = 0;
    await opened.page.recheckDirectGpu();
    assert.deepEqual(opened.calls.filter((name) => /^(recheck|check)/.test(name)), ['recheckSystemCuda']);
    assert.deepEqual([opened.byId('gpu-value-1').textContent, opened.byId('gpu-value-2').textContent], [gpu, driver]);
    assert.equal(opened.run('homePromptContext').hasNvidiaGpu, hasNvidiaGpu);
    assert.equal(opened.byId('direct-gpu-recheck-btn').disabled, false);
  }
});

test('Re-check in a Store build is one scan, and the panel and what is ready come from its result', async () => {
  const ready = { ...CUDA, backends: { parakeetGpu: { ready: true } } };
  for (const [answer, hasNvidiaGpu, cudaInstalled] of [[ready, true, true], [CUDA, true, false], [FAILED, null, false]]) {
    const { page, calls, run } = open(
      // A second scan would find a computer that is ready.
      { getPlatform: 'win32', getArch: 'x64', recheckSystemCuda: answer, checkCUDA: { installed: true, systemCuda: ready } },
      { isStoreBuild: true },
    );
    await page.recheckStoreSystemCuda();
    assert.deepEqual(calls.filter((name) => /^(recheck|check)/.test(name)), ['recheckSystemCuda']);
    assert.equal(run('lastStoreSystemCudaStatus'), answer);
    assert.equal(run('lastCudaCheckInfo').systemCuda, answer);
    const { hasNvidiaGpu: found, cudaInstalled: installed } = run('homePromptContext');
    assert.deepEqual([found, installed], [hasNvidiaGpu, cudaInstalled]);
  }
});

test('Re-check in the guide is one scan too', async () => {
  for (const [isStoreBuild, answers] of [[true, { checkCUDA: { installed: true } }], [false, { checkGPU: { hasGPU: true } }]]) {
    const { page, calls, run } = open({ getPlatform: 'win32', getArch: 'x64', recheckSystemCuda: FAILED, ...answers }, { isStoreBuild });
    page.renderOnboardingWizardIfOpen = () => {};
    page.refreshHomeAiAddonPrompt = async () => {};
    await page.recheckOnboardingSystemCuda();
    assert.deepEqual(calls.filter((name) => /^(recheck|check)/.test(name)), ['recheckSystemCuda']);
    assert.equal(run('homePromptContext').hasNvidiaGpu, null);
  }
});

test('the Store panel says that the check did not work', () => {
  const { page } = open({});
  const view = page.gpuStatusHelpers.buildStoreGpuStatusViewModel({ overallStatus: 'cpu_only', driver: { available: false, probeError: 'nvidia-smi failed.' }, backends: {} });
  assert.equal(view.badgeText, 'Not checked');
  assert.equal(view.components[0].value, 'Could not check');
  assert.match(view.guidance.body, /^nvidia-smi failed\. /);
});
