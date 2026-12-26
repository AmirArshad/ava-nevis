// What to do when a part of AvaNevis itself is missing or damaged. Windows deletes the library together with the
// Microsoft Store version, so nobody who has that version may be told to install AvaNevis again.

(function initAppRepairHelpers(root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }

  root.appRepairHelpers = factory();
}(typeof globalThis !== 'undefined' ? globalThis : this, function buildAppRepairHelpers() {
  const DIRECT_ADVICE = 'Reinstall AvaNevis.';
  // Microsoft says that Repair keeps the data of an app, and not which files it restores.
  const MICROSOFT_STORE_ADVICE = 'In Windows Settings, open Apps > Installed apps > AvaNevis > Advanced options and select Repair. '
    + 'If that does not help, look for an update in the Microsoft Store. '
    + 'Do not select Reset or uninstall AvaNevis, because both delete your recordings.';
  /** True for every version, for when the version is not known. */
  const GENERAL_ADVICE = 'Get AvaNevis again from where you installed it. Do not uninstall it first, because that can delete your recordings.';

  let pageMode = null;

  /** The page learns from main which version it belongs to. */
  function setAppRepairMode(distributionMode) {
    pageMode = distributionMode;
  }

  /** `distributionMode` is what resolveDistributionMode returns. */
  function getAppRepairAdvice(distributionMode = pageMode) {
    if (distributionMode?.storeChannel === 'microsoft-store') return MICROSOFT_STORE_ADVICE;
    return distributionMode?.distributionMode === 'direct' ? DIRECT_ADVICE : GENERAL_ADVICE;
  }

  return { MICROSOFT_STORE_ADVICE, getAppRepairAdvice, setAppRepairMode };
}));
