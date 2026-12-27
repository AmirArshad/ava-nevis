'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');

const { readAppSource } = require('./renderer-source-helpers');
const gpuStatusHelpers = require('../../src/renderer/gpu-status-helpers');
const gpuSettingsHelpers = require('../../src/renderer/gpu-settings-helpers');

const appSource = readAppSource();

function extractBalancedSource(source, startMarker) {
  const start = source.indexOf(startMarker);
  assert.notEqual(start, -1, startMarker);
  const signatureEnd = source.indexOf(') {', start);
  assert.notEqual(signatureEnd, -1, startMarker);
  const open = signatureEnd + 2;
  let depth = 0;
  for (let i = open; i < source.length; i += 1) {
    if (source[i] === '{') depth += 1;
    else if (source[i] === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(start, i + 1);
    }
  }
  assert.fail(`unbalanced braces after ${startMarker}`);
  return '';
}

function makeEl(tagName = 'div', id = '') {
  const classes = new Set();
  const el = {
    tagName: tagName.toUpperCase(),
    id,
    hidden: false,
    disabled: false,
    textContent: '',
    href: '',
    target: '',
    rel: '',
    title: '',
    style: {},
    dataset: {},
    attributes: {},
    children: [],
    get className() {
      return [...classes].join(' ');
    },
    set className(val) {
      classes.clear();
      for (const token of String(val || '').split(/\s+/).filter(Boolean)) {
        classes.add(token);
      }
    },
    classList: {
      add(...tokens) { tokens.forEach((t) => classes.add(t)); },
      remove(...tokens) { tokens.forEach((t) => classes.delete(t)); },
      contains(t) { return classes.has(t); },
    },
    setAttribute(k, v) { this.attributes[k] = String(v); },
    append(...nodes) { this.children.push(...nodes); },
    appendChild(node) { this.children.push(node); return node; },
    replaceChildren(...nodes) { this.children = [...nodes]; },
  };
  return el;
}

function createGpuRendererHarness({
  platform,
  arch = 'x64',
  distributionMode,
  gpuInfo,
  cudaInfo,
  systemCuda = null,
  checkGpuError = null,
}) {
  const ids = [
    'gpu-status-badge', 'gpu-description', 'gpu-info', 'store-gpu-panel',
    'gpu-label-1', 'gpu-value-1', 'gpu-label-2', 'gpu-value-2',
    'gpu-label-3', 'gpu-value-3', 'gpu-row-3',
    'gpu-label-4', 'gpu-value-4', 'gpu-row-4',
    'install-gpu-btn', 'uninstall-gpu-btn', 'gpu-actions',
    'direct-gpu-guidance', 'direct-gpu-guidance-title', 'direct-gpu-guidance-body', 'direct-gpu-guidance-links',
    'store-gpu-components', 'store-gpu-feature-list', 'store-gpu-guidance',
    'store-gpu-guidance-title', 'store-gpu-guidance-body', 'store-gpu-links', 'recheck-system-cuda-btn',
  ];
  const elements = Object.fromEntries(ids.map((id) => [id, makeEl('div', id)]));
  const state = { platform, arch, distributionMode, gpuInfo, cudaInfo, systemCuda };

  const context = {
    console: { error() {}, warn() {}, log() {} },
    document: {
      getElementById: (id) => elements[id] || null,
      createElement: (tag) => makeEl(tag),
      createElementNS: (_ns, tag) => makeEl(tag),
    },
    window: {
      electronAPI: {
        getPlatform: async () => state.platform,
        getArch: async () => state.arch,
        checkGPU: async () => {
          if (checkGpuError) throw checkGpuError;
          return state.gpuInfo;
        },
        checkCUDA: async () => state.cudaInfo,
        recheckSystemCuda: async () => state.systemCuda,
      },
    },
    getCachedDistributionMode: async () => state.distributionMode,
    ...gpuStatusHelpers,
    ...gpuSettingsHelpers,
    homePromptContext: { arch },
    gpuStatusChecks: gpuSettingsHelpers.createNewestCheck(),
    newestGpuStatusCheck: null,
    lastGpuCheckInfo: null,
    lastCudaCheckInfo: null,
    lastStoreSystemCudaStatus: null,
    aiAddonStatusSnapshot: null,
    transcriptionQueueState: { jobs: [] },
    updateGPUCTA() {},
    updateCudaRuntimeWarning() {},
    updateHomeAiAddonCTA() {},
  };

  vm.createContext(context);
  vm.runInContext([
    extractBalancedSource(appSource, 'function createExternalLinkIcon() {'),
    extractBalancedSource(appSource, 'function renderOfficialGuidanceLinks(container, links) {'),
    extractBalancedSource(appSource, 'function renderDirectGpuSettingsGuidance('),
    extractBalancedSource(appSource, 'function renderStoreGpuStatusPanel('),
    extractBalancedSource(appSource, 'function renderStoreGpuRecheckButton('),
    extractBalancedSource(appSource, 'function getGpuStatusElements() {'),
    extractBalancedSource(appSource, 'function resetGpuStatusCard('),
    extractBalancedSource(appSource, 'function renderMacGpuStatus('),
    extractBalancedSource(appSource, 'function renderWindowsGpuStatus('),
    extractBalancedSource(appSource, 'function renderLinuxGpuStatus('),
    extractBalancedSource(appSource, 'function renderUnsupportedGpuStatus('),
    extractBalancedSource(appSource, 'function renderFailedGpuStatus('),
    extractBalancedSource(appSource, 'function refreshGpuDependentViews('),
    extractBalancedSource(appSource, 'function readHasNvidiaGpu('),
    extractBalancedSource(appSource, 'function readScannedGpu('),
    extractBalancedSource(appSource, 'async function checkGPUStatus('),
    extractBalancedSource(appSource, 'async function runGpuStatusCheck('),
  ].join('\n'), context);

  return { elements, state, runCheck: () => context.checkGPUStatus() };
}

