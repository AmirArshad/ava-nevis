// Settings > Transcription: one line per chosen language with its model, "All models" below, and the questions before
// something is added or removed. The words and lists come from languagePageHelpers, a model's state from getModelRow.

const languagePageState = {
  /** The language whose line is open, or ''. */
  open: '',
  allOpen: false,
  /** The disclosures a person opened, so that a redraw leaves them open. */
  details: new Set(),
  /** Models whose set-up ended well while the page was open: their mark is green. */
  finished: new Set(),
  signature: '',
  marks: new Map(),
};

const MARK_ICONS = Object.freeze({
  drive: 'M2 14 5 5h14l3 9M4 13h16a2 2 0 0 1 2 2v2a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2v-2a2 2 0 0 1 2-2zM17 16h1',
  using: 'm5 12 4 4L19 6',
  needed: 'M12 7v10m-4-4 4 4 4-4',
  warning: 'M12 3 2 21h20zM12 10v4m0 3v.1',
  missing: 'M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20zM12 7v10m-4-4 4 4 4-4',
});

function createLanguageElement(tag, className = '', text = '') {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text) element.textContent = text;
  return element;
}

function createLanguageButton(label, className, focusKey, onClick) {
  const button = createLanguageElement('button', className, label);
  button.type = 'button';
  button.dataset.focusKey = focusKey;
  button.addEventListener('click', onClick);
  return button;
}

function createMarkIcon(name) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  const attributes = { viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', 'stroke-width': '2', 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true' };
  for (const [key, value] of Object.entries(attributes)) svg.setAttribute(key, value);
  const path = document.createElementNS(ns, 'path');
  path.setAttribute('d', MARK_ICONS[name]);
  svg.appendChild(path);
  return svg;
}

/** The mark of a model: its state, and for an installed or a missing one whether a chosen language needs it. */
function describeModelMark(row, isUsed) {
  if (row.isPaused) return { icon: 'needed', text: row.mark, tone: 'needed' };
  if (row.state === 'installed') return isUsed ? { icon: 'using', text: 'In use', tone: 'using' } : { icon: 'drive', text: 'Installed', tone: 'installed' };
  if (row.state === 'not-installed') return isUsed ? { icon: 'needed', text: 'Download needed', tone: 'needed' } : { icon: 'missing', text: row.mark, tone: 'missing' };
  if (['failed', 'no-space', 'needs-repair', 'unavailable', 'unknown'].includes(row.state)) return { icon: 'warning', text: row.mark, tone: 'warning' };
  return { icon: 'needed', text: row.mark, tone: 'busy' };
}

// --- What a card shows -------------------------------------------------------------------------------------

/** The choices of "Run Parakeet v3 on". Only a check that answered "no card" hides NVIDIA, and a chosen one stays. */
function listParakeetAdapters() {
  if (Array.isArray(parakeetEngineStatus?.availableAdapters)) listParakeetAdapters.last = parakeetEngineStatus.availableAdapters;
  const known = parakeetEngineStatus?.availableAdapters || (parakeetEngineStatus === null ? listParakeetAdapters.last : null) || [];
  const chosenId = transcriptionEnginePreferences?.parakeet?.adapterId || parakeetEngineStatus?.adapterId || '';
  const noNvidiaCard = lastGpuCheckInfo?.hasGPU === false && !lastGpuCheckInfo.probeError;
  const options = known.filter((item) => !noNvidiaCard || item.device !== 'cuda' || item.adapterId === chosenId);
  return options.length > 1
    ? { options: options.map(({ adapterId, device }) => ({ adapterId, device: device || '' })), chosenId: chosenId || options[0].adapterId }
    : null;
}

/** What only the card of Parakeet v3 has: where it runs, the NVIDIA steps and what is left of version 2. */
function describeParakeetExtras() {
  const view = buildParakeetSettingsView({
    status: parakeetEngineStatus,
    formatBytes,
    isStoreBuild: Boolean(cachedDistributionMode?.isStoreBuild),
    platform: getRendererPlatform(),
    arch: homePromptContext?.arch || '',
    gpuInfo: lastGpuCheckInfo,
    cudaInfo: lastCudaCheckInfo,
    systemCuda: lastStoreSystemCudaStatus,
  });
  return {
    adapters: listParakeetAdapters(),
    runsOn: view.runsOn,
    storage: view.storageText,
    guidance: view.state !== 'ready' && view.gpuGuidance?.links?.length ? view.gpuGuidance : null,
    legacy: view.legacyV2Notice,
  };
}

