/**
 * "Update your models", the window after an update: whether this start follows an update, what the window lists, and
 * how the choice of a language changes. No page access: a function that changes something returns the settings to save.
 *
 * Settings: `lastAppVersion`, the version that ran last. `modelUpdateReview`: 'waiting' while the window is still to be
 * shown or was cut off, 'later' when it was closed with something left, '' when all is done. `declinedLanguageModels`
 * (language -> recommended model that was turned down). `declinedLanguageCheck`: the files of the language check were
 * turned down; they still come with the next set-up of a model. `modelUpdateRemovals`: old models that go because a better one
 * took their languages. An entry is written together with that choice, so a removal that was cut off is found again.
 */
(function initModelUpdateHelpers(root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(
      require('./language-model-helpers'), require('./language-choice-helpers'), require('./language-page-helpers'), require('./onboarding-downloads-helpers'),
    );
    return;
  }
  root.modelUpdateHelpers = factory(root.languageModelHelpers, root.languageChoiceHelpers, root.languagePageHelpers, root.onboardingDownloadsHelpers);
}(typeof globalThis !== 'undefined' ? globalThis : this, function buildModelUpdateHelpers(models, choices, pageHelpers, downloads) {
  'use strict';

  const { getLanguageName, getModelName } = models;
  const listNames = (codes) => new Intl.ListFormat('en').format(codes.map(getLanguageName));
  const readObject = (value) => (value && typeof value === 'object' && !Array.isArray(value) ? value : {});
  const readRemovals = (settings) => (Array.isArray(settings?.modelUpdateRemovals) ? settings.modelUpdateRemovals : []).filter(getModelName);

  /** What to store at a start, or null. `usedBefore`: v0.5.5 and older stored no version, so other signs tell a new install. */
  function decideUpdateReview({ settings, version, usedBefore }) {
    if (!version || settings?.lastAppVersion === version) return null;
    if (!settings?.lastAppVersion && !usedBefore) return { lastAppVersion: version };
    return { lastAppVersion: version, modelUpdateReview: 'waiting' };
  }

  /**
   * The better models, each once with its languages: `[{ modelId, languages, uses, from }]`. `uses` is the model that each
   * language has now, `from` those models once each. A declined better model is left out.
   */
  function listBetter(settings, context) {
    const declined = readObject(settings?.declinedLanguageModels);
    const found = new Map();
    for (const { language, used, recommended } of choices.listBetterModels(settings, context)) {
      if (declined[language] === recommended.modelId) continue;
      const entry = found.get(recommended.modelId) || { modelId: recommended.modelId, languages: [], uses: {}, from: [] };
      entry.languages.push(language);
      entry.uses[language] = used.modelId;
      if (!entry.from.includes(used.modelId)) entry.from.push(used.modelId);
      found.set(recommended.modelId, entry);
    }
    return [...found.values()];
  }

  /**
   * The settings to save once a better model is ready, all in one write, or null when nothing is left to change. Only a
   * language that still uses the model it had when the row was made changes. A recording goes on starting as it did, unless it started with an
   * Auto-detect that is not allowed any more. `removals` are the old models that go afterwards.
   */
  function changeToBetter(settings, { modelId, uses, from }, context, removals = []) {
    // Turned down since the press: the person chose the old model again by hand.
    const declined = readObject(settings?.declinedLanguageModels);
    const open = choices.listBetterModels(settings, context)
      .filter((item) => declined[item.language] !== modelId && item.recommended.modelId === modelId && uses[item.language] === item.used.modelId);
    let change = null;
    for (const { language } of open) {
      change = { ...change, ...choices.setLanguageModel({ ...settings, ...change }, language, modelId, context) };
    }
    if (!change) return null;
    const start = choices.resolveLanguageChoice(settings, settings.transcriptionLanguage, context);
    change.transcriptionLanguage = choices.resolveLanguageChoice({ ...settings, ...change }, start, context);
    return { ...change, modelUpdateRemovals: [...new Set([...readRemovals(settings), ...removals.filter((id) => from.includes(id))])] };
  }

  /**
   * The models in use that are not ready although the old model could still do their work. A model that replaced the old
   * one can be damaged or gone since then, and until it is ready the old one is the only one that works.
   */
  function listNotReady(settings, context, oldModelId, isReady) {
    const canDetect = models.getModelEngine(oldModelId) !== models.ENGINE_TINYASR;
    return choices.listUsedModels(settings, context)
      .filter((used) => used.modelId !== oldModelId && !isReady(used.modelId)
        && ((used.forAuto && canDetect) || used.languages.some((code) => models.modelKnowsLanguage(oldModelId, code))))
      .map((used) => used.modelId);
  }

  const isUsed = (settings, context, modelId) => choices.listUsedModels(settings, context).some((used) => used.modelId === modelId);

  /** "TinyASR Persian is ready", "… are not ready". */
  const describeReady = (modelIds, state = 'ready') => `${new Intl.ListFormat('en').format(modelIds.map(getModelName))} ${modelIds.length > 1 ? 'are' : 'is'} ${state}`;

  /** Whether no chosen language and no Auto-detect needs the model. */
  const canRemoveOld = (settings, context, modelId) => !isUsed(settings, context, modelId);

  /** What changes for the start of a recording, or ''. Only an Auto-detect can end: a fixed language stays. */
  function describeStartNote(before, after, context) {
    const start = (settings) => choices.resolveTranscriptionModel(settings, settings.transcriptionLanguage, context).language;
    return start(before) === start(after) ? '' : `Auto-detect will be turned off. ${pageHelpers.describeStart(after, context)}`;
  }

  /** Qwen3-ASR alone takes a vocabulary. The words stay stored, but new recordings of these languages do not use them. */
  function describeVocabularyNote(settings, { modelId, from }) {
    const isQwen = (id) => models.getModelEngine(id) === models.ENGINE_QWEN3_ASR;
    const isLeft = String(settings?.qwen3Asr?.contextTerms || '').trim() && from.some(isQwen) && !isQwen(modelId);
    return isLeft ? `Your custom vocabulary is not used with ${pageHelpers.getShortModelName(modelId)}.` : '';
  }

  /** What was turned down, to store, or null. An unticked Repair is offered again, so it is not stored. */
  function declineRows(settings, rows) {
    const check = rows.some((row) => isDeclinableCheck(row) && !row.checked) ? { declinedLanguageCheck: true } : null;
    const declined = rows.filter((row) => row.kind === 'better' && !row.checked);
    if (declined.length === 0) return check;
    const entries = declined.flatMap((row) => row.languages.map((language) => [language, row.modelId]));
    return { ...check, declinedLanguageModels: { ...readObject(settings?.declinedLanguageModels), ...Object.fromEntries(entries) } };
  }

  function describeRepairReason(modelId, settings, context) {
    const languages = pageHelpers.listLanguagesOfModel(settings, context, modelId);
    if (languages.length) return `Repair transcription for ${listNames(languages)}.`;
    return isUsed(settings, context, modelId)
      ? 'Repair transcription for Auto-detect.' : `Repair ${getModelName(modelId)}. Not used by any of your selected languages.`;
  }

  /** The old models that this update, or one that was cut off, wants to remove. */
  function listOldModels(settings, context, getRow, better) {
    const left = readRemovals(settings).filter((id) => canRemoveOld(settings, context, id));
    return [...new Set([...better.flatMap((item) => item.from), ...left])].filter((id) => getRow(id).installed);
  }

  /** A model in use that is gone from the device, while an old model waits for it. */
  function createMissingRow(row, settings, context, facts) {
    const languages = pageHelpers.listLanguagesOfModel(settings, context, row.modelId);
    return {
      key: `missing:${row.modelId}`, kind: 'missing', engine: row.engine, modelId: row.modelId, languages: [], name: getModelName(row.modelId), operation: 'install',
      reason: `Needed for ${languages.length ? listNames(languages) : 'Auto-detect'} (not downloaded).`,
      sizeBytes: row.sizeBytes, requiredFreeBytes: row.requiredFreeBytes, facts, canRemove: false,
    };
  }

  /** The small files that tell which language is spoken. They come with every model, so a ticked row for one brings them. */
  const LANGUAGE_CHECK = 'language-check';
  /** Files that are damaged were wanted once: their Repair is offered again like any other. */
  const isDeclinableCheck = (row) => row.key === LANGUAGE_CHECK && row.operation === 'install';
  const bringsLanguageCheck = (row) => row.checked && !row.ready && Boolean(row.modelId || row.target);

  /** The row for these files alone, or null. `check` is main's `languageCheck`. */
  function createLanguageCheckRow(settings, check, rows) {
    if (settings?.declinedLanguageCheck === true && check?.status === 'not-installed') return null;
    if (!['not-installed', 'repair-required'].includes(check?.status) || rows.some(bringsLanguageCheck)) return null;
    return {
      key: LANGUAGE_CHECK, kind: 'missing', engine: models.ENGINE_TINYASR, modelId: 'language-detector', languages: [], name: 'Language check',
      operation: check.status === 'repair-required' ? 'repair' : 'install',
      reason: 'Warns you if a recording doesn’t match the selected language.',
      sizeBytes: check.downloadFacts?.totalBytes || 0, requiredFreeBytes: check.requiredFreeBytes || 0, facts: check.downloadFacts || null, canRemove: false,
    };
  }

  /**
   * What the window lists. `getRow(modelId)` is describeModelRow's answer, `getFacts` main's download facts, and
   * `candidates` the models of which main gave a state. `parts` are the other repairs (NVIDIA version, Speaker
   * Identification, Summaries & Chat) as rows without a tick. `unticked` holds the keys of rows and removals.
   * `hasOtherModel` says that a version of Parakeet v3 beside the chosen one is ready. `languageCheck` is main's state of
   * those files, or null when it could not be read.
   * Answers `{ rows, removals, doneRemovals, isChecking, unknown, after }`; `after` is what the settings are when all ticked rows are done.
   */
  function planModelUpdate({ settings, context, getRow, getFacts = () => null, candidates, parts, unticked, hasOtherModel = false, languageCheck = null }) {
    // A model that cannot run on this computer is no better one. One whose state could not be read has no size to show,
    // and an old one whose state could not be read would be left on the disk. Both keep the review open (`unknown`).
    const offered = listBetter(settings, context);
    const better = offered.filter((item) => !['unavailable', 'unknown'].includes(getRow(item.modelId).state)
      && !item.from.some((id) => getRow(id).state === 'unknown'));
    const rows = [];
    let after = settings;
    for (const item of better) {
      const key = `better:${item.modelId}`;
      const checked = !unticked.has(key);
      const next = checked ? { ...after, ...changeToBetter(after, item, context) } : after;
      const old = new Intl.ListFormat('en').format(item.from.map(getModelName));
      const row = getRow(item.modelId);
      rows.push({
        ...item, key, kind: 'better', engine: row.engine, name: getModelName(item.modelId), checked, state: row.state, ready: row.ready,
        operation: row.state === 'needs-repair' ? 'repair' : 'install',
        reason: `Use ${pageHelpers.getShortModelName(item.modelId)} for ${listNames(item.languages)} instead of ${old}.`,
        startNote: describeStartNote(after, next, context), vocabularyNote: checked ? describeVocabularyNote(settings, item) : '',
        result: checked ? '' : `Keep ${old} for ${listNames(item.languages)}.`,
        sizeBytes: row.ready ? 0 : row.sizeBytes, requiredFreeBytes: row.requiredFreeBytes, facts: getFacts(item.modelId), canRemove: false,
      });
      after = next;
    }

    const replaced = new Set(better.flatMap((item) => item.from).filter((id) => canRemoveOld(after, context, id)));
    const listed = new Set(better.map((item) => item.modelId));
    const known = [...new Set([...choices.listUsedModels(settings, context).map((item) => item.modelId), ...candidates])];
    for (const modelId of known) {
      const row = getRow(modelId);
      if (row.state !== 'needs-repair' || replaced.has(modelId) || listed.has(modelId)) continue;
      rows.push({
        key: `repair:${modelId}`, kind: 'repair', engine: row.engine, modelId, languages: [], name: getModelName(modelId), operation: 'repair',
        reason: describeRepairReason(modelId, after, context), sizeBytes: row.sizeBytes, requiredFreeBytes: row.requiredFreeBytes,
        facts: getFacts(modelId), canRemove: true,
      });
    }
    const isReady = (id) => getRow(id).ready;
    const oldModels = listOldModels(settings, context, getRow, better);
    const missing = new Set(oldModels.flatMap((id) => (canRemoveOld(after, context, id) ? listNotReady(after, context, id, isReady) : [])));
    for (const modelId of missing) {
      const row = getRow(modelId);
      if (row.state === 'not-installed' && !listed.has(modelId)) rows.push(createMissingRow(row, after, context, getFacts(modelId)));
    }
    rows.push(...parts);

    const describeUnticked = (row) => {
      if (isDeclinableCheck(row)) return 'Won’t be offered again. It will be included the next time you download or repair a model.';
      return `${row.kind === 'missing' ? 'The download' : 'Repair'} will be offered again.`;
    };
    const tick = (row) => {
      const checked = !unticked.has(row.key);
      return { startNote: '', ...row, checked, result: row.kind === 'better' || checked ? row.result || '' : describeUnticked(row) };
    };
    const ticked = rows.map(tick);
    const hasModel = hasOtherModel || known.some(isReady);
    const languageRow = hasModel ? createLanguageCheckRow(settings, languageCheck, ticked) : null;
    if (languageRow) ticked.push(tick(languageRow));
    const counted = countEach(ticked);
    const states = [...offered.map((item) => item.modelId), ...known].map((id) => ({ id, state: getRow(id).state }));
    return {
      rows: ticked.map((row, index) => ({ ...row, countedBytes: counted[index] })),
      removals: listRemovals({ oldModels, after, context, getRow, better, unticked, coming: new Set(ticked.filter((row) => row.checked).map((row) => row.modelId)) }),
      // Removed, or chosen again: a later download of the same model must not be offered for removal.
      doneRemovals: readRemovals(settings).filter((id) => ['not-installed', 'unavailable'].includes(getRow(id).state) || isUsed(settings, context, id)),
      isChecking: states.some((item) => item.state === 'checking'),
      unknown: [...new Set([
        ...states.filter((item) => item.state === 'unknown').map((item) => item.id),
        ...(hasModel && settings?.declinedLanguageCheck !== true && (languageCheck?.status ?? 'unknown') === 'unknown' ? [LANGUAGE_CHECK] : []),
      ])],
      after,
    };
  }

  /**
   * The old models below "Remove after updating". One that something still needs is locked, and so is one whose
   * replacement is not ready. `coming` are the models that the ticked rows bring.
   */
  function listRemovals({ oldModels, after, context, getRow, better, unticked, coming }) {
    return oldModels.map((modelId) => {
      const isNeeded = !canRemoveOld(after, context, modelId);
      const awaited = isNeeded ? [] : listNotReady(after, context, modelId, (id) => getRow(id).ready);
      const lacking = awaited.filter((id) => !coming.has(id));
      const locked = isNeeded || lacking.length > 0;
      const row = getRow(modelId);
      const languages = pageHelpers.listLanguagesOfModel(after, context, modelId);
      const by = better.filter((item) => item.from.includes(modelId));
      const names = [...new Set(by.map((item) => pageHelpers.getShortModelName(item.modelId)))];
      const takers = by.length > 1 && names.length === 1 ? `the ${names[0]} models` : new Intl.ListFormat('en').format(names);
      const taken = by.length === 1 ? `${takers} is ready and set for ${listNames(by[0].languages)}` : `${takers} are ready and set for their languages`;
      const free = by.length ? `Only removed once ${taken}.`
        : (awaited.length ? `Only removed once ${describeReady(awaited)}.` : 'Not used by any of your selected languages anymore.');
      const why = isNeeded ? `Still needed for ${languages.length ? listNames(languages) : 'Auto-detect'}.` : `Kept until ${describeReady(lacking)}.`;
      return {
        key: `old:${modelId}`, modelId, name: getModelName(modelId), sizeBytes: row.installedBytes || row.sizeBytes,
        locked, checked: !locked && !unticked.has(`old:${modelId}`),
        note: locked ? why : free,
      };
    });
  }

  const isUpTo = (row) => !row.ready && row.facts?.upperBound === true;
  const asDownloads = (rows) => rows.map((row) => ({
    row: { ready: Boolean(row.ready), state: 'needed', sizeBytes: row.sizeBytes || 0, requiredFreeBytes: row.ready ? 0 : row.requiredFreeBytes || 0 }, facts: row.facts,
  }));

  /** The bytes that each row adds, in order. A file that a ticked row above brings is not counted again. */
  function countEach(rows) {
    const ticked = downloads.countDownloads(asDownloads(rows.filter((row) => row.checked)));
    const own = downloads.countDownloads;
    return rows.map((row) => (row.checked ? ticked.shift() : own(asDownloads([row]))[0]));
  }

  /** `{ downloadBytes, neededBytes, isUpTo }` of these rows together. `isUpTo`: files on the disk may be kept, so it can be less. */
  function countUpdate(rows) {
    const list = asDownloads(rows);
    return { downloadBytes: downloads.sumDownload(list), neededBytes: downloads.neededBytes(list), isUpTo: rows.some(isUpTo) };
  }

  /** The line on Home. Without the files of the language check nothing is wrong with a model. */
  function describeHomeLine({ rows, removals }) {
    const others = rows.filter((row) => row.key !== LANGUAGE_CHECK);
    // An old model that has to wait is no news beside the language check.
    const count = others.length + removals.filter((item) => !item.locked).length;
    if (count === 0 && rows.length) return 'Language check update available.';
    return 'Transcription or Summaries & Chat needs attention.';
  }

  function describeUpdateButton({ rows, removals, isShort = false }) {
    const ticked = rows.filter((row) => row.checked).length;
    if (rows.length === 0) return { label: 'Remove selected', disabled: !removals.some((item) => item.checked) };
    if (ticked === 0) return { label: 'Update selected', disabled: true };
    if (isShort) return { label: 'Try again', disabled: false };
    if (ticked < rows.length) return { label: `Update ${ticked} selected`, disabled: false };
    return { label: rows.length === 1 ? 'Update' : 'Update all', disabled: false };
  }

  return {
    canRemoveOld, changeToBetter, countUpdate, decideUpdateReview, declineRows, describeHomeLine, describeReady, describeUpdateButton, isUpTo, listNotReady, planModelUpdate, readRemovals,
  };
}));