test('Direct Windows ready -> outdated -> ready transitions clear hidden diagnostics, show guidance once, and avoid stale classes or colons', async () => {
  const readySystemCuda = {
    overallStatus: 'ready',
    driver: { available: true, gpuName: 'NVIDIA GeForce RTX 4070', driverVersion: '585.10', maxCudaVersion: '13.1', maxCudaMajor: 13, computeCapability: '8.9' },
    cuda13: { major: 13, minor: 1, version: '13.1' },
    cudnn9: { found: true, version: '9.10', cudaMajor: 13, installations: [{ version: '9.10', cudaMajor: 13 }] },
    backends: {
      speakrs: { ready: true, status: 'ready' },
      llamaCpp: { ready: true, status: 'ready', cudaMajor: 13 },
      parakeetGpu: { ready: true, status: 'ready' },
    },
  };
  const outdatedSystemCuda = {
    overallStatus: 'driver_too_old',
    driver: { available: true, gpuName: 'NVIDIA GeForce RTX 4070', driverVersion: '520.56', maxCudaVersion: '11.8', maxCudaMajor: 11, computeCapability: '8.9' },
    cuda13: null,
    cudnn9: { found: false },
    backends: {
      speakrs: { ready: false, status: 'driver_too_old' },
      llamaCpp: { ready: false, status: 'driver_too_old', cudaMajor: 13 },
      parakeetGpu: { ready: false, status: 'driver_too_old' },
    },
  };

  const harness = createGpuRendererHarness({
    platform: 'win32',
    distributionMode: { distributionMode: 'direct', isStoreBuild: false },
    gpuInfo: { hasGPU: true, gpuName: 'NVIDIA GeForce RTX 4070', computeCapability: '8.9', systemCuda: readySystemCuda },
    cudaInfo: { installed: true, managedRuntimePresent: false },
  });

  // 1. Ready state
  await harness.runCheck();
  const { elements } = harness;
  assert.equal(elements['gpu-status-badge'].textContent, 'CUDA 13 Ready');
  assert.equal(elements['gpu-status-badge'].className, 'setting-badge enabled');
  for (const labelId of ['gpu-label-1', 'gpu-label-2', 'gpu-label-3', 'gpu-label-4']) {
    assert.doesNotMatch(elements[labelId].textContent, /:$/, `${labelId} must not end with colon`);
  }
  assert.equal(elements['gpu-value-1'].textContent, 'NVIDIA GeForce RTX 4070');
  assert.equal(elements['gpu-value-2'].textContent, '585.10');
  assert.equal(elements['gpu-value-2'].className, 'info-value');
  assert.equal(elements['gpu-row-3'].hidden, false);
  assert.equal(elements['gpu-value-3'].textContent, 'System CUDA 13.1 · cuDNN 9');
  assert.equal(elements['gpu-row-4'].hidden, true);
  assert.equal(elements['gpu-value-4'].textContent, '');
  assert.equal(elements['direct-gpu-guidance'].hidden, true);
  assert.equal(elements['gpu-actions'].style.display, 'none');

  // 2. Transition to outdated driver
  harness.state.gpuInfo = { hasGPU: true, gpuName: 'NVIDIA GeForce RTX 4070', computeCapability: '8.9', systemCuda: outdatedSystemCuda };
  await harness.runCheck();
  assert.equal(elements['gpu-status-badge'].textContent, 'Driver update needed');
  assert.equal(elements['gpu-status-badge'].className, 'setting-badge disabled');
  assert.equal(elements['gpu-value-2'].textContent, '520.56 · Update needed');
  assert.equal(elements['gpu-value-2'].className, 'info-value warning');
  assert.equal(elements['gpu-row-3'].hidden, true);
  assert.equal(elements['gpu-row-4'].hidden, true);
  assert.equal(elements['gpu-value-4'].textContent, '');
  assert.equal(elements['direct-gpu-guidance'].hidden, false);
  assert.equal(elements['direct-gpu-guidance-title'].textContent, 'Update your NVIDIA driver');
  assert.equal(
    elements['direct-gpu-guidance-body'].textContent,
    'Install NVIDIA driver 580.00 or newer for CUDA 13 features, then restart AvaNevis.',
  );
  // Guidance links carry aria-hidden SVG icon
  assert.equal(elements['direct-gpu-guidance-links'].children.length, 1);
  const linkAnchor = elements['direct-gpu-guidance-links'].children[0];
  assert.equal(linkAnchor.textContent, 'Download NVIDIA drivers');
  assert.equal(linkAnchor.children.length, 1);
  assert.equal(linkAnchor.children[0].tagName, 'SVG');
  assert.equal(linkAnchor.children[0].attributes['aria-hidden'], 'true');

  // 3. Transition back to ready -> no stale warning classes, guidance hidden and cleared
  harness.state.gpuInfo = { hasGPU: true, gpuName: 'NVIDIA GeForce RTX 4070', computeCapability: '8.9', systemCuda: readySystemCuda };
  await harness.runCheck();
  assert.equal(elements['gpu-status-badge'].textContent, 'CUDA 13 Ready');
  assert.equal(elements['gpu-status-badge'].className, 'setting-badge enabled');
  assert.equal(elements['gpu-value-2'].textContent, '585.10');
  assert.equal(elements['gpu-value-2'].className, 'info-value');
  assert.equal(elements['gpu-row-3'].hidden, false);
  assert.equal(elements['gpu-value-3'].textContent, 'System CUDA 13.1 · cuDNN 9');
  assert.equal(elements['gpu-row-4'].hidden, true);
  assert.equal(elements['gpu-value-4'].textContent, '');
  assert.equal(elements['direct-gpu-guidance'].hidden, true);
  assert.equal(elements['direct-gpu-guidance-body'].textContent, '');
});