/** Everything one card of a model shows. `code` is the language whose line it is, or '' in "All models". */
function describeModelCard(modelId, { code = '', line = null, settings, context }) {
  const { listKnownLanguages, listLanguagesOfModel } = window.languagePageHelpers;
  const row = getModelRow(modelId);
  const usedBy = listLanguagesOfModel(settings, context, modelId);
  const status = { parakeet: parakeetEngineStatus, 'qwen3-asr': qwenEngineStatus, tinyasr: tinyAsrEngineStatus }[row.engine];
  const own = row.engine === ENGINE_PARAKEET ? status : status?.models?.find((model) => model.id === modelId);
  return {
    row,
    code,
    place: code ? `line-${code}` : 'all',
    mark: describeModelMark(row, usedBy.length > 0),
    isFinished: languagePageState.finished.has(modelId),
    usedBy,
    languages: listKnownLanguages(modelId, context),
    facts: own?.modelFacts || own?.downloadFacts || null,
    line,
    others: line && line.others.length > 1 ? line.others.map((other) => {
      const view = getModelRow(other.modelId);
      return { ...other, name: view.name, sizeText: view.ready ? '' : view.sizeText };
    }) : [],
    parakeet: row.engine === ENGINE_PARAKEET ? describeParakeetExtras() : null,
    busy: isModelSetupBlocked(row.engine),
  };
}

// --- Drawing a card ----------------------------------------------------------------------------------------

function createDisclosure(key, label, name, children) {
  const details = createLanguageElement('details', 'language-details');
  details.open = languagePageState.details.has(key);
  details.addEventListener('toggle', () => {
    if (details.open) languagePageState.details.add(key);
    else languagePageState.details.delete(key);
  });
  const summary = createLanguageElement('summary');
  summary.dataset.focusKey = key;
  summary.setAttribute('aria-label', `${label}, ${name}`);
  summary.append(createDisclosureChevron() || '', createLanguageElement('span', '', label));
  details.append(summary, ...children);
  return details;
}

function createModelCardFacts(card) {
  const { row, facts, parakeet, languages } = card;
  const { describeSharedFiles } = window.languagePageHelpers;
  const view = window.downloadFactsHelpers.describeDownloadFacts(facts);
  const lines = [
    // What is on the device is no download. Sources and licenses stand in the lines below.
    facts && !row.installed ? view.total.label : '',
    row.installedText ? `${row.installedText} on this computer` : '',
    parakeet?.runsOn ? `Runs on: ${parakeet.runsOn}` : '',
    // The line above already says it when both are the same number.
    parakeet?.storage && !(row.installed && parakeet.storage === `${row.installedText} on this computer`) ? `Storage used: ${parakeet.storage}` : '',
    describeSharedFiles(row.modelId),
    parakeet && getRendererPlatform() !== 'darwin' ? 'Parakeet v3 runs on the CPU (int8) or a supported NVIDIA GPU.' : '',
    parakeet ? 'Existing transcripts in other languages stay readable, searchable and exportable.' : '',
    `Languages: ${new Intl.ListFormat('en').format(languages.map((code) => window.languageModelHelpers.getLanguageName(code)))}.`,
  ].filter(Boolean).map((text) => createLanguageElement('p', 'language-fact', text));
  return createDisclosure(`${card.place}:${row.modelId}:details`, 'Details', row.name, [...lines, ...buildDownloadDetailNodes(facts, { name: row.name })]);
}

function createAdapterField(card) {
  const { adapters } = card.parakeet;
  const label = createLanguageElement('label', 'language-adapter', 'Run Parakeet v3 on');
  const select = createLanguageElement('select', 'device-select');
  select.dataset.focusKey = `${card.place}:adapter`;
  for (const item of adapters.options) {
    const option = createLanguageElement('option', '', item.device === 'cpu' ? 'CPU (int8)' : 'NVIDIA GPU (CUDA)');
    option.value = item.adapterId;
    select.append(option);
  }
  select.value = adapters.chosenId;
  select.disabled = card.busy || parakeetEngineStatus === null;
  select.addEventListener('change', () => chooseParakeetAdapter(select.value, adapters.options));
  label.append(select);
  const chosen = adapters.options.find((item) => item.adapterId === adapters.chosenId) || adapters.options[0];
  label.append(createLanguageElement('span', 'language-fact', chosen.device === 'cpu' ? 'INT8 · No NVIDIA GPU required' : 'FP32'));
  return label;
}

function chooseParakeetAdapter(adapterId, options) {
  const device = options.find((item) => item.adapterId === adapterId)?.device || '';
  persistTranscriptionEnginePreferences({ parakeet: { adapterId, device } });
  void refreshTranscriptionEngineStatus({ adapterId, ...(device ? { device } : {}) });
}

