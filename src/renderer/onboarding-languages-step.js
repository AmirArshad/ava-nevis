// Step 1 of the first set-up: the languages a person records, and the usual one. They are stored when the step is left
// forward, so the later steps and a restart read the settings only.

/** What is ticked now. `isEdited` says that a person changed it, not the computer's language. */
let setupLanguageDraft = null;

function listSetupLanguageCodes() {
  return window.languageModelHelpers.listOfferedLanguages(getLanguageContext());
}

function beginSetupLanguages() {
  const settings = normalizeSettingsPreferences(loadSettings());
  const prefs = getLanguagePreferences();
  const context = getLanguageContext();
  const draft = {
    codes: window.languageChoiceHelpers.getChosenLanguages(settings, context),
    usual: window.languageChoiceHelpers.getUsualLanguage(prefs, context),
    query: '',
    isEdited: false,
  };
  setupLanguageDraft = draft;
  const search = document.getElementById('onboarding-language-search');
  if (search) search.value = '';
  if (settings.recordingLanguages) return;
  window.electronAPI.getSystemInfo().catch(() => null).then((info) => {
    if (draft !== setupLanguageDraft || draft.isEdited || !onboardingWizardOpen || draft.query) return;
    const code = window.recordingLanguageHelpers.getComputerRecordingLanguage({
      systemLanguages: info?.systemLanguages, pageLocale: navigator.language,
    });
    if (!code || !listSetupLanguageCodes().includes(code)) return;
    draft.codes = [code];
    draft.usual = code;
    renderOnboardingWizardIfOpen();
  });
}

function changeSetupLanguages(codes) {
  const draft = setupLanguageDraft;
  draft.codes = window.languageModelHelpers.sortLanguages(codes);
  if (!draft.codes.includes(draft.usual)) draft.usual = draft.codes[0] || '';
  draft.isEdited = true;
  renderOnboardingWizard();
}

function createSetupLanguageRow(code, isChosen) {
  const label = createLanguageElement('label', `setup-language${isChosen ? ' is-chosen' : ''}`);
  const box = createLanguageElement('input');
  box.type = 'checkbox';
  box.value = code;
  box.checked = isChosen;
  box.dataset.focusKey = `language:${code}`;
  box.addEventListener('change', () => {
    changeSetupLanguages(box.checked ? [...setupLanguageDraft.codes, code] : setupLanguageDraft.codes.filter((item) => item !== code));
  });
  const copy = createLanguageElement('span', 'setup-language-copy');
  const head = createLanguageElement('span', 'setup-language-head');
  head.append(createLanguageElement('span', 'setup-language-name', window.languageModelHelpers.getLanguageName(code)));
  if (isChosen && setupLanguageDraft.usual === code && setupLanguageDraft.codes.length > 1) {
    head.append(createLanguageElement('span', 'language-tag', 'Preferred'));
  }
  copy.append(head);
  if (window.languageModelHelpers.isWeakLanguage(code)) {
    copy.append(createLanguageElement('span', 'setup-language-weak', 'Accuracy may be lower for this language.'));
  }
  label.append(box, copy);
  return label;
}

/** The list, the chosen ones on top. It is drawn anew only when it says something else, so the focus and the scroll stay. */
function renderSetupLanguages() {
  const draft = setupLanguageDraft;
  const list = document.getElementById('onboarding-language-list');
  if (!draft || !list) return;
  const models = window.languageModelHelpers;
  const query = draft.query.trim().toLowerCase();
  const offered = listSetupLanguageCodes();
  const chosen = offered.filter((code) => draft.codes.includes(code));
  const shown = [...chosen, ...offered.filter((code) => !chosen.includes(code))]
    .filter((code) => models.getLanguageSearchNames(code).some((name) => name.toLowerCase().includes(query)));
  const key = JSON.stringify([shown, chosen, draft.usual]);
  if (list.dataset.key !== key) {
    list.dataset.key = key;
    list.replaceChildren(...shown.map((code) => createSetupLanguageRow(code, chosen.includes(code))));
  }
  list.hidden = shown.length === 0;
  document.getElementById('onboarding-language-empty').textContent = shown.length ? '' : 'No languages found.';
  document.getElementById('onboarding-language-count').textContent = `${chosen.length} selected`;
  const field = document.getElementById('onboarding-usual-field');
  field.hidden = chosen.length < 2;
  const select = document.getElementById('onboarding-usual-language');
  fillLanguageGroups(select, [{ label: '', options: chosen.map((code) => ({ value: code, label: models.getLanguageName(code) })) }], draft.usual);
  // The same sentence as in Settings, for what "Continue" would store.
  const start = document.getElementById('onboarding-language-start');
  start.textContent = window.languagePageHelpers.describeStart(describeSetupLanguageChange().next, getLanguageContext());
  document.getElementById('onboarding-example').hidden = onboardingWizardMode === 'rerun';
}

/** What the ticked languages change: `change` for the models, `usual` for the usual one, and the preferences after both. */
function describeSetupLanguageChange() {
  const draft = setupLanguageDraft;
  const choices = window.languageChoiceHelpers;
  const prefs = getLanguagePreferences();
  const context = getLanguageContext();
  const change = choices.setChosenLanguages(prefs, draft.codes, context);
  const next = { ...prefs, ...change };
  const usual = draft.usual && draft.usual !== choices.getUsualLanguage(next, context)
    ? choices.setUsualLanguage(next, draft.usual, context) : null;
  return { change, usual, next: { ...next, ...usual } };
}

/** Stores the languages, the usual one and what follows for the models, in one step. */
function storeSetupLanguages() {
  if (!setupLanguageDraft) return false;
  const { change, usual } = describeSetupLanguageChange();
  if (change || usual) saveLanguageChange({ ...change, ...usual });
  return Boolean(change);
}

function setupOnboardingLanguageControls() {
  const search = document.getElementById('onboarding-language-search');
  search?.addEventListener('input', () => {
    if (!setupLanguageDraft) return;
    setupLanguageDraft.query = search.value;
    renderSetupLanguages();
  });
  const select = document.getElementById('onboarding-usual-language');
  select?.addEventListener('change', () => {
    if (!setupLanguageDraft) return;
    setupLanguageDraft.usual = select.value;
    setupLanguageDraft.isEdited = true;
    renderOnboardingWizard();
  });
}
