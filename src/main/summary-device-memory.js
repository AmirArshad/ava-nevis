'use strict';

/**
 * Total and free memory of the GPU and the system, for the choice of a summary model.
 * One nvidia-smi probe runs at a time and its result is kept for 30 seconds.
 */

const { execFile } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { parseNvidiaMemory, classifyWindowsGpuAdapters } = require('../ai-addon/summary-device-fit');

function createSummaryDeviceMemory(context) {
  const {
    app,
    appState,
    isQuitCommitted,
  } = context;

  async function getSummaryDeviceMemory({ live = false, fresh = false } = {}) {
    if (fresh) {
      // A shared probe may have sampled VRAM before the model process exited.
      if (appState.summaryDeviceMemoryProbe) await appState.summaryDeviceMemoryProbe;
      if (isQuitCommitted()) return null;
    }
    const systemTotalBytes = os.totalmem();
    // Free memory is a transient, conservative reading (it may exclude reclaimable cache).
    const systemAvailableBytes = live ? os.freemem() : null;
    const withSystemMemory = async (snapshot) => {
      let gpuCompatibility = null;
      if (snapshot) {
        appState.summaryWindowsGpuCompatibility = null;
        gpuCompatibility = 'unknown';
      } else if (process.platform === 'win32') {
        if (live) {
          try {
            const gpuInfo = await app.getGPUInfo('basic');
            appState.summaryWindowsGpuCompatibility = classifyWindowsGpuAdapters(gpuInfo?.gpuDevice);
          } catch { /* An unavailable probe is not evidence of incompatible hardware. */ }
        }
        gpuCompatibility = appState.summaryWindowsGpuCompatibility;
      }
      return { ...(snapshot || {}), systemTotalBytes, systemAvailableBytes, gpuCompatibility };
    };
    if (process.platform === 'darwin') {
      return withSystemMemory({ totalBytes: systemTotalBytes, availableBytes: null });
    }
    if (!live && !fresh && Date.now() - appState.summaryDeviceMemoryReadAt < 30000) {
      const snapshot = appState.summaryDeviceMemorySnapshot;
      return withSystemMemory(snapshot && { ...snapshot, availableBytes: null });
    }
    if (!appState.summaryDeviceMemoryProbe) {
      const candidates = process.platform === 'win32'
        ? [
          process.env.SystemRoot && path.join(process.env.SystemRoot, 'System32', 'nvidia-smi.exe'),
          process.env.ProgramFiles && path.join(process.env.ProgramFiles, 'NVIDIA Corporation', 'NVSMI', 'nvidia-smi.exe'),
        ]
        : ['/usr/bin/nvidia-smi', '/usr/local/bin/nvidia-smi', '/opt/cuda/bin/nvidia-smi'];
      const executable = candidates.find((candidate) => candidate && fs.existsSync(candidate))
        || (process.platform === 'win32' ? 'nvidia-smi.exe' : (process.platform === 'linux' ? 'nvidia-smi' : null));
      if (!executable) {
        appState.summaryDeviceMemorySnapshot = null;
        appState.summaryDeviceMemoryReadAt = Date.now();
        return withSystemMemory(null);
      }
      appState.summaryDeviceMemoryProbe = new Promise((resolve) => {
        execFile(executable, ['--query-gpu=index,uuid,memory.total,memory.free', '--format=csv,noheader,nounits'], {
          timeout: 10000, windowsHide: true,
        }, (error, stdout) => {
          appState.summaryDeviceMemorySnapshot = error ? null : parseNvidiaMemory(stdout, process.env.CUDA_VISIBLE_DEVICES);
          appState.summaryDeviceMemoryReadAt = appState.summaryDeviceMemorySnapshot ? Date.now() : 0;
          resolve(appState.summaryDeviceMemorySnapshot);
        });
      }).finally(() => { appState.summaryDeviceMemoryProbe = null; });
    }
    const snapshot = await appState.summaryDeviceMemoryProbe;
    return withSystemMemory(live || !snapshot ? snapshot : { ...snapshot, availableBytes: null });
  }

  return { getSummaryDeviceMemory };
}

module.exports = { createSummaryDeviceMemory };
