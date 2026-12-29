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
  // The language list is built from HTML text, which the fake page does not read. It has its own tests.
  const loaded = loadRendererPage({ missing: ['onboarding-language-picker'], ...options, electronAPI: api });
  // The parts of index.html that the pages look for inside another element.
  for (const engine of ['parakeet', 'qwen']) {
    const card = loaded.document.createElement('div');
    card.className = 'onboarding-engine-card';
    const trigger = loaded.byId(`onboarding-${engine}-trigger`);
    for (const name of ['language-coverage', 'language-recommendation']) {
      const part = loaded.document.createElement('span');
      part.className = name;
      trigger.append(part);
    }
    card.append(trigger);
  }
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
  first.byId('onboarding-wizard-next-btn').click();
  first.byId('onboarding-wizard-next-btn').click();
  first.byId('onboarding-wizard-next-btn').click();
  first.byId('onboarding-wizard-back-btn').click();
  // The app ends here. Parakeet was set up meanwhile, which alone would mean an existing user.
  const second = await restart(first);
  assert.deepEqual([second.opened, second.step()], [true, 'settings']);
  assert.equal(second.byId('onboarding-wizard-count').textContent, 'Step 3 of 5', 'the transcription step stays');
  assert.equal(second.document.activeElement.id, 'onboarding-wizard-step-title');
  assert.equal(second.byId('onboarding-wizard-back-btn').hidden, false);
  assert.deepEqual(second.changes(), []);
  assert.equal((await restart(second, { meetings: [{ id: 'one' }] })).opened, false, 'a recording was made since');

  for (const button of ['skip', 'close']) {
    const open = await restart(first);
    open.byId(`onboarding-wizard-${button}-btn`).click();
    assert.equal((await restart(open)).opened, false, button);
  }
});

test('"Run setup again" leaves no step behind', async () => {
  const { page } = openPage();
  page.openOnboardingWizard({ mode: 'rerun' });
  page.goToOnboardingStep(2);
  assert.equal('onboardingOpenStep' in page.loadSettings(), false);
});

const RUNNING = { active: true, terminal: false, cancelling: false, percent: 40, message: 'Downloading…' };