function createVocabularyField(card) {
  const max = QWEN3_ASR_MAX_CONTEXT_CHARS;
  const value = transcriptionEnginePreferences?.qwen3Asr?.contextTerms || '';
  const id = `qwen-vocabulary-${card.place}-${card.row.modelId.replace('.', '-')}`;
  const label = createLanguageElement('label', 'sr-only', 'Custom vocabulary');
  label.setAttribute('for', id);
  const input = createLanguageElement('textarea', 'transcription-vocabulary');
  Object.assign(input, { id, rows: 3, maxLength: max, dir: 'auto', spellcheck: false, autocomplete: 'off', placeholder: 'metformin, HbA1c, فشار خون', value });
  input.dataset.focusKey = `${card.place}:${card.row.modelId}:vocabulary-input`;
  const count = createLanguageElement('span', 'transcription-vocabulary-count', `${Array.from(value).length} / ${max}`);
  count.dir = 'ltr';
  input.addEventListener('input', () => {
    const clamped = clampQwenContextTerms(input.value);
    if (input.value !== clamped) input.value = clamped;
    count.textContent = `${Array.from(clamped).length} / ${max}`;
    persistTranscriptionEnginePreferences({ qwen3Asr: { contextTerms: clamped } });
  });
  const footer = createLanguageElement('div', 'transcription-vocabulary-footer');
  footer.append(createLanguageElement('p', 'setting-description', 'Separate names or technical terms with commas or new lines. Saved only on this computer. Both Qwen3-ASR models use it.'), count);
  return createDisclosure(`${card.place}:${card.row.modelId}:vocabulary`, 'Custom vocabulary (optional)', card.row.name, [label, input, footer]);
}

function createOtherModels(card) {
  const name = `other-model-${card.code}`;
  const choices = card.others.map((other) => {
    const label = createLanguageElement('label', 'language-choice');
    const radio = createLanguageElement('input');
    radio.type = 'radio';
    radio.name = name;
    radio.value = other.modelId;
    radio.checked = other.modelId === card.row.modelId;
    radio.dataset.focusKey = `${card.place}:other:${other.modelId}`;
    radio.addEventListener('change', () => {
      saveLanguageChange(window.languageChoiceHelpers.setLanguageModel(getLanguagePreferences(), card.code, other.modelId, getLanguageContext()));
    });
    label.append(radio, createLanguageElement('span', '', [other.name, other.isRecommended ? 'Recommended' : '', other.sizeText].filter(Boolean).join(' · ')));
    return label;
  });
  return createDisclosure(`${card.place}:others`, 'Use another model', card.line.name, choices);
}

function createCardStatus(card) {
  const { row } = card;
  const nodes = [];
  if (row.amountText || row.state === 'downloading') {
    const tone = { failed: ' is-error', 'no-space': ' is-warning' }[row.state] || '';
    const line = createLanguageElement('p', `language-status-line download-line${tone}`);
    line.append(createLanguageElement('span', 'download-line-text', row.lineText), createLanguageElement('span', 'download-amount', row.amountText));
    nodes.push(line);
  } else if (row.text && row.state !== 'checking') {
    const tone = { failed: 'error', 'no-space': 'warning', 'needs-repair': 'warning', unavailable: 'warning', unknown: 'warning' }[row.state] || '';
    nodes.push(createLanguageElement('p', `language-status-line${tone ? ` is-${tone}` : ''}`, row.state === 'unknown' ? `${row.text} Select Re-check.` : row.text));
  }
  if (row.state === 'downloading' || row.amountText) {
    const track = createLanguageElement('div', 'progress-bar-container');
    track.setAttribute('role', 'progressbar');
    track.setAttribute('aria-label', `${row.name} progress`);
    track.setAttribute('aria-valuemin', '0');
    track.setAttribute('aria-valuemax', '100');
    track.append(createLanguageElement('div', 'progress-bar'));
    nodes.push(track);
  }
  if (row.note) nodes.push(createLanguageElement('p', 'language-status-line is-warning', row.note));
  // The card has its own "Details", so this button says what it opens.
  const details = createErrorDetails(row.details, 'Error details');
  if (details) nodes.push(details);
  return nodes;
}

function setCardProgress(element, row) {
  const track = element.querySelector('.progress-bar-container');
  if (!track) return;
  element.querySelector('.download-line-text').textContent = row.lineText;
  element.querySelector('.download-amount').textContent = row.amountText;
  const bar = track.querySelector('.progress-bar');
  bar.classList.toggle('is-indeterminate', row.percent === null);
  bar.style.width = row.percent === null ? '28%' : `${row.percent}%`;
  if (row.percent === null) track.removeAttribute('aria-valuenow');
  else track.setAttribute('aria-valuenow', String(row.percent));
}

/** The buttons of a card. In a line the model is removed with its language, so only "All models" removes a model. */
function listCardActions(card) {
  const { row, line } = card;
  const own = row.actions.filter((item) => !line || item.id !== 'remove')
    // "All models" offers many downloads; none of them is the next step.
    .map((item) => ({ ...item, variant: !line && item.id === 'download' && !row.isPaused ? 'secondary' : item.variant, run: () => runModelAction(item.id, row) }));
  if (['failed', 'no-space'].includes(row.state)) own.push({ id: 'skip', label: 'Dismiss', variant: 'quiet', run: () => runModelAction('skip', row) });
  if (!line) return own;
  return [
    ...(line.isUsual ? [] : [{ id: 'usual', label: 'Set as preferred', variant: 'quiet', run: () => makeUsualLanguage(line.code) }]),
    ...own,
    ...(line.canRemove ? [{ id: 'remove-language', label: 'Remove language', variant: 'danger', run: () => void askLanguageRemoval(line.code) }] : []),
  ];
}

