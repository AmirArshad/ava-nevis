// What Storage & Data says about the network and about who can read the recordings.

(function initSettingsNetworkNotesHelpers(root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }

  root.settingsNetworkNotesHelpers = factory();
}(typeof globalThis !== 'undefined' ? globalThis : this, function buildSettingsNetworkNotesHelpers() {
  'use strict';

  const DIRECT_NETWORK_LINE = 'AvaNevis uses the network for downloads you start, update checks and any automatic update downloads you enable.';
  const STORE_NETWORK_LINE = 'AvaNevis uses the network for downloads you start. The store manages updates.';
  const FILE_LINES = Object.freeze([
    'Anyone signed in to this computer with your account can open the recording files.',
    "Backup or sync tools may copy your recordings. Permanently deleting a recording here doesn't remove those copies.",
  ]);

  /**
   * @param {object|null|undefined} distributionMode Main's answer. Without one that names a Store
   *   build, the line of a direct build is shown.
   * @returns {string[]}
   */
  function buildNetworkNotes(distributionMode) {
    const isStore = distributionMode?.isStoreBuild === true || distributionMode?.distributionMode === 'store';
    return [isStore ? STORE_NETWORK_LINE : DIRECT_NETWORK_LINE, ...FILE_LINES];
  }

  return { buildNetworkNotes };
}));
