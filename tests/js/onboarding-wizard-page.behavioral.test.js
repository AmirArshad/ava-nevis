'use strict';

/** The whole first-run setup on the real page scripts: what it asks main for, and where the keyboard goes. */

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadRendererPage, settle } = require('./renderer-page-helpers');

/** Every function of main that sets up, stops, repairs or removes something. */
const CHANGES_SOMETHING = /^(setup|cancel|validate|remove|repair|install|download|start|migrate|recheck|clear)/;

function openPage({ electronAPI = {}, ...options } = {}) {
  const asked = [];
  const answers = { getSystemInfo: async () => ({}), ...electronAPI };
  // Any other function answers with nothing, so a call that nobody expected is listed too.
  const api = new Proxy(answers, {
    get: (target, name) => (typeof name === 'string'
      ? (...args) => { asked.push(name); return target[name] ? target[name](...args) : (name.startsWith('on') ? () => {} : Promise.resolve(null)); }
      : target[name]),
  });
  const loaded = loadRendererPage({ ...options, electronAPI: api });
  loaded.document.createElement('div').append(loaded.byId('onboarding-summary-model-picker'));
  loaded.page.setupOnboardingWizardControls();
  return { ...loaded, changes: () => asked.filter((name) => CHANGES_SOMETHING.test(name)) };
}

/** The app starts on the Record page. Returns whether the first-run setup opened by itself. */
async function startApp({ page, document, byId, run, set }, { meetings = [] } = {}) {
  byId('onboarding-wizard-modal').classList.add('hidden');
  run('recordModeMenu.hidden = true');
  byId('record-tab').classList.add('active');
  document.querySelector('.tab-pane.active').id = 'record-tab';
  set({ recordingState: 'idle', meetings, recoveryPromptOpen: false });
  return page.openOnboardingWizardAfterDeviceCheck({ attempts: 0 });
}

/** A new user, whose first-run setup opens by itself. */
async function openFirstLaunch(view) {
  assert.deepEqual(Object.keys(view.page.loadSettings()).filter((name) => name.startsWith('onboarding')), [], 'a fresh profile');
  assert.equal(await startApp(view), true);
}

const NOT_INSTALLED = { status: 'not-installed', supported: true };
const READY = { status: 'ready', installed: true, supported: true };

test('a first setup that was cut off opens at its step at the next start, and closing it is final', async () => {
  const restart = async (from, options) => {
    const view = openPage();
    view.set({ parakeetEngineStatus: READY });
    view.page.saveSettings(from.page.loadSettings());
    return { ...view, opened: await startApp(view, options), step: () => view.run('onboardingWizardSteps[onboardingWizardStepIndex]?.id') };
  };
  const first = openPage();
  first.set({ parakeetEngineStatus: NOT_INSTALLED });
  await openFirstLaunch(first);
  first.page.goToOnboardingStep(1);
  first.page.goToOnboardingStep(3);
  first.byId('onboarding-wizard-back-btn').click();
  // The app ends here. Parakeet was set up meanwhile, which alone would mean an existing user.
  const second = await restart(first);
  assert.deepEqual([second.opened, second.step()], [true, 'settings']);
  assert.equal(second.byId('onboarding-wizard-count').textContent, 'Step 3 of 5');
  assert.equal(second.document.activeElement.id, 'onboarding-wizard-step-title');
  assert.equal(second.byId('onboarding-wizard-back-btn').hidden, false);
  assert.deepEqual(second.changes(), []);
  assert.equal((await restart(second, { meetings: [{ id: 'one' }] })).opened, false, 'a recording was made since');

  const open = await restart(first);
  open.byId('onboarding-wizard-skip-btn').click();
  assert.equal((await restart(open)).opened, false, 'Set up later');
});

test('"Run setup again" leaves no step behind', async () => {
  const { page } = openPage();
  page.openOnboardingWizard({ mode: 'rerun' });
  page.goToOnboardingStep(2);
  assert.equal('onboardingOpenStep' in page.loadSettings(), false);
});

