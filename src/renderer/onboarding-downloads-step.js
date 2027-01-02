// Step 2 of the first set-up: what will be downloaded and why, and one press that downloads it all, one model after
// the other. It reads stored settings only. Which models, what they need and the buttons: onboardingDownloadsHelpers.

/** What this step keeps beside the settings. `extras` are the other models a person ticked, for this run of the app. */
const setupDownloads = {
  extras: new Set(),
  /** Models that this step downloaded: they stay in the list with their mark. */
  finished: new Set(),
  isPaused: false,
  /** The free space at the last look, or null when it is not known. Downloads that ran since only lower what is needed. */
  freeBytes: null,
  /** The failures that a screen reader has heard on the last step. */
  announced: new Set(),
  /** The disclosures a person opened, so that a redraw leaves them open. */
  open: new Set(),
  states: new Map(),
  startingAttempt: null,
};

/** A new run of the set-up: what was ticked, finished or short before belongs to the one before. */
function resetSetupDownloads() {
  // A ticked model that is still downloading stays in the list.
  const running = new Set(modelSetupRunner.list().map((item) => item.modelId));
  for (const modelId of setupDownloads.extras) if (!running.has(modelId)) setupDownloads.extras.delete(modelId);
  setupDownloads.finished.clear();
  setupDownloads.open.clear();
  setupDownloads.states.clear();
  setupDownloads.announced.clear();
  setupDownloads.isPaused = false;
  setupDownloads.startingAttempt = null;
}

/** Looks at the free space, for the line under the total and for the check before a download. */
async function refreshSetupSpace() {
  const space = await window.electronAPI.getFreeDiskSpace?.().catch(() => null);
  setupDownloads.freeBytes = space?.availableBytes >= 0 ? space.availableBytes : null;
  renderOnboardingWizardIfOpen();
}

/** "48 GB free on this computer", or '' while the space is not known. */
function describeSetupSpace() {
  return setupDownloads.freeBytes === null ? '' : `${window.formatters.formatBytes(setupDownloads.freeBytes)} free on this computer`;
}

/** Reads the state of the engines that are not read yet. TinyASR tells nobody by itself. */
function refreshSetupModelStates() {
  void refreshTinyAsrEngineStatus().then(() => renderOnboardingWizardIfOpen());
  if (parakeetEngineStatus === null) void refreshTranscriptionEngineStatus();
  if (qwenEngineStatus === null) void refreshQwen3AsrEngineStatus({ includeStorage: false });
}

/** The models of the list, what each language needs and the others a person can add. */
function describeSetupDownloads() {
  const settings = getLanguagePreferences();
  const context = getLanguageContext();
  const used = window.languageChoiceHelpers.listUsedModels(settings, context);
  const needed = new Set(used.map((entry) => entry.modelId));
  const build = { isStoreBuild: context.isStoreBuild === true };
  const others = [...new Set(window.languageChoiceHelpers.getChosenLanguages(settings, context)
    .flatMap((code) => window.languageModelHelpers.listLanguageModels(code, build).map((model) => model.modelId)))]
    .filter((modelId) => !needed.has(modelId));
  const rows = new Map([...needed, ...others, ...setupDownloads.extras].map((id) => [id, getModelRow(id)]));
  // A download goes on when its language is taken out again, so its model stays in the list until it has ended.
  const queued = modelSetupRunner.list().map((item) => item.modelId).filter(window.languageModelHelpers.getModelName);
  for (const id of queued) if (!rows.has(id)) rows.set(id, getModelRow(id));
  const models = window.onboardingDownloadsHelpers.listSetupModels({
    used, extras: [...[...setupDownloads.extras].filter((id) => others.includes(id)), ...queued], rows, finished: setupDownloads.finished,
  });
  const optional = others.map((id) => rows.get(id)).filter((row) => !row.installed && !row.ready && row.state === 'not-installed');
  return { used, models, optional };
}

/** A download was started here once. After a restart that says that the rest waits. */
function isSetupDownloadPaused() {
  return setupDownloads.isPaused || loadSettings().onboardingDownloadStarted === true;
}

/** All that was asked for is here: a model that is added later was never paused. */
function forgetSetupDownloadStart() {
  const isLeft = window.onboardingDownloadsHelpers.listRemaining(describeSetupDownloads().models).length > 0;
  if (!isLeft && loadSettings().onboardingDownloadStarted === true) saveSettings({ onboardingDownloadStarted: false });
}

