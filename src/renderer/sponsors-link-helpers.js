(function initSponsorsLinkHelpers(root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }

  root.sponsorsLinkHelpers = factory();
}(typeof globalThis !== 'undefined' ? globalThis : this, function buildSponsorsLinkHelpers() {
  'use strict';

  const SPONSORS_URL = 'https://github.com/sponsors/AmirArshad';
  const SPONSORS_LINK_LABEL = 'Support AvaNevis';
  const ALLOWED_STORE_CHANNELS = Object.freeze(['flathub']);

  /**
   * Fail-closed Store rule for the quiet GitHub Sponsors link:
   * - Show in `direct` builds (when not flagged as a Store build and without a non-direct channel).
   * - Show in `flathub` builds (Flathub supports `<url type="donation">`).
   * - Hide in `microsoft-store` (Policy 10.8.7), `mac-app-store` (Guideline 3.1.1 / 3.2.2),
   *   unknown store channels, or missing/unknown `distributionMode`.
   *
   * @param {object|null|undefined} distributionMode
   * @returns {boolean}
   */
  function shouldShowSponsorsLink(distributionMode) {
    if (!distributionMode || typeof distributionMode !== 'object') {
      return false;
    }

    const mode = typeof distributionMode.distributionMode === 'string'
      ? distributionMode.distributionMode.trim().toLowerCase()
      : '';
    const channel = typeof distributionMode.storeChannel === 'string'
      ? distributionMode.storeChannel.trim().toLowerCase()
      : '';
    const isStoreBuild = distributionMode.isStoreBuild === true;

    if (mode === 'direct' && !isStoreBuild) {
      return channel === '' || channel === 'direct';
    }

    if (mode === 'store' || isStoreBuild) {
      return ALLOWED_STORE_CHANNELS.includes(channel);
    }

    return false;
  }

  return {
    SPONSORS_URL,
    SPONSORS_LINK_LABEL,
    shouldShowSponsorsLink,
  };
}));