function createCardActions(card) {
  const row = createLanguageElement('div', 'language-actions');
  for (const item of listCardActions(card)) {
    const button = createLanguageButton(item.label, `btn btn-small btn-${item.variant || 'secondary'}`, `${card.place}:${card.row.modelId}:${item.id}`, item.run);
    button.dataset.action = item.id;
    button.dataset.modelId = card.row.modelId;
    button.disabled = Boolean(item.disabled);
    const subject = ['usual', 'remove-language'].includes(item.id) ? card.line.name : card.row.name;
    button.setAttribute('aria-label', `${item.label}, ${subject}`);
    row.append(button);
  }
  return row;
}

function createModelCard(card) {
  const { row, mark, line } = card;
  const element = createLanguageElement('div', `language-card${line ? '' : ' is-listed'}`);
  element.dataset.modelId = row.modelId;
  element.dataset.focusKey = `${card.place}:${row.modelId}:card`;
  element.setAttribute('tabindex', '-1');
  element.setAttribute('role', 'group');
  element.setAttribute('aria-label', `${row.name}, ${mark.text}`);

  const head = createLanguageElement('p', 'language-card-head');
  const badge = createLanguageElement('span', `language-mark is-${mark.tone}${card.isFinished ? ' is-finished' : ''}`);
  badge.append(createMarkIcon(mark.icon), createLanguageElement('span', '', mark.text));
  const name = createLanguageElement('span', 'language-model-name', row.name);
  const size = createLanguageElement('span', 'language-size', row.sizeText);
  head.append(...(line ? [badge, name, size] : [name, badge]));

  const body = createLanguageElement('div', 'language-card-body');
  body.append(head, createLanguageElement('p', 'language-reason', window.languageModelHelpers.getModelReason(row.modelId)));
  if (!line && card.usedBy.length) {
    body.append(createLanguageElement('p', 'language-used', `Used for ${new Intl.ListFormat('en').format(card.usedBy.map((code) => window.languageModelHelpers.getLanguageName(code)))}.`));
  }
  if (card.parakeet?.legacy) body.append(createLanguageElement('p', 'language-used', card.parakeet.legacy));
  if (card.parakeet?.adapters) body.append(createAdapterField(card));
  body.append(createModelCardFacts(card));
  if (row.engine === ENGINE_QWEN3_ASR) body.append(createVocabularyField(card));
  if (card.others.length) body.append(createOtherModels(card));
  body.append(...createCardStatus(card));
  if (card.parakeet?.guidance) {
    const guidance = createLanguageElement('div', 'inline-gpu-guidance');
    renderInlineGpuGuidanceBox(guidance, card.parakeet.guidance);
    body.append(guidance);
  }
  element.append(body);
  const actions = createCardActions(card);
  if (line) element.append(actions);
  else {
    const side = createLanguageElement('div', 'language-card-side');
    side.append(size, actions);
    element.append(side);
  }
  setCardProgress(element, row);
  return element;
}

// --- The page ----------------------------------------------------------------------------------------------

function createLanguageLine(line, card) {
  const element = createLanguageElement('div', 'language-line');
  element.dataset.code = line.code;
  const isOpen = Boolean(card);
  const head = createLanguageButton('', 'language-line-head', `line:${line.code}`, () => toggleLanguageLine(line.code));
  head.setAttribute('aria-expanded', String(isOpen));
  head.append(createLanguageElement('span', 'language-line-name', line.name));
  if (line.isUsual) head.append(createLanguageElement('span', 'language-tag', 'Preferred'));
  head.append(createLanguageElement('span', 'language-line-model', line.shortName), createDisclosureChevron() || '');
  element.append(head);
  if (line.isWeak) element.append(createLanguageElement('p', 'language-status-line is-warning', 'Accuracy may be lower for this language.'));
  if (isOpen) element.append(createModelCard(card));
  return element;
}

function toggleLanguageLine(code) {
  languagePageState.open = languagePageState.open === code ? '' : code;
  languagePageState.finished.clear();
  renderLanguagePage();
}

/** What the page shows now, as data. */
function describeLanguagePage() {
  const helpers = window.languagePageHelpers;
  const settings = getLanguagePreferences();
  const context = getLanguageContext();
  const lines = helpers.listLanguageLines(settings, context);
  return {
    sentence: helpers.describeStart(settings, context),
    canChooseStart: helpers.canChooseStart(settings, context),
    lines: lines.map((line) => ({
      line,
      card: line.code === languagePageState.open ? describeModelCard(line.modelId, { code: line.code, line, settings, context }) : null,
    })),
    all: languagePageState.allOpen ? helpers.listAllModels(context).map((modelId) => describeModelCard(modelId, { settings, context })) : [],
  };
}

