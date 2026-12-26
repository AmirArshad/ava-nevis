/** The words about a recording that was not saved because storage was full. */
(function initRecordingStorageNoticeHelpers(root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }

  root.recordingStorageNoticeHelpers = factory();
}(typeof globalThis !== 'undefined' ? globalThis : this, function buildRecordingStorageNoticeHelpers() {
  'use strict';

  // The same units as formatBytes, which rounds to the nearest amount and could name too little.
  const MB = 1024 ** 2;
  const GB = 1024 ** 3;

  /** Rounded up, so that it is always enough. '' when it is not known. */
  function formatBytesToFree(bytes) {
    if (typeof bytes !== 'number' || !(bytes > 0 && bytes <= Number.MAX_SAFE_INTEGER)) return '';
    if (bytes <= 1000 * MB) return `${Math.ceil(bytes / (100 * MB)) * 100} MB`;
    if (bytes < 10 * GB) return `${Math.ceil((bytes * 10) / GB) / 10} GB`;
    return `${Math.ceil(bytes / GB)} GB`;
  }

  /**
   * What the Record card says about a failure that main reported, or '' when it was not for space.
   * Only the value true counts: whatever else stands there promises nothing.
   */
  function describeStorageFailure(failure) {
    // That recording is a finished file that is only missing in History.
    if (failure?.storageFull !== true || failure.code === 'RECORDING_HISTORY_SAVE_FAILED') return '';
    if (failure.audioSafe !== true) return 'Recording not saved. Storage is full.';
    const amount = formatBytesToFree(failure.bytesToFree);
    return `Recording not saved. The audio is safe on this computer. ${amount ? `Free about ${amount}` : 'Free up storage'}, then recover it.`;
  }

  return { describeStorageFailure, formatBytesToFree };
}));
