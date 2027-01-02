// Settings shows one area at a time: the links, the ways into an area from elsewhere, and the signs on the links.
// Every other area stays in the page and goes on with its work; it is only hidden.

/**
 * `latest` counts the jumps, so that an older one that still waits gives way. `isLoaded`: the cards are drawn.
 * `isScrolled`: the person has scrolled since the last jump.
 */
const settingsJump = { latest: 0, isLoaded: false, isScrolled: false, marked: null };

function listSettingsAreas() {
  return [...document.querySelectorAll('#settings-tab .settings-area')];
}

function listSettingsLinks() {
  return [...document.querySelectorAll('.settings-subnav a[href^="#"]')];
}

const getLinkedAreaId = (link) => link.getAttribute('href').slice(1);

/** Shows one area and hides the others. It stays the chosen one until the app is closed. Returns whether it changed. */
function showSettingsArea(area) {
  if (!area) return false;
  const isNew = Boolean(area.hidden);
  for (const other of listSettingsAreas()) other.hidden = other !== area;
  for (const link of listSettingsLinks()) {
    if (getLinkedAreaId(link) === area.id) {
      link.setAttribute('aria-current', 'true');
      link.scrollIntoView({ block: 'nearest' });
    } else link.removeAttribute('aria-current');
  }
  if (isNew && area.parentElement) area.parentElement.scrollTop = 0;
  return isNew;
}

/** The heading of a place, which takes the focus when the place has no control of its own for it. */
function getSettingsHeading(place) {
  const heading = place.querySelector('h3, h4') || place;
  if (!heading.hasAttribute('tabindex')) heading.setAttribute('tabindex', '-1');
  return heading;
}

/** The outline of a place that a jump led to. `:focus-visible` would leave it out after a click. */
function markJumpTarget(target) {
  settingsJump.marked?.classList.remove('is-jump-target');
  target.classList.add('is-jump-target');
  settingsJump.marked = target;
}

function isInSettingsView(target) {
  const box = target.getBoundingClientRect();
  return ['.settings-section', '.settings-content'].every((selector) => {
    const view = target.closest(selector)?.getBoundingClientRect();
    return !view || (box.top >= view.top && box.bottom <= view.bottom);
  });
}

/** Brings the start of the place to the top, or the target when that would leave it out of sight. */
function scrollToSettingsPlace(place, target, behavior) {
  const reach = target.getBoundingClientRect().bottom - place.getBoundingClientRect().top;
  const height = target.closest('.settings-content')?.clientHeight ?? Infinity;
  if (reach <= height) place.scrollIntoView({ block: 'start', behavior });
  else target.scrollIntoView({ block: 'center', behavior });
}

function unfoldAround(target) {
  for (let fold = target.closest('details'); fold; fold = fold.parentElement?.closest('details')) fold.open = true;
}

/**
 * Opens Settings at a place: shows its area, opens what is folded around it, scrolls there and gives it the focus with
 * an outline. `prepare` draws what the place needs. `findControl` names a control of the place for the focus: one that
 * starts or repairs, never one that cancels or removes. Without one the heading takes it.
 */
function openSettingsAtPlace(place, { prepare = () => {}, findControl = () => null } = {}) {
  settingsJump.latest += 1;
  settingsJump.isScrolled = false;
  const jump = settingsJump.latest;
  activateTab('settings');
  if (!place) return;
  const isNewArea = showSettingsArea(place.closest('.settings-area'));
  const land = (scroll) => {
    prepare();
    const target = findControl() || getSettingsHeading(place);
    unfoldAround(target);
    scroll(target);
    markJumpTarget(target);
    target.focus({ preventScroll: true });
    return target;
  };
  // The first opening jumps: a smooth scroll stops short when the cards above are drawn meanwhile. In another area
  // there is nothing to scroll past.
  const isSmooth = settingsJump.isLoaded && !isNewArea;
  const firstTarget = land((target) => scrollToSettingsPlace(place, target, isSmooth ? getPreferredScrollBehavior() : 'auto'));
  if (settingsJump.isLoaded || !initSettingsTab.promise) return;
  // The first opening draws the cards late. That can move the place, and remove the control that has the focus.
  initSettingsTab.promise.then(() => {
    settingsJump.isLoaded = true;
    const active = document.activeElement;
    // A control that was drawn again can leave its focus to the card around it, which the Tab key does not reach.
    const isLost = !firstTarget.isConnected && active?.tabIndex < 0;
    const isFocusFree = !active || active === document.body || active === firstTarget || isLost;
    if (jump !== settingsJump.latest || !isFocusFree || !document.getElementById('settings-tab').classList.contains('active')) return;
    land((target) => { if (!settingsJump.isScrolled && !isInSettingsView(target)) scrollToSettingsPlace(place, target, 'auto'); });
  }, () => {});
}

// --- The ways in -------------------------------------------------------------------------------------------

function openSettingsAtAiAddons() {
  openSettingsAtPlace(document.getElementById('ai-addons-settings'));
}

function openSettingsAtGpu() {
  openSettingsAtPlace(document.getElementById('gpu-settings'));
}

function openSettingsAtDiarizationAddon() {
  openSettingsAtPlace(document.getElementById('diarization-addon-card') || document.getElementById('ai-addons-settings'), {
    findControl: () => {
      const setupBtn = document.getElementById('setup-diarization-btn');
      return setupBtn && !setupBtn.hidden && !setupBtn.disabled ? setupBtn : null;
    },
  });
}