/** The elements of the lines and of "All models", which are drawn anew. */
function queryLanguagePage(selector) {
  return ['languages-lines', 'languages-all-list'].flatMap((id) => [...(document.getElementById(id)?.querySelectorAll(selector) || [])]);
}

/** A control or a card of the page by the key that it keeps when it is drawn again. */
function findLanguagePageElement(key) {
  return ['button', 'div'].flatMap(queryLanguagePage).find((node) => node.dataset.focusKey === key) || null;
}

/** Where the focus goes when the control that had it is gone: the card, which stops or starts nothing. */
function restoreLanguageFocus(key) {
  if (!key) return;
  const nodes = ['button', 'select', 'input', 'summary', 'textarea', 'div'].flatMap(queryLanguagePage);
  const find = (wanted) => nodes.find((node) => node.dataset.focusKey === wanted);
  const [place, modelId] = key.split(':');
  (find(key) || find(`${place}:${modelId}:card`) || document.getElementById('languages-add'))?.focus({ preventScroll: true });
}

function announceModelStates(cards) {
  const output = document.getElementById('languages-announcer');
  const news = [];
  for (const { row, mark } of cards) {
    const known = languagePageState.marks.get(row.modelId);
    if (known && known !== mark.text && row.state !== 'checking') news.push(`${row.name}: ${mark.text}.`);
    languagePageState.marks.set(row.modelId, mark.text);
  }
  if (news.length && output) output.textContent = [...new Set(news)].join(' ');
}

/** Draws the page. A step of a download only moves its bar, so that nothing under the pointer or the focus is replaced. */
function renderLanguagePage() {
  if (typeof renderSettingsLinkSigns === 'function') renderSettingsLinkSigns();
  if (!document.getElementById('languages-lines') || !window.languagePageHelpers || !transcriptionEnginePreferences) return;
  const view = describeLanguagePage();
  const cards = [...view.lines.map((item) => item.card).filter(Boolean), ...view.all];
  announceModelStates(cards);
  const signature = JSON.stringify(view, (key, value) => (key === 'percent' || key === 'text' ? undefined : value))
    + JSON.stringify(cards.map(({ mark, row }) => [mark.text, row.state === 'downloading' ? '' : row.text]));
  if (languagePageState.signature === signature) {
    for (const card of cards) {
      for (const element of queryLanguagePage('div')) {
        if (element.dataset.focusKey === `${card.place}:${card.row.modelId}:card`) setCardProgress(element, card.row);
      }
    }
    return;
  }
  languagePageState.signature = signature;
  const focused = document.activeElement?.dataset?.focusKey || '';
  document.getElementById('languages-sentence').textContent = view.sentence;
  document.getElementById('languages-start').hidden = !view.canChooseStart;
  document.getElementById('languages-lines').replaceChildren(...view.lines.map(({ line, card }) => createLanguageLine(line, card)));
  document.getElementById('languages-all-list').replaceChildren(...view.all.map(createModelCard));
  if (focused) restoreLanguageFocus(focused);
}

// --- What a person does ------------------------------------------------------------------------------------

/** Whether other work holds this engine's set-up and removal back. */
function isModelSetupBlocked(engine) {
  if (engine === ENGINE_PARAKEET) return isParakeetActionBlocked();
  return engine === ENGINE_QWEN3_ASR ? isQwenActionBlocked() : false;
}

function makeUsualLanguage(code) {
  saveLanguageChange(window.languageChoiceHelpers.setUsualLanguage(getLanguagePreferences(), code, getLanguageContext()));
}

/** The question before a download, with its size and sources, or null when nothing is fetched. */
function describeModelSetupQuestion(modelId, operation) {
  const engine = window.languageModelHelpers.getModelEngine(modelId);
  if (engine === ENGINE_PARAKEET) {
    const options = { status: parakeetEngineStatus, runtimeBundled: Boolean(cachedDistributionMode?.isStoreBuild || parakeetEngineStatus?.bundledRuntime), formatBytes };
    return operation === 'repair' ? getParakeetRepairConsentMessage(options) : getParakeetDownloadConsentMessage(options);
  }
  const status = engine === ENGINE_QWEN3_ASR ? qwenEngineStatus : tinyAsrEngineStatus;
  const model = status?.models?.find((entry) => entry.id === modelId);
  const displayName = window.languageModelHelpers.getModelName(modelId);
  // A model that works fetches only what its Repair needs, so the space for the whole model says nothing there.
  if (operation === 'repair' && model?.repairFacts) return getModelConsentMessage({ displayName, downloadFacts: model.repairFacts }, operation);
  return model?.downloadFacts ? getModelConsentMessage({ ...model, displayName }, operation) : null;
}

