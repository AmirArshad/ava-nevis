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
    checking: 'Checking…', unavailable: 'Can’t run on this device', unknown: 'Could not check', waiting: 'Waiting',
    downloading: 'Downloading', removing: 'Removing…', failed: 'Download failed', 'no-space': 'Not enough space',
    'needs-repair': 'Needs repair', installed: 'Installed', 'not-installed': 'Not downloaded',
  });
  const SPACE_CODES = Object.freeze(['INSUFFICIENT_DISK_SPACE', 'ENOSPC']);
  const FAILED_TEXT = 'Download failed. Check your connection and try again.';
  // The steps of a set-up that are no download.
  const PHASE_TEXTS = Object.freeze({
    'checking-device': 'Checking the NVIDIA card…', verifying: 'Checking files…', validating: 'Testing the model…',
    'waiting-for-validation': 'Waiting for other work to finish…',
  });

  const action = (id, label, extra = {}) => ({ id, label, ...extra });
  const isBytes = (value) => Number.isFinite(value) && value >= 0;

  /** What main said about one model: `{ checking, unknown, ready, installed, needsRepair, unavailable, ... }`. */
  function readModel(modelId, status) {
    const engine = models().getModelEngine(modelId);
    const state = String(status?.status || '').toLowerCase();
    if (!status || state === 'checking') return { engine, checking: true };
    if (state === 'unknown') return { engine, unknown: true };
    const isParakeet = engine === models().ENGINE_PARAKEET;
    const own = isParakeet ? status : (status.models || []).find((model) => model.id === modelId) || {};
    const ready = isParakeet ? state === 'ready' : own.ready === true;
    const needsRepair = isParakeet ? state === 'repair-required' : Boolean(own.needsRepair || own.status === 'repair-required');
    let reason = null;
    if (status.supported === false || state === 'unsupported' || state === 'device-unavailable') {
      reason = engineErrors().describeEngineError(status, { engine, action: '' });
    } else if (own.fit?.status === 'needs_more_memory' || own.fit?.hardBlocked === true) {
      reason = { message: own.fit.reason || 'This device doesn’t have enough free memory for this model.', details: '' };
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
      requiredFreeBytes: own.requiredFreeBytes,
      installedBytes: isParakeet ? status.storageBytes : own.modelBytes,
    };
  }

  function getPercent(progress) {
    const { downloadedBytes, totalBytes, percent } = progress || {};
    const value = isBytes(downloadedBytes) && totalBytes > 0 ? (downloadedBytes / totalBytes) * 100 : percent;
    return Number.isFinite(value) ? Math.max(0, Math.min(100, Math.round(value))) : null;
  }

  /** "Not enough free space on this device. 1.21 GB needed · 8 MB free." */
  function describeNoSpace(failure, model) {
    const needed = [failure.requiredBytes, model.requiredFreeBytes].find((bytes) => bytes > 0);
    const numbers = [
      needed ? `${formatters().formatBytesRoundedUp(needed)} needed` : '',
      isBytes(failure.availableBytes) ? `${formatters().formatBytes(failure.availableBytes)} free` : '',
    ].filter(Boolean).join(' · ');
    return `Not enough free space on this device.${numbers ? ` ${numbers}.` : ''}`;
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
    switch (state) {
      case 'waiting':
      case 'downloading':
        return [setup.cancelRequested ? action('cancel', 'Cancelling…', { disabled: true }) : action('cancel', 'Cancel')];
      case 'failed':
      case 'no-space':
        return [action(setup.operation === 'repair' ? 'repair' : 'download', 'Try again', { variant: 'primary' }), ...remove];
      case 'unknown':
        return [action('recheck', 'Re-check')];
      case 'unavailable':
        return model.deviceUnavailable ? [action('recheck', 'Re-check'), ...(model.installed ? [repair] : []), ...remove] : remove;
      case 'installed':
        return [...(model.engine === models().ENGINE_PARAKEET ? [action('check', 'Check setup')] : []), repair, ...remove];
      case 'needs-repair':
        return [action('repair', 'Repair', { variant: 'primary' }), ...remove];
      case 'not-installed':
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

  function describeText(state, name, model, setup, percent) {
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
    if (state === 'unavailable') return model.unavailable.message;
    if (state === 'unknown') return `AvaNevis could not check ${name}.`;
    if (state === 'needs-repair') return `${name} files are missing or damaged. Select Repair.`;
    return state === 'checking' ? MARKS.checking : '';
  }

  /**
   * The row of one model. `status` is what main answered for its engine, or null before that. `setup` is what runs or
   * failed: `{ state: 'waiting' | 'running' | 'removing' | 'failed', operation, cancelRequested, progress: { phase,
   * percent, downloadedBytes, totalBytes }, failure: { code, message, details, requiredBytes, availableBytes } }`.
   * Returns `{ modelId, engine, name, state, mark, text, details, note, sizeBytes, sizeText, percent, installed, ready,
   * isStopping, actions: [{ id, label, variant?, disabled? }] }`. `percent` is null while the progress is not known, and
   * `isStopping` says that the set-up was asked to stop and has not ended yet.
   */
  function describeModelRow({ modelId, status = null, setup = null }) {
    const model = readModel(modelId, status);
    // The files of the language check are set up like a model, and are none.
    const name = models().getModelName(modelId) || 'the language check';
    const state = getState(model, setup);
    const percent = state === 'downloading' ? getPercent(setup.progress) : null;
    const sizeBytes = getSizeBytes(model);
    const details = state === 'unavailable' ? model.unavailable.details : (setup?.failure?.details || '');
    return {
      modelId,
      engine: model.engine,
      name,
      state,
      mark: MARKS[state],
      text: describeText(state, model.engine === models().ENGINE_TINYASR ? 'TinyASR' : name, model, setup, percent),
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