// ---- Where Parakeet v3 runs ----

/** The choice of processor or NVIDIA card, or null where this computer has no choice. A chosen NVIDIA card stays. */
function describeSetupRunsOn(ctx) {
  const adapters = listParakeetAdapters();
  if (!adapters) return null;
  const chosen = adapters.options.find((item) => item.adapterId === adapters.chosenId) || adapters.options[0];
  const canUse = window.onboardingWizardHelpers.isParakeetCudaEligible(ctx);
  return canUse || chosen.device === 'cuda' ? { ...adapters, chosenId: chosen.adapterId, device: chosen.device } : null;
}

/** Where Parakeet v3 runs, in words, or '' where that is no question: on a Mac, or before the first answer. */
function describeSetupDevice() {
  const adapters = listParakeetAdapters();
  const device = (adapters?.options.find((item) => item.adapterId === adapters.chosenId) || adapters?.options[0])?.device;
  return { cpu: 'Processor', cuda: 'NVIDIA graphics card' }[device] || '';
}

// ---- Drawing ----

function createSetupDisclosure(key, label, name, children) {
  const details = createLanguageElement('details', 'setup-details');
  details.open = setupDownloads.open.has(key);
  details.addEventListener('toggle', () => {
    if (details.open) setupDownloads.open.add(key);
    else setupDownloads.open.delete(key);
  });
  const summary = createLanguageElement('summary');
  summary.dataset.focusKey = key;
  summary.setAttribute('aria-label', name ? `${label}, ${name}` : label);
  summary.append(createDisclosureChevron() || '', createLanguageElement('span', '', label));
  const body = createLanguageElement('div', 'setup-details-body');
  body.append(...children);
  details.append(summary, body);
  return details;
}

/** The choice of processor or NVIDIA card, first in the details of the download that it belongs to. */
function createRunsOnField(runsOn, row) {
  const label = createLanguageElement('label', 'setup-detail-row');
  const select = createLanguageElement('select', 'device-select');
  select.dataset.focusKey = `runs-on-select:${row.modelId}`;
  for (const item of runsOn.options) {
    const option = createLanguageElement('option', '', item.device === 'cpu' ? 'Processor' : 'NVIDIA graphics card');
    option.value = item.adapterId;
    select.append(option);
  }
  select.value = runsOn.chosenId;
  select.disabled = row.state === 'waiting' || row.state === 'downloading';
  select.addEventListener('change', () => chooseParakeetAdapter(select.value, runsOn.options));
  label.append(createLanguageElement('strong', '', `Run ${row.name} on`), select);
  return label;
}

/** What main says about the download of a model, or null. */
function getSetupModelFacts(row) {
  const status = { [ENGINE_PARAKEET]: parakeetEngineStatus, [ENGINE_QWEN3_ASR]: qwenEngineStatus }[row.engine]
    ?? (row.engine === ENGINE_TINYASR ? tinyAsrEngineStatus : null);
  const own = row.engine === ENGINE_PARAKEET ? status : status?.models?.find((model) => model.id === row.modelId);
  return own?.downloadFacts || own?.modelFacts || null;
}

/**
 * Behind one line: where the model runs, and the source, version and licence of the download. After a failure its
 * technical text stands first, as "Details".
 */
function createSetupDetails(row, title, { runsOn = null, device = '' } = {}) {
  const lines = [
    createErrorDetails(row.details),
    runsOn && createRunsOnField(runsOn, row),
    ...buildDownloadDetailNodes(getSetupModelFacts(row), { name: row.name }),
  ].filter(Boolean);
  const label = row.details ? 'Error and download details' : ['Download details', device].filter(Boolean).join(' · ');
  return lines.length ? createSetupDisclosure(`details:${row.modelId}`, label, title, lines) : null;
}

/** The state beside a model. Nothing is in use while the set-up runs, so a model that is there is "Installed". */
function describeSetupMark(row) {
  const mark = describeModelMark(row, true);
  return row.state === 'installed' ? { ...mark, text: 'Installed' } : mark;
}

/** What a download is for: the languages that need it, or the name of a model that none of them needs yet. */
const listSetupNames = ({ row, languages }) => (languages.length ? languages.map((code) => window.languageModelHelpers.getLanguageName(code)) : [row.name]);

const describeSetupTitle = (model) => new Intl.ListFormat('en', { type: 'conjunction' }).format(listSetupNames(model));

