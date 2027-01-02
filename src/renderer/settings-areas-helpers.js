// The signs on the links of Settings: what needs the person in an area, and how far its downloads are.

(function initSettingsAreasHelpers(root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }

  root.settingsAreasHelpers = factory();
}(typeof globalThis !== 'undefined' ? globalThis : this, function buildSettingsAreasHelpers() {
  'use strict';

  /** The area that shows a download. `settingsTarget` is the place of its entry in the downloads list. */
  function getDownloadArea(settingsTarget) {
    return settingsTarget === 'transcription' ? 'transcription-settings' : 'ai-addons-settings';
  }

  /**
   * @param {{ needsRepair?: boolean, hasFailure?: boolean, isLoading?: boolean, percent?: number|null }} facts
   * @returns {{ warning: string, progress: string, spoken: string }} `progress` is what stands beside the name of the
   *   area, and `spoken` says all of it to a screen reader.
   */
  function describeLinkSigns({ needsRepair = false, hasFailure = false, isLoading = false, percent = null } = {}) {
    const warning = needsRepair ? 'Needs repair' : (hasFailure ? 'Needs attention' : '');
    const share = Number.isFinite(percent) ? `${Math.round(percent)}%` : '';
    return {
      warning,
      progress: isLoading ? `↓${share}` : '',
      spoken: [warning, isLoading ? ['Downloading', share].filter(Boolean).join(' ') : ''].filter(Boolean).join(', '),
    };
  }

  return { getDownloadArea, describeLinkSigns };
}));