// The one button that repairs the add-on. With several models to download there is no main button, so the user
// chooses from the card.
function getSummaryAddonControl(card) {
  const setupBtn = document.getElementById('setup-summary-btn');
  if (setupBtn && !setupBtn.hidden && !setupBtn.disabled) {
    return setupBtn;
  }
  if (usableSummaryModels().length > 0) {
    return null;
  }
  const repairButtons = card.querySelectorAll('[data-library-section="installed"] .btn-primary, [data-library-section="needs-attention"] .btn-primary');
  return [...repairButtons].find((button) => !button.disabled) || null;
}

function openSettingsAtSummaryAddon() {
  const card = document.getElementById('summary-addon-card');
  if (!card || card.hidden) {
    openSettingsAtAiAddons();
    return;
  }
  openSettingsAtPlace(card, { findControl: () => getSummaryAddonControl(card) });
}

/** The button on the languages page that repairs a model of the engine, when it can be used. */
function getTranscriptionRepairButton(engine) {
  const buttons = queryLanguagePage('button');
  return buttons.find((button) => button.dataset.action === 'repair' && !button.disabled
    && window.languageModelHelpers.getModelEngine(button.dataset.modelId) === (engine || ENGINE_PARAKEET)) || null;
}

/**
 * Settings > Transcription. `engine`, and `modelId` when a message knows it, opens the line of a language with that
 * model; without one the person chooses, so nothing is opened or picked.
 */
function openSettingsAtTranscription({ focusRepair = false, engine = '', modelId = '' } = {}) {
  let shownKey = '';
  openSettingsAtPlace(document.getElementById('transcription-settings'), {
    prepare: () => { if (engine) shownKey = showEngineOnLanguagePage(engine, modelId); },
    findControl: () => (focusRepair && getTranscriptionRepairButton(engine)) || (shownKey ? findLanguagePageElement(shownKey) : null),
  });
}

/** Back to a control of Settings that the person used before. */
function returnToSettingsControl(control) {
  openSettingsAtPlace(control, { findControl: () => control });
}

// --- The signs on the links ---------------------------------------------------------------------------------

function needsAiAddonRepair() {
  const broken = ['error', 'needsRepair'];
  const { features, summaryLibrary: library } = aiAddonStatusSnapshot || {};
  if (broken.includes(features?.diarization?.status)) return true;
  if (!library) return broken.includes(features?.summary?.status);
  return (library.models || []).some(isSummaryModelBroken);
}

function needsTranscriptionRepair() {
  if (!transcriptionEnginePreferences) return false;
  return window.languagePageHelpers.listAllModels(getLanguageContext()).some((modelId) => getModelRow(modelId).state === 'needs-repair');
}

/** What each area has to tell, from every job, whichever area is open. */
function readSettingsLinkFacts() {
  const facts = {
    'transcription-settings': { needsRepair: needsTranscriptionRepair() },
    'ai-addons-settings': { needsRepair: needsAiAddonRepair() },
  };
  const helpers = window.downloadsIndicatorHelpers;
  // The list shows the steps of an upgrade as one download, and so do the links.
  const { items } = helpers.buildDownloadsIndicatorView(downloadsIndicatorState);
  for (const [areaId, area] of Object.entries(facts)) {
    const own = items.filter((item) => window.settingsAreasHelpers.getDownloadArea(item.settingsTarget) === areaId);
    const running = own.filter((item) => !item.isError).map((item) => downloadsIndicatorState.entries[item.id]);
    area.hasFailure = own.some((item) => item.isError);
    area.isLoading = running.length > 0;
    area.percent = helpers.computeOverallPercent(running);
  }
  facts['updates-settings'] = { isLoading: updateUiState?.status === 'downloading', percent: updateUiState?.progress?.percent ?? null };
  return facts;
}

function renderSettingsLinkSigns() {
  const links = listSettingsLinks();
  if (!links.length) return;
  const facts = readSettingsLinkFacts();
  for (const link of links) {
    const { warning, progress, spoken } = window.settingsAreasHelpers.describeLinkSigns(facts[getLinkedAreaId(link)]);
    const signature = [warning, progress].join('|');
    if ((link.dataset.signs || '|') === signature) continue;
    link.dataset.signs = signature;
    link.querySelectorAll('.settings-link-signs, .sr-only').forEach((old) => old.remove());
    if (!spoken) continue;
    const signs = document.createElement('span');
    signs.className = 'settings-link-signs';
    signs.setAttribute('aria-hidden', 'true');
    if (warning) signs.append(createMarkIcon('warning'));
    if (progress) signs.append(progress);
    const words = document.createElement('span');
    words.className = 'sr-only';
    words.textContent = `, ${spoken}`;
    link.append(signs, words);
  }
}

// --- Set-up ------------------------------------------------------------------------------------------------

function setupSettingsAreas() {
  for (const link of listSettingsLinks()) {
    link.addEventListener('click', (event) => {
      event.preventDefault();
      const area = document.getElementById(getLinkedAreaId(link));
      if (!area) return;
      settingsJump.latest += 1;
      activateTab('settings');
      showSettingsArea(area);
      getSettingsHeading(area).focus({ preventScroll: true });
    });
  }
  const content = document.querySelector('.settings-content');
  // A person who scrolls away is not taken back when the cards are drawn.
  content?.addEventListener('wheel', () => { settingsJump.isScrolled = true; }, { passive: true });
  content?.addEventListener('focusout', (event) => {
    // Another window in front takes the focus only for a while.
    if (document.hasFocus()) event.target.classList.remove('is-jump-target');
  });
  renderSettingsLinkSigns();
}