function createSetupModel({ modelId, row, languages, sizeText }, { runsOn, device }) {
  const title = describeSetupTitle({ row, languages });
  const item = createLanguageElement('li', 'setup-model');
  item.dataset.modelId = modelId;
  item.dataset.focusKey = `model:${modelId}`;
  item.tabIndex = -1;
  const mark = describeSetupMark(row);
  item.setAttribute('aria-label', `${title}, ${mark.text}`);

  const head = createLanguageElement('div', 'setup-model-head');
  const badge = createLanguageElement('span', `language-mark is-${mark.tone}`);
  badge.append(createMarkIcon(mark.icon), createLanguageElement('span', '', mark.text));
  // The total and the button below say that it is still to be downloaded.
  badge.hidden = row.state === 'not-installed' && !row.isPaused;
  head.append(createLanguageElement('span', 'setup-model-name', title), badge, createLanguageElement('span', 'setup-model-size', sizeText));
  item.append(head);
  if (title !== row.name) item.append(createLanguageElement('p', 'setup-model-product', row.name));
  // The reason in Settings names the larger model; here its name is on no card beside this one.
  const reason = modelId === window.languageModelHelpers.QWEN3_ASR_DEFAULT_MODEL_ID
    ? 'Smaller download and uses less memory.' : window.languageModelHelpers.getModelReason(modelId);
  item.append(createLanguageElement('p', 'setup-model-reason', reason));
  // What runs, was paused or failed has its line under the total.
  if (row.text && !row.isPaused && !['checking', 'waiting', 'downloading', 'failed'].includes(row.state)) {
    // This page has no "Repair" button: the download below does it.
    const text = row.state === 'needs-repair' ? 'Speech files are missing or damaged. Downloading repairs them.'
      : (row.state === 'unknown' ? `${row.text} Select Re-check.` : row.text);
    item.append(createLanguageElement('p', 'language-status-line is-warning', text));
  }
  if (row.note) item.append(createLanguageElement('p', 'language-status-line is-warning', row.note));
  const isParakeet = row.engine === ENGINE_PARAKEET;
  const details = createSetupDetails(row, title, { runsOn: isParakeet && !row.installed ? runsOn : null, device: isParakeet ? device : '' });
  if (details) item.append(details);
  if (row.state === 'unknown') {
    const again = createLanguageButton('Re-check', 'btn btn-small btn-secondary', `recheck:${modelId}`, () => void recheckModel(row.engine));
    again.setAttribute('aria-label', `Re-check, ${title}`);
    item.append(again);
  }
  return item;
}

function createSetupOtherModels(optional) {
  const choices = optional.map((row) => {
    const label = createLanguageElement('label', 'language-choice');
    const box = createLanguageElement('input');
    box.type = 'checkbox';
    box.checked = setupDownloads.extras.has(row.modelId);
    box.dataset.focusKey = `extra:${row.modelId}`;
    box.addEventListener('change', () => {
      if (box.checked) setupDownloads.extras.add(row.modelId);
      else setupDownloads.extras.delete(row.modelId);
      renderOnboardingWizard();
    });
    label.append(box, createLanguageElement('span', '', [row.name, row.sizeText].filter(Boolean).join(' · ')));
    const choice = createLanguageElement('div', 'setup-other');
    choice.append(...[label, createLanguageElement('p', '', window.languageModelHelpers.getModelReason(row.modelId)), createSetupDetails(row, row.name)].filter(Boolean));
    return choice;
  });
  return createSetupDisclosure('others', 'Other transcription models', '', choices);
}

/** The one line of a download that runs: nothing here moves or counts, so nobody thinks they have to wait. */
const SETUP_BACKGROUND_TEXT = 'You can carry on. This downloads in the background.';

/** Writes a line of the set-up and hides it when it is empty. A live region is written only when it says something else. */
function setSetupLine(id, text) {
  const line = document.getElementById(id);
  if (line.textContent !== text) line.textContent = text;
  line.hidden = !text;
}

/** Says each change of a model's state once, not each percent. */
function announceSetupStates(models) {
  const news = [];
  for (const model of models) {
    const { row } = model;
    const known = setupDownloads.states.get(row.modelId);
    if (known && known !== row.state && row.state !== 'checking') news.push(`${describeSetupTitle(model)}: ${describeSetupMark(row).text}.`);
    setupDownloads.states.set(row.modelId, row.state);
  }
  const output = document.getElementById('onboarding-download-announcer');
  if (news.length && output) output.textContent = news.join(' ');
}

