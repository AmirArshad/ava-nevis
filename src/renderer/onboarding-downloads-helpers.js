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

  /**
   * What is still to arrive: what a press would download and what already runs or waits. Of the running download
   * only the missing part counts, because its partial file has taken its room. So does what an earlier download saved,
   * which main has left out of `requiredFreeBytes` already.
   */
  function listRemaining(models) {
    return models.filter(({ row }) => WANTED.includes(row.state) || row.state === 'waiting' || row.state === 'downloading')
      .map((model) => {
        const { row } = model;
        const saved = row.savedBytes || 0;
        const isRunning = row.state === 'downloading' && row.percent > 0;
        const have = isRunning ? Math.max(saved, Math.round((row.sizeBytes || 0) * (row.percent / 100))) : saved;
        if (!have) return model;
        return {
          ...model, row: { ...row, sizeBytes: Math.max(0, row.sizeBytes - have), requiredFreeBytes: Math.max(0, (row.requiredFreeBytes || 0) - (have - saved)) },
        };
      });
  }

  /** Parts of a download that several models can bring. A model's own files are never the same as another's. */
  const SHARED_KINDS = Object.freeze(['vad', 'runtime', 'language']);
  /** Models that are not downloaded here add nothing to the total. */
  const UNCOUNTED = Object.freeze(['unknown', 'unavailable']);

  /**
   * The bytes that each model of the list adds to the download, in its order. A file that a model above brings is not
   * counted again. `facts` of a model is main's `downloadFacts`.
   */
  function countDownloads(models) {
    const seen = new Set();
    return models.map(({ row, facts }) => {
      if (row.ready || UNCOUNTED.includes(row.state) || !row.sizeBytes) return 0;
      let bytes = row.sizeBytes;
      for (const part of facts?.parts || []) {
        if (!SHARED_KINDS.includes(part.kind) || !part.bytes) continue;
        const key = JSON.stringify([part.kind, part.bytes, part.sources]);
        if (seen.has(key)) bytes -= part.bytes;
        else seen.add(key);
      }
      return Math.max(0, bytes);
    });
  }

  /** The bytes of all that is still to download, or 0 when no size is known. */
  const sumDownload = (models) => countDownloads(models).reduce((total, bytes) => total + bytes, 0);

  /**
   * The free space that downloading all of them needs. They come one after the other, so it is every download together
   * and the most room that one of them takes on top while it is set up.
   */
  function neededBytes(models) {
    const extra = models.map(({ row }) => Math.max(0, (row.requiredFreeBytes || 0) - (row.sizeBytes || 0)));
    return sumDownload(models) + Math.max(0, ...extra);
  }

  /** Whether one of the downloads goes on where it was stopped. */
  const hasSavedPart = (models) => models.some(({ row }) => row.savedBytes > 0 && row.actions?.some((item) => item.label === 'Resume'));

  /** The sentence about too little space, with the numbers. `available` below 0 or unknown says nothing. */
  function describeShortage(needed, available) {
    if (!(available >= 0) || !(needed > available)) return '';
    return `Not enough free space on this computer. ${formatters.formatBytesRoundedUp(needed)} needed · ${formatters.formatBytes(available)} free.`;
  }

  /** The same in the set-up, where "Check again" stands beside it. A free space that is not known (null) says nothing. */
  function describeSetupShortage(needed, available) {
    if (available === null || !(available >= 0) || !(needed > available)) return '';
    return `Only ${formatters.formatBytes(available)} free. Free up ${formatters.formatBytesRoundedUp(needed - available)}, then check again.`;
  }

  const CHECK_CONNECTION = 'Check your connection and try again.';

  /** What failed, with the languages in place of the model, which stands in "Details". */
  function describeSetupFailure(title, row) {
    // The row starts with the model ("Parakeet v3 was not set up.") or repeats that it failed.
    let reason = String(row.text || '').replace(/^[^.]*(?:\.\d[^.]*)* was not (?:set up|repaired)\.\s*/, '').replace(/^Download failed\.\s*/, '')
      || CHECK_CONNECTION;
    // What exactly happened to the connection stands in "Details".
    if (/internet connection/i.test(reason)) reason = CHECK_CONNECTION;
    const isRepair = Boolean(row.actions?.some((item) => item.id === 'repair'));
    const isDownload = /download|connection|server|free space/i.test(reason);
    return `Couldn’t ${isRepair ? 'repair' : (isDownload ? 'download' : 'set up')} ${title}. ${reason}`;
  }

  /** The name of the button that downloads `wanted`, or only checks the space when that is too small, or '' when there is nothing to download. */
  function describeDownload(wanted, shortage, isPaused) {
    if (wanted.length === 0) return '';
    if (shortage || wanted.some(({ row }) => row.state === 'no-space')) return 'Check again';
    if (wanted.some(({ row }) => row.state === 'failed')) return 'Try again';
    if (isPaused || hasSavedPart(wanted)) return 'Resume';
    return wanted.length === 1 ? 'Download' : 'Download all';
  }

  /**
   * The buttons below the list: `{ download: '' | label, pause: false | true | 'stopping', onward, without }`. `onward` is Continue, when nothing
   * is left to press here or a download runs, and `without` goes on although something is missing.
   */
  function describeButtons({ models, shortage, isPaused }) {
    const nothing = { download: '', pause: false, onward: false, without: false };
    const wanted = listWanted(models);
    // What a press would download next is offered once the running one has stopped.
    if (models.some(({ row }) => row.isStopping)) return { ...nothing, pause: 'stopping', onward: true };
    // A model that is not queued, of a language added meanwhile or after a failure, has its button beside "Pause".
    if (models.some(({ row }) => RUNNING.includes(row.state))) {
      return { ...nothing, download: describeDownload(wanted, shortage, false), pause: true, onward: true };
    }
    if (models.some(({ row }) => row.state === 'checking')) return { ...nothing, download: 'Checking…', without: true };
    if (wanted.length === 0) return { ...nothing, onward: true };
    return { ...nothing, download: describeDownload(wanted, shortage, isPaused), without: true };
  }

  /** The line beside "Resume", or ''. `wasPaused`: the person paused in this run of the app. */
  function describePause({ download, shortage = '', wasPaused = false }) {
    if (download !== 'Resume' || shortage) return '';
    return wasPaused ? formatters.PAUSED_TEXT : formatters.SAVED_TEXT;
  }

  return {
    RUNNING,
    FAILED,
    listSetupModels,
    listWanted,
    listRemaining,
    countDownloads,
    sumDownload,
    neededBytes,
    describeShortage,
    describeSetupShortage,
    describeSetupFailure,
    hasSavedPart,
    describeButtons,
    describePause,
  };
}));
