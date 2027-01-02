'use strict';

const fs = require('fs');
const path = require('path');
const { MICROSOFT_STORE_ADVICE, getAppRepairAdvice } = require('../../src/renderer/app-repair-helpers');

const DISTRIBUTION_MODES = Object.freeze({
  DIRECT: 'direct',
  STORE: 'store',
});

const STORE_CHANNELS = Object.freeze({
  DIRECT: 'direct',
  MICROSOFT_STORE: 'microsoft-store',
  MAC_APP_STORE: 'mac-app-store',
  FLATHUB: 'flathub',
  UNKNOWN_STORE: 'unknown-store',
});

const VALID_STORE_CHANNELS = Object.freeze([
  STORE_CHANNELS.MICROSOFT_STORE,
  STORE_CHANNELS.MAC_APP_STORE,
  STORE_CHANNELS.FLATHUB,
]);

const DISTRIBUTION_MODE_MARKER_FILENAME = 'distribution-mode.json';
const DISTRIBUTION_MODE_MARKER_MAX_BYTES = 4096;
const STORE_RUNTIME_DOWNLOAD_DISABLED = 'STORE_RUNTIME_DOWNLOAD_DISABLED';
const STORE_BUNDLED_RUNTIME_MISSING = 'STORE_BUNDLED_RUNTIME_MISSING';

function buildDistributionCapabilities(distributionMode, storeChannel) {
  const isStoreBuild = distributionMode === DISTRIBUTION_MODES.STORE;
  return Object.freeze({
    distributionMode: isStoreBuild ? DISTRIBUTION_MODES.STORE : DISTRIBUTION_MODES.DIRECT,
    isStoreBuild,
    storeChannel: isStoreBuild
      ? (typeof storeChannel === 'string' && storeChannel.trim() ? storeChannel.trim() : STORE_CHANNELS.UNKNOWN_STORE)
      : STORE_CHANNELS.DIRECT,
    allowsRuntimeCodeDownload: !isStoreBuild,
    allowsSelfUpdate: !isStoreBuild,
  });
}

function isValidFlatpakId(value) {
  if (typeof value !== 'string') {
    return false;
  }
  const trimmed = value.trim();
  if (!trimmed || trimmed === '.' || trimmed === '..') {
    return false;
  }
  if (/[\0\s/\\]/.test(trimmed) || trimmed.includes('..')) {
    return false;
  }
  return true;
}

function readBuildTimeMarker({ resourcesPath, fsModule = fs }) {
  if (typeof resourcesPath !== 'string' || !resourcesPath.trim()) {
    return { present: false, capabilities: null };
  }
  const markerPath = path.join(resourcesPath, DISTRIBUTION_MODE_MARKER_FILENAME);
  const failClosed = () => ({
    present: true,
    capabilities: buildDistributionCapabilities(DISTRIBUTION_MODES.STORE, STORE_CHANNELS.UNKNOWN_STORE),
  });

  const lstatSync = fsModule && typeof fsModule.lstatSync === 'function'
    ? fsModule.lstatSync.bind(fsModule)
    : null;
  const readFileSync = fsModule && typeof fsModule.readFileSync === 'function'
    ? fsModule.readFileSync.bind(fsModule)
    : null;
  const existsSync = fsModule && typeof fsModule.existsSync === 'function'
    ? fsModule.existsSync.bind(fsModule)
    : null;

  if (!lstatSync) {
    if (existsSync && existsSync(markerPath)) {
      return failClosed();
    }
    return { present: false, capabilities: null };
  }

  let stats;
  try {
    stats = lstatSync(markerPath);
  } catch (error) {
    if (error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) {
      return { present: false, capabilities: null };
    }
    return failClosed();
  }

  if (
    !stats
    || typeof stats.isSymbolicLink !== 'function'
    || stats.isSymbolicLink()
    || typeof stats.isFile !== 'function'
    || !stats.isFile()
    || !Number.isFinite(stats.size)
    || stats.size <= 0
    || stats.size > DISTRIBUTION_MODE_MARKER_MAX_BYTES
  ) {
    return failClosed();
  }

  if (!readFileSync) {
    return failClosed();
  }

  let parsed;
  try {
    const raw = readFileSync(markerPath, 'utf8');
    if (typeof raw !== 'string' || Buffer.byteLength(raw, 'utf8') > DISTRIBUTION_MODE_MARKER_MAX_BYTES) {
      return failClosed();
    }
    parsed = JSON.parse(raw);
  } catch (_error) {
    return failClosed();
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return failClosed();
  }

  if (parsed.mode === DISTRIBUTION_MODES.STORE && VALID_STORE_CHANNELS.includes(parsed.channel)) {
    return {
      present: true,
      capabilities: buildDistributionCapabilities(DISTRIBUTION_MODES.STORE, parsed.channel),
    };
  }

  if (parsed.mode === DISTRIBUTION_MODES.DIRECT && parsed.channel === STORE_CHANNELS.DIRECT) {
    return {
      present: true,
      capabilities: buildDistributionCapabilities(DISTRIBUTION_MODES.DIRECT, STORE_CHANNELS.DIRECT),
    };
  }

  return failClosed();
}

function defaultStoreChannelForPlatform(platform) {
  if (platform === 'win32') {
    return STORE_CHANNELS.MICROSOFT_STORE;
  }
  if (platform === 'darwin') {
    return STORE_CHANNELS.MAC_APP_STORE;
  }
  if (platform === 'linux') {
    return STORE_CHANNELS.FLATHUB;
  }
  return STORE_CHANNELS.UNKNOWN_STORE;
}

