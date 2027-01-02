/**
 * What the row of one transcription model shows: its state in words, its size, the progress of its set-up and what a
 * person can do. It reads the status that main gave for the engine, and what this window knows about the set-up.
 * No page access.
 */
(function initLanguageModelRowHelpers(root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(root, require);
    return;
  }
  root.languageModelRowHelpers = factory(root, null);
}(typeof globalThis !== 'undefined' ? globalThis : this, function buildLanguageModelRowHelpers(root, load) {
  'use strict';

  // Read when used: in Node they are modules, on the page scripts that may load later.
  const models = () => root.languageModelHelpers || load('./language-model-helpers');
  const formatters = () => root.formatters || load('./formatters');
  const downloadFacts = () => root.downloadFactsHelpers || load('./download-facts-helpers');
  const engineErrors = () => root.transcriptionErrorHelpers || load('./transcription-error-helpers');

  const MARKS = Object.freeze({
    checking: 'Checking…', unavailable: 'Can’t run on this computer', unknown: 'Could not check', waiting: 'Waiting',
    downloading: 'Downloading', removing: 'Removing…', failed: 'Download failed', 'no-space': 'Not enough space',
    'needs-repair': 'Needs repair', installed: 'Installed', 'not-installed': 'Not downloaded',
  });
  const SPACE_CODES = Object.freeze(['INSUFFICIENT_DISK_SPACE', 'ENOSPC']);
  const FAILED_TEXT = 'Download failed. Check your connection and try again.';
  // The steps of a set-up that are no download.
  const PHASE_TEXTS = Object.freeze({
    'checking-device': 'Checking graphics card (CUDA driver)…', verifying: 'Checking download…', validating: 'Checking download…',
    'waiting-for-validation': 'Waiting for other work',
  });

  const action = (id, label, extra = {}) => ({ id, label, ...extra });
  const isBytes = (value) => Number.isFinite(value) && value >= 0;

  /** What main said about one model: `{ checking, unknown, ready, installed, needsRepair, unavailable, ... }`. */
  function readModel(modelId, status, isStarted) {
    const engine = models().getModelEngine(modelId);
    const state = String(status?.status || '').toLowerCase();
    if (!status || state === 'checking') return { engine, checking: true };
    if (state === 'unknown') return { engine, unknown: true };
    const isParakeet = engine === models().ENGINE_PARAKEET;
    const own = isParakeet ? status : (status.models || []).find((model) => model?.id === modelId) || {};
    const ready = isParakeet ? state === 'ready' : own.ready === true;
    const needsRepair = isParakeet ? state === 'repair-required' : Boolean(own.needsRepair || own.status === 'repair-required');
    let reason = null;
    if (status.supported === false || state === 'unsupported' || state === 'device-unavailable') {
      reason = engineErrors().describeEngineError(status, { engine, action: '' });
    } else if (own.fit?.status === 'needs_more_memory' || own.fit?.hardBlocked === true) {
      reason = { message: own.fit.reason || 'This computer doesn’t have enough free memory for this model.', details: '' };
    }
    return {
      engine,
      ready,
      installed: isParakeet ? Boolean(status.installed || ready) : Boolean(own.installed || ready),
      needsRepair,
      // A card that is gone does not stop Repair and Remove.
      deviceUnavailable: state === 'device-unavailable',
      unavailable: reason ? { message: reason.message || MARKS.unavailable, details: reason.details || '' } : null,
      note: own.fit?.status === 'tight' ? own.fit.reason || '' : '',
      downloadFacts: own.downloadFacts || null,
      savedBytes: ready ? 0 : own.downloadFacts?.savedBytes || 0,
      // Models share files, so only a download that was started here says that it is paused.
      canResume: !ready && isStarted && own.downloadFacts?.savedBytes > 0,
      requiredFreeBytes: own.requiredFreeBytes,
      installedBytes: isParakeet ? status.storageBytes : own.modelBytes,
    };
  }

  function getPercent(progress) {
    const { downloadedBytes, totalBytes, percent } = progress || {};
    const value = isBytes(downloadedBytes) && totalBytes > 0 ? (downloadedBytes / totalBytes) * 100 : percent;
    return Number.isFinite(value) ? Math.max(0, Math.min(100, Math.round(value))) : null;
  }

  /** "Not enough free space on this device. 1.21 GB needed · 8 MB free.", or what to free for a download that goes on. */
  function describeNoSpace(failure, model) {
    if (model.canResume) {
      return formatters().describeSavedShortage(Math.max(failure.requiredBytes || 0, model.requiredFreeBytes || 0), failure.availableBytes ?? -1);
    }
    const needed = [failure.requiredBytes, model.requiredFreeBytes].find((bytes) => bytes > 0);
    const numbers = [
      needed ? `${formatters().formatBytesRoundedUp(needed)} needed` : '',
      isBytes(failure.availableBytes) ? `${formatters().formatBytes(failure.availableBytes)} free` : '',
    ].filter(Boolean).join(' · ');
    return `Not enough free space on this computer.${numbers ? ` ${numbers}.` : ''}`;
  }

  function getState(model, setup) {
    if (setup?.state === 'waiting' || setup?.state === 'removing') return setup.state;
    if (setup?.state === 'running') return 'downloading';
    if (model.checking) return 'checking';
    if (setup?.state === 'failed') return SPACE_CODES.includes(setup.failure?.code) ? 'no-space' : 'failed';
    if (model.unknown) return 'unknown';
    if (model.unavailable) return 'unavailable';
    if (model.ready) return 'installed';
    return model.needsRepair ? 'needs-repair' : 'not-installed';
  }

  function listActions(state, model, setup) {
    const remove = model.installed ? [action('remove', 'Remove', { variant: 'danger' })] : [];
    const repair = action('repair', 'Repair');
    // A download that was stopped goes on with the same action. "Remove" throws its part away.
    const operation = setup?.operation === 'repair' || (!setup && model.needsRepair) ? 'repair' : 'install';
    const resume = [action(operation === 'repair' ? 'repair' : 'download', 'Resume', { variant: 'primary' }), action('remove', 'Remove', { variant: 'danger' })];
    // Only a download can be paused: nothing is kept of a check, and nothing has started of what waits.
    const stop = state === 'downloading' && setup.operation !== 'validate' ? 'Pause' : 'Cancel';
    switch (state) {
      case 'waiting':
      case 'downloading':
        return [setup.cancelRequested ? action('cancel', 'Stopping…', { disabled: true }) : action('cancel', stop)];
      case 'failed':
      case 'no-space':
        if (model.canResume) return resume;
        return [action(setup.operation === 'repair' ? 'repair' : 'download', 'Try again', { variant: 'primary' }), ...remove];
      case 'unknown':
        return [action('recheck', 'Re-check')];
      case 'unavailable':
        return model.deviceUnavailable ? [action('recheck', 'Re-check'), ...(model.installed ? [repair] : []), ...remove] : remove;
      case 'installed':
        return [...(model.engine === models().ENGINE_PARAKEET ? [action('check', 'Check setup')] : []), repair, ...remove];
      case 'needs-repair':
        if (model.canResume) return resume;
        return [action('repair', 'Repair', { variant: 'primary' }), ...remove];
      case 'not-installed':
        if (model.canResume) return resume;
        return [action('download', 'Download', { variant: 'primary' })];
      default:
        return [];
    }
  }

  /** The bytes a person sees beside the model: what is on the device, or else what a download fetches. */
  function getSizeBytes(model) {
    const download = model.downloadFacts?.totalBytes;
    const sizes = model.ready ? [model.installedBytes, download] : [download, model.installedBytes];
    return sizes.find((bytes) => bytes > 0) ?? null;
  }

  const isTransfer = (setup) => /^(?:downloading.*)?$/.test(String(setup?.progress?.phase || '').toLowerCase());

  /** The total that the running download shows: the files of the language check come after it. */
  const getOwnTotal = ({ totalBytes, parts }) => totalBytes - (parts || []).reduce((sum, part) => sum + (part.kind === 'language' ? part.bytes || 0 : 0), 0);

  /** "268 of 669 MB" of a download that runs or can go on, or ''. */
  function describeAmount(state, model, setup) {
    if (state === 'downloading') return isTransfer(setup) ? formatters().formatSavedAmount(setup.progress?.downloadedBytes, setup.progress?.totalBytes) : '';
    return model.canResume && ['not-installed', 'needs-repair', 'failed', 'no-space'].includes(state)
      ? formatters().formatSavedAmount(model.savedBytes, getOwnTotal(model.downloadFacts)) : '';
  }

  function describeText(state, name, model, setup, percent, wasPaused) {
    const failure = setup?.failure || {};
    if (state === 'waiting') return 'Waiting for another download to finish.';
    if (state === 'downloading') {
      if (setup.cancelRequested) return 'Stopping…';
      const phase = String(setup.progress?.phase || '').toLowerCase();
      return PHASE_TEXTS[phase] || `Downloading ${name}${percent === null ? '…' : ` · ${percent}%`}`;
    }
    if (state === 'removing') return `Removing ${name}…`;
    if (state === 'failed') return failure.message || FAILED_TEXT;
    if (state === 'no-space') return describeNoSpace(failure, model);
    if (model.canResume && ['not-installed', 'needs-repair'].includes(state)) return wasPaused ? formatters().PAUSED_TEXT : formatters().SAVED_TEXT;
    if (state === 'unavailable') return model.unavailable.message;
    if (state === 'unknown') return `AvaNevis could not check ${name}.`;
    if (state === 'needs-repair') return `${name} files are missing or damaged. Select Repair.`;
    return state === 'checking' ? MARKS.checking : '';
  }

  /**
   * The row of one model. `status` is what main answered for its engine, or null before that. `setup` is what runs or
   * failed: `{ state: 'waiting' | 'running' | 'removing' | 'failed', operation, cancelRequested, progress: { phase,
   * percent, downloadedBytes, totalBytes, continuedFromBytes, startedAgain }, failure: { code, message, details, requiredBytes, availableBytes } }`.
   * `isStarted` says that a person started this download and it did not finish, `wasPaused` that this window paused it.
   * `lineText` is the text for a place that names the model and shows `amountText` beside it. Returns `{ modelId, engine, name, state, mark, text, lineText, amountText, isPaused, details, note, sizeBytes, sizeText, savedBytes, percent, installed, ready,
   * isStopping, actions: [{ id, label, variant?, disabled? }] }`. `percent` is null while the progress is not known, and
   * `isStopping` says that the set-up was asked to stop and has not ended yet.
   */
  function describeModelRow({ modelId, status = null, setup = null, isStarted = false, wasPaused = false }) {
    const model = readModel(modelId, status, isStarted);
    // The files of the language check are set up like a model, and are none.
    const name = models().getModelName(modelId) || 'the language check';
    const state = getState(model, setup);
    const isPaused = Boolean(model.canResume) && ['not-installed', 'needs-repair'].includes(state);
    const amountText = describeAmount(state, model, setup);
    let percent = state === 'downloading' ? getPercent(setup.progress) : null;
    if (amountText && percent === null) percent = Math.min(100, Math.round((model.savedBytes / getOwnTotal(model.downloadFacts)) * 100));
    const sizeBytes = getSizeBytes(model);
    const text = describeText(state, model.engine === models().ENGINE_TINYASR ? 'TinyASR' : name, model, setup, percent, wasPaused);
    const isLoading = state === 'downloading' && !setup.cancelRequested && isTransfer(setup);
    const details = state === 'unavailable' ? model.unavailable.details : (setup?.failure?.details || '');
    return {
      modelId,
      engine: model.engine,
      name,
      state,
      mark: isPaused ? 'Paused' : MARKS[state],
      isPaused,
      text,
      lineText: isLoading ? formatters().describeContinuing(setup.progress || {}) || 'Downloading…' : text,
      amountText,
      savedBytes: model.savedBytes || 0,
      details: ['failed', 'no-space', 'unavailable'].includes(state) ? details : '',
      note: model.note || '',
      sizeBytes,
      installedBytes: model.installed ? model.installedBytes || 0 : 0,
      installedText: (model.installed && downloadFacts().formatDownloadSize(model.installedBytes || null)) || '',
      sizeText: downloadFacts().formatDownloadSize(sizeBytes) || '',
      requiredFreeBytes: model.requiredFreeBytes || 0,
      percent,
      installed: Boolean(model.installed),
      ready: Boolean(model.ready),
      isStopping: state === 'downloading' && Boolean(setup.cancelRequested),
      actions: listActions(state, model, setup),
    };
  }

  return { describeModelRow };
}));