test('"Run setup again" that is left without Finish keeps a first setup that was put off', () => {
  for (const button of ['skip', 'finish']) {
    const { page, byId, run } = openPage();
    page.saveSettings({ onboardingCompleted: true, onboardingOpenStep: 'downloads', onboardingDownloadStarted: true });
    page.openOnboardingWizard({ mode: 'rerun' });
    page.goToOnboardingStep(button === 'finish' ? run('onboardingWizardSteps.length') - 1 : 2);
    byId(`onboarding-wizard-${button}-btn`).click();
    const { onboardingOpenStep, onboardingDownloadStarted } = page.loadSettings();
    assert.deepEqual([onboardingOpenStep, onboardingDownloadStarted], button === 'skip' ? ['downloads', true] : ['', false], button);
  }
});

const RUNNING = { active: true, terminal: false, cancelling: false, percent: 40, message: 'Downloading…' };

test('going through all steps and closing starts no download and cancels none', async () => {
  // With a download under way the setup does not open by itself.
  for (const [state, download, launch] of [['nothing runs', null], ['a download runs', RUNNING], ['it is the first launch', null, true]]) {
    for (const button of ['skip', 'finish']) {
      const view = openPage();
      const { page, run, set, byId, changes } = view;
      set({ parakeetEngineStatus: { status: 'not-installed', supported: true }, ...(download ? { parakeetEngineOperation: 'install' } : {}) });
      if (download) run('aiAddonDownloadState').summary = { ...download };
      if (launch) await openFirstLaunch(view);
      else page.openOnboardingWizard({ mode: 'rerun' });
      assert.equal(run('onboardingWizardMode'), launch ? 'first-launch' : 'rerun');
      const steps = run('onboardingWizardSteps.map((step) => step.id)');
      assert.deepEqual([...steps], ['languages', 'downloads', 'settings', 'addons', 'finish']);
      for (let index = 0; index < steps.length; index += 1) {
        assert.equal(run('onboardingWizardStepIndex'), index);
        page.renderOnboardingWizard();
        await settle();
        page.goToOnboardingStep(index + 1);
      }
      let stopped = 0;
      page.stopMicPreflight = async () => { stopped += 1; };
      byId(`onboarding-wizard-${button}-btn`).click();
      await settle();
      assert.equal(run('onboardingWizardOpen'), false);
      assert.equal(stopped, 1, 'the microphone test ends');
      assert.equal(page.loadSettings().onboardingCompleted, true);
      assert.deepEqual(changes(), [], `${button} while ${state}`);
    }
  }
});

test('the set-up button does ask main, so the list above would show it', async () => {
  const { page, byId, changes, run } = openPage();
  page.openOnboardingWizard({ mode: 'rerun' });
  page.goToOnboardingStep(3);
  run('onboardingAddonPicks.diarization = true');
  page.renderOnboardingAddonsStep = () => ({});
  page.getOnboardingAddonsView = () => ({ diarization: { showSetupButton: true }, summary: {} });
  byId('onboarding-download-btn').click();
  await settle();
  assert.ok(changes().includes('setupDiarization'), String(changes()));
});

test('Tab leaves out what is in a closed drawer, hidden or not shown', () => {
  const { page, document } = openPage({ globals: { getComputedStyle: (el) => ({ display: el.style.display || 'block', getPropertyValue: () => '' }) } });
  const modal = document.createElement('div');
  const button = (parent, id) => { const el = document.createElement('button'); el.id = id; parent.append(el); return el; };
  const box = (parent = modal) => { const el = document.createElement('div'); parent.append(el); return el; };
  button(modal, 'first');
  const open = box();
  button(open, 'in-open-drawer');
  const closed = box();
  closed.inert = true;
  button(box(closed), 'in-closed-drawer');
  const marked = box();
  marked.setAttribute('inert', '');
  button(marked, 'in-marked-drawer');
  const hidden = box();
  hidden.hidden = true;
  button(hidden, 'in-hidden-part');
  const hiddenByClass = box();
  hiddenByClass.classList.add('hidden');
  button(hiddenByClass, 'in-part-hidden-by-class');
  button(modal, 'not-displayed').style.display = 'none';
  // The fake page does not know :not(). The wizard has no content element here, so the window itself is searched.
  modal.querySelectorAll = (selector) => {
    if (!selector.startsWith('button')) return [];
    const all = (el) => el.children.flatMap((child) => (child.tagName === 'BUTTON' ? [child] : all(child)));
    return all(modal);
  };
  assert.deepEqual([...page.getOnboardingModalFocusableElements(modal)].map((el) => el.id), ['first', 'in-open-drawer']);
});