/** The check of the NVIDIA card, only when a chosen language has a model that can use it. */
function renderSetupCardCheck(ctx, used) {
  const box = document.getElementById('onboarding-cuda-box');
  const needsCard = used.some(({ engine }) => engine === ENGINE_PARAKEET || engine === ENGINE_QWEN3_ASR);
  box.hidden = !(needsCard && window.onboardingWizardHelpers.shouldShowOnboardingCudaStep(ctx));
  if (!box.hidden) renderOnboardingCudaStep(ctx);
}

/** Draws the step and answers what the buttons below it offer. */
function renderSetupDownloads(ctx) {
  const helpers = window.onboardingDownloadsHelpers;
  const view = describeSetupDownloads();
  const { optional, used } = view;
  const listed = view.models.map((model) => ({ ...model, facts: getSetupModelFacts(model.row) }));
  // A file that two models share is downloaded once, so only the first of them shows its bytes.
  const counted = helpers.countDownloads(listed);
  const models = listed.map((model, index) => ({
    ...model, sizeText: (counted[index] && window.downloadFactsHelpers.formatDownloadSize(counted[index])) || model.row.sizeText,
  }));
  const isBusy = models.some(({ row }) => helpers.RUNNING.includes(row.state));
  const place = { runsOn: describeSetupRunsOn(ctx), device: describeSetupDevice() };
  announceSetupStates(models);

  const list = document.getElementById('onboarding-download-list');
  const signature = JSON.stringify([
    models.map(({ row, languages, sizeText }) => [row.modelId, row.state, row.mark, sizeText, row.note, row.details, row.installed, languages,
      row.state === 'downloading' ? '' : row.text]),
    place, isBusy, optional.map((row) => [row.modelId, row.sizeText, setupDownloads.extras.has(row.modelId)]),
    [parakeetEngineStatus?.downloadFacts, qwenEngineStatus?.status, tinyAsrEngineStatus?.status],
  ]);
  if (list.dataset.signature !== signature) {
    list.dataset.signature = signature;
    list.replaceChildren(...models.map((model) => createSetupModel(model, place)));
    const others = document.getElementById('onboarding-download-others');
    others.replaceChildren(...(!isBusy && optional.length ? [createSetupOtherModels(optional)] : []));
    others.hidden = others.children.length === 0;
  }
  list.hidden = models.length === 0;
  document.getElementById('onboarding-download-none').hidden = models.length > 0;

  const total = helpers.sumDownload(models);
  document.getElementById('onboarding-download-total').hidden = total === 0;
  document.getElementById('onboarding-download-total-size').textContent = window.downloadFactsHelpers.formatDownloadSize(total) || '';
  document.getElementById('onboarding-download-free').textContent = describeSetupSpace();
  // A running download is one still line; the top bar shows how far it is.
  setSetupLine('onboarding-download-progress-text', models.some(({ row }) => row.isStopping) ? 'Stopping…' : (isBusy ? SETUP_BACKGROUND_TEXT : ''));
  setSetupLine('onboarding-download-failed', models.filter(({ row }) => row.state === 'failed')
    .map((model) => helpers.describeSetupFailure(describeSetupTitle(model), model.row)).join('\n'));
  renderSetupCardCheck(ctx, used);

  const shortage = describeMissingSpace(models);
  setSetupLine('onboarding-download-shortage', shortage);
  const buttons = helpers.describeButtons({ models, shortage, isPaused: isSetupDownloadPaused() });
  const paused = models.filter(({ row }) => row.amountText);
  const amount = paused.map((model) => (models.length > 1 ? `${describeSetupTitle(model)}: ` : '') + model.row.amountText).join(' · ');
  const pauseText = helpers.describePause({ ...buttons, shortage, wasPaused: setupDownloads.isPaused });
  setSetupLine('onboarding-download-paused', [pauseText, pauseText && amount].filter(Boolean).join(' '));
  return buttons;
}

// ---- What a person does ----

/** Why all that is still to arrive does not fit, or ''. A free space that cannot be read stops nothing. */
function describeMissingSpace(models) {
  const { describeSetupShortage, listRemaining, neededBytes } = window.onboardingDownloadsHelpers;
  return describeSetupShortage(neededBytes(listRemaining(models)), setupDownloads.freeBytes);
}