test('Linux legacy CUDA 12 shows guidance once, hides row 4, and preserves Uninstall button', async () => {
  const harness = createGpuRendererHarness({
    platform: 'linux',
    distributionMode: { distributionMode: 'direct', isStoreBuild: false },
    gpuInfo: { hasGPU: true, gpuName: 'NVIDIA GeForce RTX 4070', computeCapability: '8.9' },
    cudaInfo: { installed: true, managedRuntimePresent: true, statusCode: 'ready' },
  });

  await harness.runCheck();
  const { elements } = harness;
  assert.equal(elements['gpu-value-1'].textContent, 'NVIDIA GeForce RTX 4070');
  assert.equal(elements['gpu-value-2'].textContent, 'Detected');
  assert.equal(elements['gpu-row-3'].hidden, false);
  assert.equal(elements['gpu-value-3'].textContent, 'Older CUDA 12 runtime installed');
  assert.equal(elements['gpu-value-3'].className, 'info-value warning');
  assert.equal(elements['gpu-row-4'].hidden, true);
  assert.equal(elements['gpu-value-4'].textContent, '');
  assert.equal(elements['direct-gpu-guidance'].hidden, false);
  assert.equal(elements['direct-gpu-guidance-title'].textContent, 'Older CUDA 12 runtime still installed');
  assert.equal(elements['uninstall-gpu-btn'].style.display, 'block');
  assert.equal(elements['gpu-actions'].style.display, 'flex');
});