/** A `select` as the browser has it, as far as the wizard reads it. */
function makeSelect(select, devices) {
  Object.defineProperty(select, 'options', { get: () => select.children });
  Object.defineProperty(select, 'selectedIndex', { get: () => select.children.findIndex((option) => option.value === select.value) });
  return (names, value) => {
    select.replaceChildren(...names.map(([id, text]) => {
      const option = select.ownerPage.createElement('option');
      option.value = id;
      option.textContent = text;
      option.dataset.deviceName = text;
      return option;
    }));
    select.value = value;
  };
}

test('the microphone list keeps its entries until the devices change, and follows the choice of the Record page', () => {
  const { page, document, byId, run } = openPage();
  const [main, own] = [byId('mic-select'), byId('onboarding-mic-select')];
  main.ownerPage = document;
  const show = makeSelect(main);
  show([['', 'Select microphone…'], ['0', 'Desk mic']], '0');
  page.syncOnboardingAudioDevices();
  const before = [...own.children];
  assert.deepEqual(before.map((option) => [option.value, option.textContent, option.dataset.deviceName]),
    [['', 'Select microphone…', 'Select microphone…'], ['0', 'Desk mic', 'Desk mic']]);

  main.value = '';
  page.syncOnboardingAudioDevices();
  page.syncOnboardingAudioDevices();
  assert.ok(own.children.length === 2 && own.children.every((option, index) => option === before[index]), 'the same entries');
  assert.equal(own.value, '');

  // On Linux an ID is text.
  show([['', 'Select microphone…'], ['pulse-source:usb.analog-stereo', 'USB mic']], 'pulse-source:usb.analog-stereo');
  page.syncOnboardingAudioDevices();
  assert.deepEqual([own.children[1].value, own.value], ['pulse-source:usb.analog-stereo', 'pulse-source:usb.analog-stereo']);

  show([['', 'Select microphone…'], ['0', 'Headset']], '0');
  page.syncOnboardingAudioDevices();
  assert.deepEqual([own.children[1].textContent, own.value], ['Headset', '0']);

  // The last step reads the same list.
  const audioRow = () => byId('onboarding-finish-audio').textContent;
  page.openOnboardingWizard({ mode: 'rerun' });
  page.goToOnboardingStep(run('onboardingWizardSteps.length') - 1);
  assert.equal(audioRow(), 'Headset and desktop audio');
  main.value = '';
  page.renderOnboardingWizard();
  assert.equal(audioRow(), 'No microphone chosen. Choose one on the Record page.');
});

test('devices that are found while the last step is open appear in it', () => {
  const { page, byId, run } = openPage();
  let renders = 0;
  page.openOnboardingWizard({ mode: 'rerun' });
  page.goToOnboardingStep(run('onboardingWizardSteps.length') - 1);
  page.renderOnboardingWizard = () => { renders += 1; };
  Object.defineProperty(byId('mic-select'), 'options', { get: () => [] });
  page.populateSelect = () => {};
  page.showDeviceLists({ inputs: [], loopbacks: [], defaults: {} }, 'mme');
  assert.equal(renders, 1);
});