test('going through all steps and closing starts no download and cancels none', async () => {
  // With a download under way the setup does not open by itself.
  for (const [state, download, launch] of [['nothing runs', null], ['a download runs', RUNNING], ['it is the first launch', null, true]]) {
    for (const button of ['close', 'skip', 'finish']) {
      const view = openPage();
      const { page, run, set, byId, changes } = view;
      set({ parakeetEngineStatus: { status: 'not-installed', supported: true }, ...(download ? { parakeetEngineOperation: 'install' } : {}) });
      if (download) run('aiAddonDownloadState').summary = { ...download };
      if (launch) await openFirstLaunch(view);
      else page.openOnboardingWizard({ mode: 'rerun' });
      assert.equal(run('onboardingWizardMode'), launch ? 'first-launch' : 'rerun');
      const steps = run('onboardingWizardSteps.map((step) => step.id)');
      assert.ok(['languages', 'transcription', 'settings', 'addons', 'finish'].every((id) => steps.includes(id)), String(steps));
      for (let index = 0; index < steps.length; index += 1) {
        assert.equal(run('onboardingWizardStepIndex'), index);
        page.renderOnboardingWizard();
        await settle();
        byId('onboarding-wizard-next-btn').click();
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
  const { page, byId, changes } = openPage();
  page.openOnboardingWizard({ mode: 'rerun' });
  byId('onboarding-diarization-setup-btn').click();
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
  const audioRow = () => byId('onboarding-finish-summary-list').children.map((row) => row.textContent).find((text) => text.startsWith('Audio'));
  page.openOnboardingWizard({ mode: 'rerun' });
  page.goToOnboardingStep(run('onboardingWizardSteps.length') - 1);
  assert.equal(audioRow(), 'AudioHeadset · Mic and desktop audioReady');
  main.value = '';
  page.renderOnboardingWizard();
  assert.equal(audioRow(), 'AudioChoose a microphone on the Record page.Not chosen');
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

test('a Qwen3-ASR status that could not be read offers another check in the setup, not a download', async () => {
  let broken = true;
  const ready = { ok: true, engine: 'qwen3-asr', status: 'not-installed', supported: true, models: [] };
  const { page, run, byId, changes } = openPage({ electronAPI: {
    getTranscriptionEngineStatus: async (request) => { if (request?.engine === 'qwen3-asr' && broken) throw new Error('no answer'); return ready; },
  } });
  run("transcriptionEnginePreferences.activeEngine = 'qwen3-asr'");
  page.openOnboardingWizard({ mode: 'rerun' });
  await settle();
  page.goToOnboardingStep(run("onboardingWizardSteps.findIndex((step) => step.id === 'transcription')"));
  const button = byId('onboarding-qwen-setup-btn');
  const parts = () => [button.textContent, button.hidden, byId('onboarding-qwen-badge').textContent, byId('onboarding-qwen-error').textContent, byId('onboarding-qwen-download-summary').hidden];
  assert.deepEqual(parts(), ['Check again', false, 'Could not check', 'AvaNevis could not check Qwen3-ASR. Try again. If it still fails, restart AvaNevis.', true]);
  page.goToOnboardingStep(run('onboardingWizardSteps.length') - 1);
  assert.match(byId('onboarding-finish-summary-list').textContent, /Transcription \(Qwen3-ASR 0\.6B\)Check Qwen3-ASR in Settings > Transcription\. You can still record audio\.Not checked/);

  page.goToOnboardingStep(run("onboardingWizardSteps.findIndex((step) => step.id === 'transcription')"));
  button.click();
  await settle();
  assert.deepEqual(parts().slice(0, 1), ['Check again']);
  broken = false;
  button.click();
  await settle();
  assert.deepEqual([parts()[0], parts()[3]], ['Set up Qwen3-ASR', '']);
  assert.deepEqual(changes(), []);
});

/** "Run setup again" on its last step, with Qwen3-ASR as the engine in use. */
async function openLastStep({ parakeet, models = [], modelId = 'qwen3-asr-0.6b', qwen = {} }) {
  const view = openPage();
  const status = { ok: true, engine: 'qwen3-asr', status: 'not-installed', supported: true, models, ...qwen };
  view.set({ parakeetEngineStatus: parakeet, qwenEngineStatus: status });
  view.page.persistTranscriptionEnginePreferences({ activeEngine: 'qwen3-asr', qwen3Asr: { modelId } });
  view.page.openOnboardingWizard({ mode: 'rerun' });
  // The person looked at the Parakeet card, which stores nothing.
  view.page.goToOnboardingStep(view.run("onboardingWizardSteps.findIndex((step) => step.id === 'transcription')"));
  view.page.toggleOnboardingEngineCard('parakeet');
  view.page.goToOnboardingStep(view.run('onboardingWizardSteps.length') - 1);
  const list = view.byId('onboarding-finish-summary-list');
  // The fake page finds rows only inside the element that is asked.
  const find = view.document.querySelector;
  view.document.querySelector = (selector) => (selector.startsWith('#onboarding-finish-summary-list ')
    ? list.querySelector(selector.split(' ').at(-1)) : find(selector));
  const row = () => list.children.find((item) => item.dataset.finishItem === 'transcription');
  return {
    ...view, row, button: () => row().querySelector('button'), text: () => row().textContent,
    engine: () => view.page.loadSettings().activeEngine, step: () => view.run('onboardingWizardSteps[onboardingWizardStepIndex].id'),
  };
}
const qwenModel = (size, ready) => ({ id: `qwen3-asr-${size}`, modelId: `qwen3-asr-${size}`, installed: ready, ready, status: ready ? 'ready' : 'not-installed' });

test('the last step names the missing Qwen3-ASR model in use, and only its button changes to a ready Parakeet', async () => {
  for (const models of [[qwenModel('0.6b', false), qwenModel('1.7b', false)], [qwenModel('0.6b', false), qwenModel('1.7b', true)]]) {
    const view = await openLastStep({ parakeet: READY, models });
    assert.equal(view.text(), 'Transcription (Qwen3-ASR 0.6B)Set up this model in Settings > Transcription to transcribe new recordings.Use Parakeet v3Not set up');
    assert.equal(view.engine(), 'qwen3-asr');
    const before = view.button();
    view.page.renderOnboardingWizard();
    assert.equal(view.button() === before, true, 'the focus can stay on the button');

    before.click();
    assert.equal(view.engine(), 'parakeet');
    assert.match(view.text(), /^Transcription \(Parakeet v3.*New recordings are transcribed on this device\.Ready$/);
    assert.equal(view.button(), null);
    assert.equal(view.document.activeElement === view.row(), true, 'the changed row is read out');
    assert.deepEqual(view.changes(), []);
  }
});

test('without a ready Parakeet the button opens its card and stores nothing', async () => {
  const view = await openLastStep({ parakeet: NOT_INSTALLED });
  assert.equal(view.button().textContent, 'Set up Parakeet v3');
  view.button().click();
  assert.deepEqual([view.step(), view.run('onboardingExpandedEngineId'), view.engine()], ['transcription', 'parakeet', 'qwen3-asr']);
  assert.deepEqual(view.changes(), []);
});

test('the last step offers no change of the engine while Qwen3-ASR works or its state is not known', async () => {
  const ready = await openLastStep({ parakeet: NOT_INSTALLED, models: [qwenModel('0.6b', true)], qwen: { status: 'ready' } });
  assert.equal(ready.button(), null);
  const unknown = await openLastStep({ parakeet: READY, qwen: { status: 'unknown' } });
  assert.equal(unknown.button(), null);
  assert.match(unknown.text(), /Qwen3-ASR.*Not checked$/);
  const broken = await openLastStep({
    parakeet: READY, models: [{ ...qwenModel('0.6b', false), installed: true, status: 'repair-required' }, qwenModel('1.7b', true)],
  });
  assert.match(broken.text(), /^Transcription \(Qwen3-ASR 0\.6B\)Repair Qwen3-ASR.*Use Parakeet v3Repair needed$/);
  const none = await openLastStep({ parakeet: { status: 'unsupported' } });
  assert.equal(none.button(), null, 'nothing to change to');
});

test('the last step stays with the model in use while a Qwen3-ASR model is set up or failed, and during the CUDA upgrade', async () => {
  const redraw = (view, state) => { view.set(state); view.page.renderOnboardingWizard(); return view.text(); };
  const modelInUse = async () => openLastStep({ parakeet: READY, models: [qwenModel('0.6b', true), qwenModel('1.7b', false)], modelId: 'qwen3-asr-1.7b' });

  const own = await modelInUse();
  assert.equal(redraw(own, { qwenEngineOperation: 'install', qwenEngineOperationModelId: 'qwen3-asr-1.7b' }),
    'Transcription (Qwen3-ASR 1.7B)Ready after setup finishes.Setting up');

  const models = [qwenModel('0.6b', false), qwenModel('1.7b', false)];
  const other = await openLastStep({ parakeet: READY, models });
  assert.match(redraw(other, { qwenEngineOperation: 'install', qwenEngineOperationModelId: 'qwen3-asr-1.7b' }),
    /^Transcription \(Qwen3-ASR 0\.6B\)Set up this model.*recordings\.Not set up$/);
  assert.match(redraw(other, {
    qwenEngineOperation: null, qwenEngineOperationModelId: '', qwenEngineOperationError: 'No space', qwenEngineOperationErrorModelId: 'qwen3-asr-1.7b',
  }), /^Transcription \(Qwen3-ASR 0\.6B\)Set up this model.*Not set up$/);
  assert.match(redraw(other, { qwenEngineOperationErrorModelId: 'qwen3-asr-0.6b' }), /Setup failed$/);

  const upgrade = await openLastStep({ parakeet: READY, models });
  upgrade.run('cudaMigrationUiState.busy = true');
  upgrade.page.renderOnboardingWizard();
  assert.equal(upgrade.button(), null, 'the button would do nothing now');
});

test('the last step says why the model in use cannot run, not that another one needs a repair', async () => {
  const view = await openLastStep({
    parakeet: READY, modelId: 'qwen3-asr-1.7b',
    models: [
      { ...qwenModel('0.6b', false), installed: true, status: 'repair-required' },
      { ...qwenModel('1.7b', false), fit: { status: 'needs_more_memory', hardBlocked: true } },
    ],
  });
  assert.match(view.text(), /^Transcription \(Qwen3-ASR 1\.7B\).*memory.*Not set up$/i);
});

test('a first setup that goes on keeps the card of Qwen3-ASR when that is the engine in use', async () => {
  const view = openPage();
  view.set({ parakeetEngineStatus: NOT_INSTALLED, qwenEngineStatus: { ok: true, engine: 'qwen3-asr', status: 'ready', supported: true, models: [qwenModel('0.6b', true)] } });
  view.page.persistTranscriptionEnginePreferences({ activeEngine: 'qwen3-asr', qwen3Asr: { modelId: 'qwen3-asr-0.6b' } });
  view.page.openOnboardingWizard({ mode: 'first-launch', openStep: 'transcription' });
  assert.equal(view.run('onboardingSelectedEngineId'), 'qwen3-asr');
});