const listSetupWithFacts = () => describeSetupDownloads().models.map((model) => ({ ...model, facts: getSetupModelFacts(model.row) }));
const getSetupWantedIds = (models) => window.onboardingDownloadsHelpers.listWanted(models).map(({ row }) => row.modelId).sort().join('\n');

/** The button under the list, and the one of the last step: "Check again" only looks at the space, the others download. */
async function pressSetupDownload(event) {
  // The second half of a double click would press the button that the first one brought.
  if (event.detail > 1) return;
  const models = listSetupWithFacts();
  const noSpace = models.filter(({ row }) => row.state === 'no-space');
  if (!describeMissingSpace(models) && !noSpace.length) {
    await startSetupDownloads();
    return;
  }
  const startStep = onboardingWizardSteps[onboardingWizardStepIndex]?.id;
  const wantedIds = getSetupWantedIds(models);
  await refreshSetupSpace();
  if (!onboardingWizardOpen || onboardingWizardSteps[onboardingWizardStepIndex]?.id !== startStep) return;
  const currentModels = listSetupWithFacts();
  if (getSetupWantedIds(currentModels) !== wantedIds) return;
  const shortage = describeMissingSpace(currentModels);
  if (!shortage) for (const { row } of noSpace) clearModelSetupFailure(row.modelId);
  const output = document.getElementById('onboarding-download-announcer');
  output.textContent = '';
  output.textContent = shortage || 'There is enough free space now.';
  renderOnboardingWizardIfOpen();
}

/** Downloads everything in the list that is missing. A failure does not stop the others. */
async function startSetupDownloads() {
  const startStep = onboardingWizardSteps[onboardingWizardStepIndex]?.id;
  const listed = listSetupWithFacts();
  const wantedIds = getSetupWantedIds(listed);
  if (setupDownloads.startingAttempt
      && setupDownloads.startingAttempt.step === startStep
      && setupDownloads.startingAttempt.wantedIds === wantedIds) {
    return;
  }
  const attempt = { step: startStep, wantedIds };
  setupDownloads.startingAttempt = attempt;
  try {
    await refreshSetupSpace();
    if (setupDownloads.startingAttempt !== attempt
        || !onboardingWizardOpen
        || onboardingWizardSteps[onboardingWizardStepIndex]?.id !== startStep) {
      return;
    }
    const currentListed = listSetupWithFacts();
    const currentWanted = window.onboardingDownloadsHelpers.listWanted(currentListed);
    const currentWantedIds = currentWanted.map(({ row }) => row.modelId).sort().join('\n');
    if (describeMissingSpace(currentListed) || currentWanted.length === 0 || currentWantedIds !== wantedIds) return;
    setupDownloads.isPaused = false;
    // The shown choice is the one that is used, so that an NVIDIA card is never replaced by the processor in silence.
    const runsOn = describeSetupRunsOn(getOnboardingHardwareContext());
    if (runsOn && currentWanted.some(({ row }) => row.engine === ENGINE_PARAKEET)) {
      persistTranscriptionEnginePreferences({ parakeet: { adapterId: runsOn.chosenId, device: runsOn.device } });
    }
    if (onboardingWizardMode === 'first-launch') saveSettings({ onboardingDownloadStarted: true });
    ensureParakeetSetupProgressListener();
    for (const { row } of currentWanted) {
      const operation = row.state === 'needs-repair' || row.actions.some((item) => item.id === 'repair') ? 'repair' : 'install';
      clearModelSetupFailure(row.modelId);
      void modelSetupRunner.add({ engine: row.engine, modelId: row.modelId, operation }).then(({ state }) => {
        if (state === 'done') {
          setupDownloads.finished.add(row.modelId);
          forgetSetupDownloadStart();
        }
        renderOnboardingWizardIfOpen();
        // What arrived has taken its room.
        void refreshSetupSpace();
      });
    }
  } finally {
    if (setupDownloads.startingAttempt === attempt) {
      setupDownloads.startingAttempt = null;
      renderOnboardingWizardIfOpen();
    }
  }
}

/** Stops the downloads. What is downloaded stays, and "Resume" goes on from there. */
async function pauseSetupDownloads() {
  setupDownloads.isPaused = true;
  const running = describeSetupDownloads().models
    .filter(({ row }) => window.onboardingDownloadsHelpers.RUNNING.includes(row.state) && !row.isStopping);
  // The waiting ones first, so that none of them starts when the running one stops.
  for (const { row } of [...running].reverse()) await stopModelSetup(row.modelId);
  renderOnboardingWizardIfOpen();
}