/** `isResumed`: nothing is asked again. */
async function startModelSetup(modelId, operation, { isResumed = false } = {}) {
  const question = isResumed ? null : describeModelSetupQuestion(modelId, operation);
  if (question) {
    const [title, ...lines] = question.split('\n').filter(Boolean);
    const label = operation === 'repair' ? 'Repair' : 'Download';
    const answer = await showQuestionDialog({
      title, message: lines, cancelId: 'cancel',
      actions: [{ id: 'cancel', label: 'Cancel' }, { id: 'yes', label, kind: 'primary' }],
    });
    if (answer !== 'yes') return;
  }
  const engine = window.languageModelHelpers.getModelEngine(modelId);
  languagePageState.finished.delete(modelId);
  const { state } = await modelSetupRunner.add({ engine, modelId, operation });
  if (state === 'done') languagePageState.finished.add(modelId);
  renderLanguagePage();
}

async function recheckModel(engine) {
  if (engine === ENGINE_QWEN3_ASR) await refreshQwen3AsrEngineStatus();
  else if (engine === ENGINE_TINYASR) await refreshTinyAsrEngineStatus();
  // The status only repeats the result of the last check. An installed Parakeet v3 is checked again.
  else if (parakeetEngineStatus?.status === 'device-unavailable' && parakeetEngineStatus.installed) await checkParakeetSetup();
  else await refreshTranscriptionEngineStatus();
  renderLanguagePage();
}

/** "Check setup". A check that failed is no failed download, so it is said in a message and leaves the card as it is. */
async function checkParakeetSetup() {
  await validateParakeetEngine();
  const { message, details } = window.errorMessageHelpers.shownError(parakeetEngineOperationError);
  if (message) {
    showAppToast(message, 'error', undefined, { details });
    parakeetEngineOperationError = '';
  }
  renderLanguagePage();
}

/** Asks main to stop a set-up and shows that at once. False when that did not work: the set-up goes on. */
async function stopModelSetup(modelId) {
  // Only TinyASR has no mark of its own for this.
  setDownloadsIndicatorState(markDownloadCancelling(downloadsIndicatorState, `tinyasr:${modelId}`));
  renderLanguagePage();
  renderOnboardingWizardIfOpen();
  try {
    await cancelModelSetup(modelId);
  } catch (error) {
    addLog(`Could not cancel the setup of ${modelId}: ${window.errorMessageHelpers.rawErrorText(error)}`, 'error');
    await hydrateActiveDownloadsIndicator();
    renderLanguagePage();
    renderOnboardingWizardIfOpen();
    showAppToast(SETUP_CANCEL_FAILED, 'error');
    return false;
  }
  const { engine, state, isStopping } = getModelRow(modelId);
  // Parakeet v3 and Qwen3-ASR say a failure themselves and take their mark back.
  return engine === ENGINE_TINYASR || isStopping || !['waiting', 'downloading'].includes(state);
}

function runModelAction(id, row) {
  const { modelId, engine } = row;
  // A download that goes on was agreed to before it stopped.
  const isResumed = row.actions.some((item) => item.id === id && item.label === 'Resume');
  if (id === 'download') void startModelSetup(modelId, 'install', { isResumed });
  else if (id === 'repair') void startModelSetup(modelId, 'repair', { isResumed });
  else if (id === 'cancel') void stopModelSetup(modelId);
  else if (id === 'remove') void askModelRemoval(modelId);
  else if (id === 'check') void checkParakeetSetup();
  else if (id === 'recheck') void recheckModel(engine);
  else if (id === 'skip') {
    clearModelSetupFailure(modelId);
    renderLanguagePage();
  }
}

/** Whether the recording that runs now will need this model for its transcription. Main knows only the jobs that started. */
function isModelNeededByRecording(modelId) {
  if (recordingState === 'idle') return false;
  const selection = activeRecordingTranscriptionSelection || snapshotTranscriptionSelection(getRunningRecordLanguage());
  // A choice of Parakeet v3 is stored without a model.
  return (selection.modelId || window.languageModelHelpers.PARAKEET_MODEL_ID) === modelId;
}

/** Removes a model and says why when it stays. Returns whether it is gone. */
async function removeModelOrSay(modelId) {
  if (isModelNeededByRecording(modelId)) {
    showAppToast(MODEL_IN_USE_MESSAGE, 'error');
    return false;
  }
  const { ok, message, details } = await removeLanguageModel(modelId);
  if (!ok) showAppToast(message || 'The model could not be removed. Try again.', 'error', undefined, { details });
  renderLanguagePage();
  return ok;
}

async function askModelRemoval(modelId) {
  const { name, installed } = getModelRow(modelId);
  const question = !installed ? {
    title: `Remove partial download for ${name}?`, lines: ['The next download will start over.', 'Saved recordings and transcripts stay in Library.'],
  } : window.languagePageHelpers.describeModelRemoval(getLanguagePreferences(), getLanguageContext(), modelId, {
    isStoreBuild: Boolean(cachedDistributionMode?.isStoreBuild || parakeetEngineStatus?.bundledRuntime), device: parakeetEngineStatus?.device,
  });
  const answer = await showQuestionDialog({
    title: question.title, message: question.lines, cancelId: 'cancel',
    actions: [{ id: 'cancel', label: 'Cancel' }, { id: 'remove', label: 'Remove', kind: 'danger' }],
  });
  if (answer !== 'remove') return;
  if (await removeModelOrSay(modelId)) restoreLanguageFocus(`all:${modelId}:download`);
}

