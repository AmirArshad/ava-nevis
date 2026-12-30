/**
 * "Update your models", the window after an update: whether this start follows an update, what the window lists, and
 * how the choice of a language changes. No page access: a function that changes something returns the settings to save.
 *
 * Settings: `lastAppVersion`, the version that ran last. `modelUpdateReview`: 'waiting' while the window is still to be
 * shown or was cut off, 'later' when it was closed with something left, '' when all is done. `declinedLanguageModels`
 * (language -> recommended model that was turned down). `modelUpdateRemovals`: old models that go because a better one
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

  /** The better models, each once with its languages: `[{ modelId, languages, from }]`. A declined one is left out. */
  function listBetter(settings, context) {
    const declined = readObject(settings?.declinedLanguageModels);
    const found = new Map();
    for (const { language, used, recommended } of choices.listBetterModels(settings, context)) {
      if (declined[language] === recommended.modelId) continue;
      const entry = found.get(recommended.modelId) || { modelId: recommended.modelId, languages: [], from: [] };
      entry.languages.push(language);
      if (!entry.from.includes(used.modelId)) entry.from.push(used.modelId);
      found.set(recommended.modelId, entry);
    }
    return [...found.values()];
  }

  /**
   * The settings to save once a better model is ready, all in one write, or null when nothing is left to change. Only a
   * language that still uses the old model changes. `removals` are the old models that go afterwards.
   */
  function changeToBetter(settings, { modelId, languages, from }, context, removals = []) {
    const open = choices.listBetterModels(settings, context)
      .filter((item) => languages.includes(item.language) && item.recommended.modelId === modelId && from.includes(item.used.modelId));
    let change = null;
    for (const { language } of open) {
      change = { ...change, ...choices.setLanguageModel({ ...settings, ...change }, language, modelId, context) };
    }
    return change && { ...change, modelUpdateRemovals: [...new Set([...readRemovals(settings), ...removals.filter((id) => from.includes(id))])] };
  }

  const isUsed = (settings, context, modelId) => choices.listUsedModels(settings, context).some((used) => used.modelId === modelId);

  /** Whether no chosen language and no Auto-detect needs the model. */
  const canRemoveOld = (settings, context, modelId) => !isUsed(settings, context, modelId);

  /** What changes for the start of a recording, or ''. */
  function describeStartNote(before, after, context) {
    const start = (settings) => choices.resolveTranscriptionModel(settings, settings.transcriptionLanguage, context).language;
    const [from, to] = [start(before), start(after)];
    if (from === to) return '';
    if (from === 'auto') return `Auto-detect ends. ${pageHelpers.describeStart(after, context)}`;
    return to === 'auto'
      ? `New recordings start with Auto-detect instead of ${getLanguageName(from)}.`
      : `New recordings start in ${getLanguageName(to)} instead of ${getLanguageName(from)}.`;
  }

  /** The declined better models to store, or null. An unticked Repair is offered again, so it is not stored. */
  function declineRows(settings, rows) {
    const declined = rows.filter((row) => row.kind === 'better' && !row.checked);
    if (declined.length === 0) return null;
    const entries = declined.flatMap((row) => row.languages.map((language) => [language, row.modelId]));
    return { declinedLanguageModels: { ...readObject(settings?.declinedLanguageModels), ...Object.fromEntries(entries) } };
  }

  function describeRepairReason(modelId, settings, context) {
    const languages = pageHelpers.listLanguagesOfModel(settings, context, modelId);
    if (languages.length) return `Repair transcription for ${listNames(languages)}.`;
    return isUsed(settings, context, modelId)
      ? 'Repair transcription for Auto-detect.' : `Repair ${getModelName(modelId)}. None of your languages uses it.`;
  }

  /**
   * What the window lists. `getRow(modelId)` is describeModelRow's answer, `getFacts` main's download facts, and
   * `candidates` the models of which main gave a state. `parts` are the other repairs (NVIDIA version, Speaker
   * Identification, Summaries & Chat) as rows without a tick. `unticked` holds the keys of rows and removals.
   * Answers `{ rows, removals, doneRemovals, isChecking, unknown, after }`; `after` is what the settings are when all ticked rows are done.
   */
  function planModelUpdate({ settings, context, getRow, getFacts = () => null, candidates, parts, unticked }) {
    // A model that cannot run on this computer is no better one.
    const better = listBetter(settings, context).filter((item) => getRow(item.modelId).state !== 'unavailable');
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
        startNote: describeStartNote(after, next, context),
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
    rows.push(...parts);

    const ticked = rows.map((row) => {
      const checked = !unticked.has(row.key);
      return { startNote: '', ...row, checked, result: row.kind === 'better' || checked ? row.result || '' : 'Repair will be offered again.' };
    });
    const counted = countEach(ticked);
    const states = [...better.map((item) => item.modelId), ...known].map((id) => ({ id, state: getRow(id).state }));
    return {
      rows: ticked.map((row, index) => ({ ...row, countedBytes: counted[index] })),
      removals: listRemovals({ settings, after, context, getRow, better, unticked }),
      // Removed, or chosen again: a later download of the same model must not be offered for removal.
      doneRemovals: readRemovals(settings).filter((id) => ['not-installed', 'unavailable'].includes(getRow(id).state) || isUsed(settings, context, id)),
      isChecking: states.some((item) => item.state === 'checking'),
      unknown: [...new Set(states.filter((item) => item.state === 'unknown').map((item) => item.id))],
      after,
    };
  }

  /** The old models below "Remove after updating". One that something still needs is locked. */
  function listRemovals({ settings, after, context, getRow, better, unticked }) {
    const ids = new Set(better.flatMap((item) => item.from));
    for (const id of readRemovals(settings)) if (canRemoveOld(settings, context, id)) ids.add(id);
    return [...ids].filter((id) => getRow(id).installed).map((modelId) => {
      const locked = !canRemoveOld(after, context, modelId);
      const row = getRow(modelId);
      const languages = pageHelpers.listLanguagesOfModel(after, context, modelId);
      const by = better.filter((item) => item.from.includes(modelId));
      const takers = new Intl.ListFormat('en').format(by.map((item) => pageHelpers.getShortModelName(item.modelId)));
      const taken = by.length === 1 ? `${takers} is ready and set for ${listNames(by[0].languages)}` : `${takers} are ready and set for their languages`;
      const free = by.length ? `Only removed after ${taken}.` : 'None of your languages uses it anymore.';
      return {
        key: `old:${modelId}`, modelId, name: getModelName(modelId), sizeBytes: row.sizeBytes, sizeText: row.sizeText || '',
        locked, checked: !locked && !unticked.has(`old:${modelId}`),
        note: locked ? `Still needed for ${languages.length ? listNames(languages) : 'Auto-detect'}.` : free,
      };
    });
  }

  const asDownloads = (rows) => rows.map((row) => ({
    row: { ready: Boolean(row.ready), state: 'needed', sizeBytes: row.sizeBytes || 0, requiredFreeBytes: row.ready ? 0 : row.requiredFreeBytes || 0 }, facts: row.facts,
  }));

  /** The bytes that each row adds, in order. A file that a ticked row above brings is not counted again. */
  function countEach(rows) {
    const ticked = downloads.countDownloads(asDownloads(rows.filter((row) => row.checked)));
    const own = downloads.countDownloads;
    return rows.map((row) => (row.checked ? ticked.shift() : own(asDownloads([row]))[0]));
  }

  /** `{ downloadBytes, neededBytes }` of these rows together. */
  function countUpdate(rows) {
    const list = asDownloads(rows);
    return { downloadBytes: downloads.sumDownload(list), neededBytes: downloads.neededBytes(list) };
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
    canRemoveOld, changeToBetter, countUpdate, decideUpdateReview, declineRows, describeUpdateButton, planModelUpdate, readRemovals,
  };
}));
