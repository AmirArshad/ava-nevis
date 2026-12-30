/**
 * What the downloads step of the first set-up shows: which models are listed, what they cost in space, and what the
 * buttons below offer. A model's state and words come from languageModelRowHelpers. No page access.
 */
(function initOnboardingDownloadsHelpers(root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('./formatters'));
    return;
  }
  root.onboardingDownloadsHelpers = factory(root.formatters);
}(typeof globalThis !== 'undefined' ? globalThis : this, function buildOnboardingDownloadsHelpers(formatters) {
  'use strict';

  const RUNNING = Object.freeze(['waiting', 'downloading', 'removing']);
  const FAILED = Object.freeze(['failed', 'no-space']);
  /** The states a press of the button below downloads. */
  const WANTED = Object.freeze(['not-installed', 'needs-repair', ...FAILED]);

  /** The models of the list: what the languages need, then the other ones a person ticked. A ready one is left out. */
  function listSetupModels({ used, extras, rows, finished }) {
    const needed = new Map(used.map((entry) => [entry.modelId, entry]));
    const ids = [...new Set([...needed.keys(), ...extras])];
    return ids.filter((id) => !rows.get(id).ready || finished.has(id))
      .map((id) => ({ modelId: id, row: rows.get(id), languages: needed.get(id)?.languages || [] }));
  }

  const listWanted = (models) => models.filter(({ row }) => WANTED.includes(row.state));

  /** The bytes of all that is still to download, or 0 when no size is known. */
  const sumDownload = (models) => models.reduce((total, { row }) => total + (row.ready ? 0 : row.sizeBytes || 0), 0);

  /**
   * The free space that downloading all of them needs. They come one after the other, so it is every download together
   * and the most room that one of them takes on top while it is set up.
   */
  function neededBytes(models) {
    const extra = models.map(({ row }) => Math.max(0, (row.requiredFreeBytes || 0) - (row.sizeBytes || 0)));
    return sumDownload(models) + Math.max(0, ...extra);
  }

  /** The sentence about too little space, with the numbers. `available` below 0 or unknown says nothing. */
  function describeShortage(needed, available) {
    if (!(available >= 0) || !(needed > available)) return '';
    return `Not enough free space on this device. ${formatters.formatBytesRoundedUp(needed)} needed · ${formatters.formatBytes(available)} free.`;
  }

  /**
   * The buttons below the list: `{ download: '' | label, pause, onward, without }`. `onward` is Continue, when there is
   * nothing left to download here, and `without` goes on although something is missing.
   */
  function describeButtons({ models, shortage, isPaused }) {
    const nothing = { download: '', pause: false, onward: false, without: false };
    if (models.some(({ row }) => RUNNING.includes(row.state))) return { ...nothing, pause: true };
    if (models.some(({ row }) => row.state === 'checking')) return { ...nothing, download: 'Checking…', without: true };
    const wanted = listWanted(models);
    if (wanted.length === 0) return { ...nothing, onward: true };
    const failed = wanted.filter(({ row }) => FAILED.includes(row.state));
    if (shortage || failed.some(({ row }) => row.state === 'no-space')) return { ...nothing, download: 'Try again', without: true };
    if (failed.length) {
      return { ...nothing, download: failed.length === 1 ? `Retry ${failed[0].row.name}` : 'Retry downloads', without: true };
    }
    return { ...nothing, download: isPaused ? 'Resume download' : 'Download all', without: true };
  }

  return {
    RUNNING,
    FAILED,
    listSetupModels,
    listWanted,
    sumDownload,
    neededBytes,
    describeShortage,
    describeButtons,
  };
}));