/** After a language went: the line that took its place, else the one before, else Add language. */
function focusLineAt(index) {
  const heads = queryLanguagePage('button').filter((button) => button.dataset.focusKey?.startsWith('line:'));
  (heads[Math.min(index, heads.length - 1)] || document.getElementById('languages-add')).focus();
}

/** What goes with a model: Parakeet v3 takes its runtime files with it, except in the Store build. */
function describeRemovedWithModel({ name, engine }) {
  const isStore = Boolean(cachedDistributionMode?.isStoreBuild || parakeetEngineStatus?.bundledRuntime);
  if (engine !== ENGINE_PARAKEET || isStore) return name;
  return `${name} and its ${parakeetEngineStatus?.device === 'cpu' ? 'CPU runtime files' : 'GPU runtime'}`;
}

const isModelLoading = ({ state }) => state === 'waiting' || state === 'downloading';

// Stopping ends the running step first. After this time the page says that it did not work.
const STOP_WAIT_MS = 30000;

/** Stops the download of a language that is taken out, and says when that did not work. Returns whether the language can go. */
async function stopDownloadOrSay(modelId, code) {
  const { name, engine } = getModelRow(modelId);
  if (isModelNeededByRecording(modelId)) {
    showAppToast(MODEL_IN_USE_MESSAGE, 'error');
    return false;
  }
  if (isModelLoading(getModelRow(modelId))) {
    let isAsked = await stopModelSetup(modelId);
    const end = Date.now() + STOP_WAIT_MS;
    while (isAsked && isModelLoading(getModelRow(modelId))) {
      if (Date.now() > end) isAsked = false;
      else await new Promise((resolve) => { setTimeout(resolve, 100); });
    }
    if (!isAsked) {
      showAppToast(`Couldn’t stop the ${name} download, so ${window.languageModelHelpers.getLanguageName(code)} wasn’t removed. Try again.`, 'error');
      return false;
    }
    // A set-up that another window started leaves the old status here.
    if (!getModelRow(modelId).installed) await recheckModel(engine);
  }
  await forgetSavedPart(modelId);
  if (getModelRow(modelId).installed) showAppToast(`${name} already finished downloading. You can remove it under All models.`, 'info');
  return true;
}

/** Throws away what is saved of a model that no language uses any more. When main refuses, its age removes it. */
async function forgetSavedPart(modelId) {
  const { isPaused, installed } = getModelRow(modelId);
  if (isPaused && !installed) await removeLanguageModel(modelId);
}

async function askLanguageRemoval(code) {
  const describe = () => {
    const settings = getLanguagePreferences();
    const context = getLanguageContext();
    const modelId = window.languageChoiceHelpers.getLanguageModel(settings, code, context)?.modelId;
    const row = modelId ? getModelRow(modelId) : null;
    return window.languagePageHelpers.describeLanguageRemoval(settings, context, code, {
      isInstalled: Boolean(row?.installed), isLoading: Boolean(row && isModelLoading(row)),
    });
  };
  const question = describe();
  if (!question) return;
  // The one box of the question: it removes the model, or stops its download.
  let isTicked = true;
  let body = null;
  if (question.offersModel || question.offersStop) {
    const row = getModelRow(question.modelId);
    body = createLanguageElement('label', 'language-choice');
    const box = createLanguageElement('input');
    box.type = 'checkbox';
    box.checked = true;
    box.addEventListener('change', () => { isTicked = box.checked; });
    const label = question.offersStop ? `Also stop the download of ${row.name}`
      : [`Also remove ${describeRemovedWithModel(row)} from this computer`, row.installedText].filter(Boolean).join(' · ');
    body.append(box, createLanguageElement('span', '', label));
  }
  const answer = await showQuestionDialog({
    title: question.title, message: question.lines, body, cancelId: 'cancel',
    actions: [{ id: 'cancel', label: 'Cancel' }, { id: 'remove', label: 'Remove', kind: 'danger' }],
  });
  if (answer !== 'remove') return;
  const index = window.languageChoiceHelpers.getChosenLanguages(getLanguagePreferences(), getLanguageContext()).indexOf(code);
  // The model goes first. When main refuses, the language stays too, so that nothing is half done.
  if (question.offersModel && isTicked && !(await removeModelOrSay(question.modelId))) return;
  if (question.offersStop && isTicked && !(await stopDownloadOrSay(question.modelId, code))) return;
  const latest = describe();
  if (!latest) return;
  const pausedId = window.languageChoiceHelpers.getLanguageModel(getLanguagePreferences(), code, getLanguageContext())?.modelId;
  languagePageState.open = '';
  saveLanguageChange(latest.change);
  focusLineAt(index);
  const isStillUsed = pausedId && window.languagePageHelpers.listLanguagesOfModel(getLanguagePreferences(), getLanguageContext(), pausedId).length > 0;
  if (pausedId && !isStillUsed) await forgetSavedPart(pausedId);
}