/** Step 2 for these languages on a computer without any model. A set-up runs until `ends` is called for its engine. */
async function openDownloadsStep(languages, electronAPI = {}) {
  const ends = {};
  const cancels = [];
  const model = (id) => ({ id, ready: false, installed: false, status: 'not-installed', downloadFacts: { totalBytes: 38e6, parts: [] } });
  const statuses = {
    parakeet: { ok: true, ...NOT_INSTALLED, downloadFacts: { totalBytes: 669e6, parts: [] } },
    tinyasr: { ok: true, status: 'ready', supported: true, models: ['tinyasr-fa', 'tinyasr-he'].map(model) },
    'qwen3-asr': { ok: true, status: 'ready', supported: true, models: ['qwen3-asr-0.6b', 'qwen3-asr-1.7b'].map(model) },
  };
  const view = openPage({
    electronAPI: {
      getTranscriptionEngineStatus: async ({ engine }) => statuses[engine] || statuses.parakeet,
      setupTranscriptionEngine: ({ engine = 'parakeet' }) => new Promise((resolve) => { ends[engine] = resolve; }),
      cancelTranscriptionEngineSetup: async ({ engine = 'parakeet' }) => { cancels.push(engine); return { ok: true }; },
      getActiveDownloadsState: async () => ({ items: [] }),
      getFreeDiskSpace: async () => ({ availableBytes: 1e12 }),
      ...electronAPI,
    },
  });
  const { page, byId, run } = view;
  page.loadTranscriptionPreferences();
  page.saveSettings({ recordingLanguages: languages, usualLanguage: languages[0], languageModels: {} });
  page.openOnboardingWizard({ mode: 'rerun' });
  const wait = async () => { for (let i = 0; i < 5; i += 1) await settle(); };
  await wait();
  await page.refreshTranscriptionEngineStatus();
  await page.refreshQwen3AsrEngineStatus();
  page.goToOnboardingStep(1);
  await wait();
  const shown = (id) => { const button = byId(`onboarding-${id}`); return button.hidden ? '' : button.textContent; };
  return {
    ...view, ends, cancels, wait,
    models: () => [...run('describeSetupDownloads().models.map(({ modelId }) => modelId)')],
    buttons: () => ['download-btn', 'download-pause-btn'].map(shown),
    says: () => byId('onboarding-download-progress-text').textContent,
    still: () => [byId('onboarding-download-progress-text').textContent, byId('onboarding-download-progress-amount').textContent, byId('onboarding-download-progress-track').hidden],
  };
}

test('a model that was added on step 2 stays when a person looks at step 1 again, until the languages change', async () => {
  const view = await openDownloadsStep(['fa']);
  view.run("setupDownloads.extras.add('qwen3-asr-0.6b')");
  assert.deepEqual(view.models(), ['tinyasr-fa', 'qwen3-asr-0.6b']);
  view.page.goToOnboardingStep(0);
  view.page.goToOnboardingStep(1);
  assert.deepEqual(view.models(), ['tinyasr-fa', 'qwen3-asr-0.6b']);
  view.page.goToOnboardingStep(0);
  view.page.changeSetupLanguages(['fa', 'he']);
  view.page.goToOnboardingStep(1);
  assert.deepEqual(view.models(), ['tinyasr-he', 'tinyasr-fa']);
});

const STILL = 'You can carry on. This downloads in the background.';

test('a screen reader hears the start and the failure of a download, and no percent', async () => {
  const view = await openDownloadsStep(['fa']);
  const heard = () => view.byId('onboarding-download-announcer').textContent;
  view.byId('onboarding-download-btn').click();
  await view.wait();
  const progress = { engine: 'tinyasr', modelId: 'tinyasr-fa', operationId: 'op', operation: 'install', phase: 'downloading', totalBytes: 100, cancellable: true };
  view.page.handleParakeetSetupProgress({ ...progress, downloadedBytes: 10 });
  assert.match(heard(), /^Persian: Download/);
  const started = heard();
  view.page.handleParakeetSetupProgress({ ...progress, downloadedBytes: 90 });
  assert.equal(heard(), started);
  view.page.handleParakeetSetupProgress({ ...progress, phase: 'error' });
  view.ends.tinyasr({ ok: false, code: 'AI_ADDON_DOWNLOAD_FAILED', message: 'No network.' });
  await view.wait();
  assert.equal(heard(), 'Persian: Download failed.');
  assert.notEqual(view.says(), STILL);
});