test('Store GPU status panel renders split driver component detail and SVG external-link icons', async () => {
  const storeSystemCuda = {
    overallStatus: 'partial',
    driver: { available: true, gpuName: 'NVIDIA GeForce RTX 4070', driverVersion: '585.10', maxCudaVersion: '13.1', maxCudaMajor: 13 },
    cuda12: { major: 12, minor: 8, version: '12.8' },
    cuda13: null,
    cudnn9: { found: false },
    backends: {
      speakrs: { ready: true, status: 'ready', reason: 'Ready with driver.' },
      llamaCpp: { ready: false, status: 'missing_cuda_toolkit', code: 'MISSING_CUDA_TOOLKIT', cudaMajor: 13, reason: 'Needs CUDA 13.', guidance: 'Install CUDA 13 Toolkit.' },
      parakeetGpu: { ready: false, status: 'incompatible_cuda_major', reason: 'Needs CUDA 13 + cuDNN 9.', guidance: 'Install CUDA 13 + cuDNN 9.' },
    },
  };
  const harness = createGpuRendererHarness({
    platform: 'win32',
    distributionMode: { distributionMode: 'store', isStoreBuild: true },
    gpuInfo: { hasGPU: true },
    cudaInfo: { installed: false, systemCuda: storeSystemCuda },
    systemCuda: storeSystemCuda,
  });

  await harness.runCheck();
  const { elements } = harness;
  assert.equal(elements['store-gpu-panel'].hidden, false);
  assert.equal(elements['store-gpu-components'].children.length, 3);

  const [driverCard, cudaCard, cudnnCard] = elements['store-gpu-components'].children;
  assert.equal(driverCard.children.length, 3);
  assert.equal(driverCard.children[1].textContent, 'NVIDIA GeForce RTX 4070');
  assert.equal(driverCard.children[2].className, 'store-gpu-component-detail');
  assert.equal(driverCard.children[2].textContent, 'Driver 585.10 · Supports CUDA 13.1');
  assert.equal(cudaCard.children.length, 2);
  assert.equal(cudnnCard.children.length, 2);

  assert.equal(elements['store-gpu-links'].children.length, 2);
  for (const anchor of elements['store-gpu-links'].children) {
    assert.equal(anchor.children.length, 1);
    assert.equal(anchor.children[0].tagName, 'SVG');
    assert.equal(anchor.children[0].attributes['aria-hidden'], 'true');
  }
});

test('checkGPUStatus error path marks rows unavailable and hides direct GPU guidance instead of claiming no NVIDIA GPU', async () => {
  const harness = createGpuRendererHarness({
    platform: 'win32',
    distributionMode: { distributionMode: 'direct', isStoreBuild: false },
    gpuInfo: null,
    cudaInfo: null,
    checkGpuError: new Error('probe failed'),
  });
  harness.elements['gpu-value-1'].textContent = 'Checking…';
  harness.elements['gpu-value-2'].textContent = 'Checking…';
  harness.elements['direct-gpu-guidance'].hidden = false;

  await harness.runCheck();
  const { elements } = harness;
  assert.equal(elements['gpu-status-badge'].textContent, 'Error');
  assert.equal(elements['gpu-description'].textContent, 'Failed to detect system configuration.');
  assert.equal(elements['gpu-value-1'].textContent, 'Unavailable');
  assert.equal(elements['gpu-value-2'].textContent, 'Unavailable');
  assert.equal(elements['direct-gpu-guidance'].hidden, true);
});