function addLanguage(code) {
  const context = getLanguageContext();
  const chosen = window.languageChoiceHelpers.getChosenLanguages(getLanguagePreferences(), context);
  languagePageState.open = code;
  saveLanguageChange(window.languageChoiceHelpers.setChosenLanguages(getLanguagePreferences(), [...chosen, code], context));
  queryLanguagePage('button').find((button) => button.dataset.focusKey === `line:${code}`)?.focus();
}

/** The list of the languages that are not chosen yet, with a search. `picked()` is the chosen radio's code. */
function createAddLanguageList() {
  const helpers = window.languageModelHelpers;
  const context = getLanguageContext();
  const chosen = window.languageChoiceHelpers.getChosenLanguages(getLanguagePreferences(), context);
  const codes = helpers.listOfferedLanguages(context).filter((code) => !chosen.includes(code));
  let picked = codes[0] || '';
  const element = createLanguageElement('div', 'language-add');
  const search = createLanguageElement('input', 'setup-search');
  search.type = 'search';
  search.placeholder = 'Search languages';
  search.setAttribute('aria-label', 'Search languages');
  const list = createLanguageElement('div', 'language-add-list');
  list.setAttribute('role', 'radiogroup');
  list.setAttribute('aria-label', 'Language to add');
  const note = createLanguageElement('p', 'language-used');
  const empty = createLanguageElement('p', 'setting-description');
  empty.setAttribute('role', 'status');
  const settings = getLanguagePreferences();
  const showNote = () => {
    const modelId = picked && window.languageChoiceHelpers.getLanguageModel(settings, picked, context)?.modelId;
    note.textContent = modelId ? `Model: ${helpers.getModelName(modelId)}` : '';
  };
  const rows = codes.map((code) => {
    const label = createLanguageElement('label', 'language-choice');
    const radio = createLanguageElement('input');
    radio.type = 'radio';
    radio.name = 'add-language';
    radio.value = code;
    radio.checked = code === picked;
    radio.addEventListener('change', () => { picked = code; showNote(); });
    label.append(radio, createLanguageElement('span', '', helpers.getLanguageName(code)));
    if (helpers.isWeakLanguage(code)) label.append(createLanguageElement('small', 'language-weak', 'Accuracy may be lower for this language.'));
    return { code, radio, label };
  });
  const filter = () => {
    const query = search.value.trim().toLowerCase();
    const matches = rows.filter(({ code }) => helpers.getLanguageSearchNames(code).some((text) => text.toLowerCase().includes(query)));
    list.replaceChildren(...matches.map((item) => item.label));
    // The choice is always one that is seen.
    if (!matches.some((item) => item.code === picked)) picked = matches[0]?.code || '';
    for (const item of rows) item.radio.checked = item.code === picked;
    empty.textContent = matches.length ? '' : 'No languages found.';
    showNote();
  };
  search.addEventListener('input', filter);
  const searchRow = createLanguageElement('div', 'language-search');
  searchRow.append(search);
  element.append(searchRow, list, empty, note);
  filter();
  return { element, search, picked: () => picked };
}

async function askLanguageToAdd() {
  const list = createAddLanguageList();
  const asked = showQuestionDialog({
    title: 'Add language', body: list.element, cancelId: 'cancel',
    actions: [{ id: 'cancel', label: 'Cancel' }, { id: 'add', label: 'Add', kind: 'primary' }],
  });
  list.search.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter') return;
    event.preventDefault();
    list.element.closest('.question-dialog')?.querySelectorAll('button[data-answer="add"]')[0]?.click();
  });
  list.search.focus();
  if (await asked === 'add' && list.picked()) addLanguage(list.picked());
}

/** Opens the line of a language whose model is of `engine`, else "All models". Returns the key of what it opened. */
function showEngineOnLanguagePage(engine, modelId = '') {
  const lines = window.languagePageHelpers.listLanguageLines(getLanguagePreferences(), getLanguageContext());
  const line = lines.find((item) => (modelId ? item.modelId === modelId : item.engine === engine));
  if (line) languagePageState.open = line.code;
  else {
    languagePageState.allOpen = true;
    const details = document.getElementById('languages-all');
    if (details) details.open = true;
  }
  renderLanguagePage();
  if (line) return `line:${line.code}`;
  const helpers = window.languageModelHelpers;
  return `all:${modelId || window.languagePageHelpers.listAllModels(getLanguageContext()).find((id) => helpers.getModelEngine(id) === engine)}:card`;
}

function setupLanguagePage() {
  document.getElementById('languages-add')?.addEventListener('click', () => void askLanguageToAdd());
  const all = document.getElementById('languages-all');
  all?.addEventListener('toggle', () => {
    languagePageState.allOpen = Boolean(all.open);
    renderLanguagePage();
  });
}