test('an add-on that downloads is the same still line, and its end is said once', async () => {
  const view = await openDownloadsStep(['fa']);
  const draw = (visible, extra = {}) => view.run(`(() => {
    const view = { statusBadge: 'Ready', progress: { visible: ${visible}, percent: 40, text: 'Downloading 40%', ...${JSON.stringify(extra)} } };
    renderSetupAddonProgress('summary', view.progress);
    announceSetupAddonEnd('summary', 'Summaries & Chat', view);
  })()`);
  draw(true);
  assert.equal(view.byId('onboarding-summary-progress-text').textContent, STILL);
  assert.equal(view.byId('onboarding-summary-progress-track').hidden, true);
  draw(true, { isStopping: true });
  assert.equal(view.byId('onboarding-summary-progress-text').textContent, 'Stopping…');
  draw(false);
  assert.equal(view.byId('onboarding-download-announcer').textContent, 'Summaries & Chat: Ready.');
  assert.equal(view.byId('onboarding-summary-progress').hidden, true);
});

test('after "Pause" the step says that the download is stopping, and offers no other until it has ended', async () => {
  for (const [languages, engine, code] of [[['fa', 'en'], 'parakeet', 'PARAKEET_SETUP_CANCELLED'], [['fa', 'he'], 'tinyasr', 'AI_ADDON_SETUP_CANCELLED']]) {
    const view = await openDownloadsStep(languages);
    view.byId('onboarding-download-btn').click();
    await view.wait();
    const modelId = view.run('modelSetupRunner.list()[0].modelId');
    const progress = { engine, ...(engine === 'tinyasr' ? { modelId } : {}), operationId: 'op', operation: 'install', phase: 'downloading', downloadedBytes: 43, totalBytes: 100, cancellable: true };
    view.page.handleParakeetSetupProgress(progress);
    assert.deepEqual(view.buttons(), ['', 'Pause'], engine);
    assert.deepEqual(view.still(), [STILL, '', true], 'one still line, no bar and no numbers');
    view.page.handleParakeetSetupProgress({ ...progress, downloadedBytes: 80 });
    assert.deepEqual(view.still(), [STILL, '', true]);
    view.byId('onboarding-download-pause-btn').click();
    await view.wait();
    view.page.handleParakeetSetupProgress(progress);
    assert.deepEqual(view.still(), ['Stopping…', '', true]);
    assert.deepEqual(view.buttons(), ['', 'Stopping…'], engine);
    assert.equal(view.byId('onboarding-download-pause-btn').getAttribute('aria-disabled'), 'true');
    view.byId('onboarding-download-pause-btn').click();
    await view.wait();
    assert.deepEqual(view.cancels, [engine], 'it is asked once');
    view.page.handleParakeetSetupProgress({ ...progress, phase: 'cancelled' });
    view.ends[engine]({ ok: false, code, message: 'Stopped.' });
    await view.wait();
    assert.deepEqual(view.buttons(), ['Resume', ''], engine);
    assert.notEqual(view.says(), STILL, 'a paused download no longer says that it goes on');
  }
});

test('a "Pause" that main could not be asked for says so, and the download is shown again', async () => {
  const view = await openDownloadsStep(['fa'], {
    cancelTranscriptionEngineSetup: async () => { throw new Error('no answer'); },
    getActiveDownloadsState: async () => ({ items: [{ id: 'tinyasr:tinyasr-fa', source: 'tinyasr', engine: 'tinyasr', modelId: 'tinyasr-fa', operationId: 'op', operation: 'install', phase: 'downloading', status: 'active', downloadedBytes: 43, totalBytes: 100, cancellable: true }] }),
  });
  view.byId('onboarding-download-btn').click();
  await view.wait();
  view.page.handleParakeetSetupProgress({ engine: 'tinyasr', modelId: 'tinyasr-fa', operationId: 'op', operation: 'install', phase: 'downloading', downloadedBytes: 43, totalBytes: 100, cancellable: true });
  view.byId('onboarding-download-pause-btn').click();
  await view.wait();
  assert.match(view.byId('app-toast').textContent, /The setup could not be cancelled and goes on\. Try again\./);
  assert.deepEqual([view.says(), view.buttons()], [STILL, ['', 'Pause']]);
});