function resolveDistributionMode({
  isPackaged = false,
  platform = process.platform,
  env = process.env,
  processFlags = { windowsStore: process.windowsStore, mas: process.mas },
  resourcesPath = process.resourcesPath,
  fsModule = fs,
} = {}) {
  // 1. Windows Store (MSIX / AppX)
  if (processFlags && processFlags.windowsStore === true) {
    return buildDistributionCapabilities(DISTRIBUTION_MODES.STORE, STORE_CHANNELS.MICROSOFT_STORE);
  }

  // 2. Mac App Store (MAS)
  if (processFlags && processFlags.mas === true) {
    return buildDistributionCapabilities(DISTRIBUTION_MODES.STORE, STORE_CHANNELS.MAC_APP_STORE);
  }

  // 3. Flathub / Flatpak
  if (env && isValidFlatpakId(env.FLATPAK_ID)) {
    return buildDistributionCapabilities(DISTRIBUTION_MODES.STORE, STORE_CHANNELS.FLATHUB);
  }

  // 4. Build-time marker inside resourcesPath (fail-closed if present & invalid)
  const marker = readBuildTimeMarker({ resourcesPath, fsModule });
  if (marker.present && marker.capabilities) {
    return marker.capabilities;
  }

  // 5. Dev/test override (strictly ignored when packaged)
  if (!isPackaged && env && typeof env.AVANEVIS_DISTRIBUTION_MODE === 'string') {
    const rawOverride = env.AVANEVIS_DISTRIBUTION_MODE.trim().toLowerCase();
    if (rawOverride === DISTRIBUTION_MODES.STORE) {
      return buildDistributionCapabilities(
        DISTRIBUTION_MODES.STORE,
        defaultStoreChannelForPlatform(platform),
      );
    }
    if (VALID_STORE_CHANNELS.includes(rawOverride)) {
      return buildDistributionCapabilities(DISTRIBUTION_MODES.STORE, rawOverride);
    }
    if (rawOverride === DISTRIBUTION_MODES.DIRECT) {
      return buildDistributionCapabilities(DISTRIBUTION_MODES.DIRECT, STORE_CHANNELS.DIRECT);
    }
  }

  // 6. Default: direct distribution
  return buildDistributionCapabilities(DISTRIBUTION_MODES.DIRECT, STORE_CHANNELS.DIRECT);
}

function getStoreChannelLabel(storeChannel) {
  switch (String(storeChannel || '').trim().toLowerCase()) {
    case STORE_CHANNELS.MICROSOFT_STORE:
      return 'Microsoft Store';
    case STORE_CHANNELS.FLATHUB:
      return 'Flathub';
    case STORE_CHANNELS.MAC_APP_STORE:
      return 'Mac App Store';
    default:
      return 'App Store';
  }
}

/** What a person of this version does when a part of the app is missing. The flags and the marker do not change while it runs. */
function getOwnAppRepairAdvice() {
  return getAppRepairAdvice(resolveDistributionMode({ isPackaged: !process.defaultApp }));
}

function createStoreRuntimeDownloadDisabledError(
  message = 'Runtime executable and library downloads are disabled in Store builds.',
) {
  const error = new Error(message);
  error.code = STORE_RUNTIME_DOWNLOAD_DISABLED;
  return error;
}

function createStoreBundledRuntimeMissingError(
  message = `The bundled Store runtime is missing or invalid. ${MICROSOFT_STORE_ADVICE}`,
) {
  const error = new Error(message);
  error.code = STORE_BUNDLED_RUNTIME_MISSING;
  return error;
}

function normalizeDistributionCapabilities(distributionMode) {
  if (!distributionMode) {
    return buildDistributionCapabilities(DISTRIBUTION_MODES.DIRECT, STORE_CHANNELS.DIRECT);
  }
  if (typeof distributionMode === 'string') {
    const normalized = distributionMode.trim().toLowerCase();
    if (normalized === DISTRIBUTION_MODES.STORE) {
      return buildDistributionCapabilities(DISTRIBUTION_MODES.STORE, STORE_CHANNELS.UNKNOWN_STORE);
    }
    if (VALID_STORE_CHANNELS.includes(normalized)) {
      return buildDistributionCapabilities(DISTRIBUTION_MODES.STORE, normalized);
    }
    return buildDistributionCapabilities(DISTRIBUTION_MODES.DIRECT, STORE_CHANNELS.DIRECT);
  }
  if (typeof distributionMode === 'object') {
    const isStore = distributionMode.isStoreBuild === true
      || distributionMode.distributionMode === DISTRIBUTION_MODES.STORE
      || distributionMode.allowsRuntimeCodeDownload === false
      || distributionMode.allowsSelfUpdate === false;
    if (isStore) {
      const channel = typeof distributionMode.storeChannel === 'string' && distributionMode.storeChannel.trim()
        ? distributionMode.storeChannel.trim()
        : STORE_CHANNELS.UNKNOWN_STORE;
      return buildDistributionCapabilities(DISTRIBUTION_MODES.STORE, channel);
    }
  }
  return buildDistributionCapabilities(DISTRIBUTION_MODES.DIRECT, STORE_CHANNELS.DIRECT);
}

module.exports = {
  DISTRIBUTION_MODES,
  STORE_CHANNELS,
  VALID_STORE_CHANNELS,
  DISTRIBUTION_MODE_MARKER_FILENAME,
  DISTRIBUTION_MODE_MARKER_MAX_BYTES,
  STORE_RUNTIME_DOWNLOAD_DISABLED,
  STORE_BUNDLED_RUNTIME_MISSING,
  isValidFlatpakId,
  resolveDistributionMode,
  getStoreChannelLabel,
  createStoreRuntimeDownloadDisabledError,
  createStoreBundledRuntimeMissingError,
  getOwnAppRepairAdvice,
  normalizeDistributionCapabilities,
};
