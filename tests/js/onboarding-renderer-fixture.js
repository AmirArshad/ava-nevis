'use strict';

// Drives the first set-up of the real page in a hidden window: --part=first is steps 1 and 2, --part=again step 2 once
// more, --part=rest steps 3 to 5 and --part=running what is left while it downloads.
// --pictures=<dir> also saves a picture of each state.

const { app, BrowserWindow } = require('electron');
const fs = require('fs');
const path = require('path');

const part = process.argv.find((arg) => arg.startsWith('--part='))?.slice('--part='.length);
const pictures = process.argv.find((arg) => arg.startsWith('--pictures='))?.slice('--pictures='.length);

app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, width: 1100, height: 860, useContentSize: true, webPreferences: { offscreen: Boolean(pictures), contextIsolation: false, sandbox: false, preload: path.join(__dirname, 'onboarding-renderer-preload.js') } });
  const result = { errors: [] };
  win.webContents.on('console-message', (event) => { if (/Uncaught|Unhandled/.test(event.message)) result.errors.push(event.message); });
  const wait = (ms = 80) => new Promise((resolve) => { setTimeout(resolve, ms); });
  const js = (code) => win.webContents.executeJavaScript(code, true);
  const key = async (keyCode, modifiers = []) => {
    for (const type of keyCode === 'Enter' || keyCode === 'Space' ? ['keyDown', 'char', 'keyUp'] : ['keyDown', 'keyUp']) {
      win.webContents.sendInputEvent({ type, keyCode: keyCode === 'Enter' && type === 'char' ? '\r' : keyCode, modifiers });
    }
    await wait();
  };
  /** The name a screen reader would say first for the focused control. */
  const focus = () => js(`(() => { const el = document.activeElement; if (el === document.body) return 'body';
    return el.getAttribute('aria-label') || el.labels?.[0]?.textContent.trim() || el.textContent.trim(); })()`);
  const tabTo = async (name) => {
    for (let i = 0; i < 80; i += 1) {
      await key('Tab');
      if (await focus() === name) return true;
    }
    return false;
  };
  const until = async (code) => {
    for (let i = 0; i < 100; i += 1) {
      if (await js(code)) return true;
      await wait(50);
    }
    result.errors.push(`never true: ${code}`);
    return false;
  };
  const text = (id) => js(`(() => { const el = document.getElementById('${id}'); return el && !el.hidden && el.offsetParent !== null ? el.innerText.trim() : ''; })()`);
  const click = (id) => js(`document.getElementById('${id}').click()`);
  const settings = () => js(`JSON.parse(localStorage.getItem('avanevis-settings') || '{}')`);
  const setups = () => js('window.electronAPI.fake.setups()');
  /** What is on the step now: the models, the buttons and the lines. */
  const step = () => js(`(() => {
    const shown = (el) => el && !el.hidden && el.getClientRects().length > 0;
    const panel = [...document.querySelectorAll('.onboarding-step-panel')].find((item) => !item.hidden);
    return {
      id: panel.dataset.onboardingStep,
      title: document.getElementById('onboarding-wizard-step-title').textContent,
      count: document.getElementById('onboarding-wizard-count').textContent,
      buttons: [...document.querySelectorAll('.onboarding-wizard-footer button')].filter(shown).map((b) => b.textContent.trim()),
      models: [...panel.querySelectorAll('.setup-model')].map((item) => item.getAttribute('aria-label')),
      // The choice of a card, and what the closed details say about it.
      runsOn: [...panel.querySelectorAll('.setup-model')].filter((item) => item.querySelector('select')).map((item) => item.querySelector('summary').textContent),
      cardCheck: shown(document.getElementById('onboarding-cuda-box')),
      total: shown(document.getElementById('onboarding-download-total')) ? document.getElementById('onboarding-download-total-size').textContent : '',
    };
  })()`);
  const picture = async (name) => {
    if (!pictures) return;
    await wait(250);
    fs.writeFileSync(path.join(pictures, `${name}.png`), (await win.webContents.capturePage()).toPNG());
  };
  /** A new run of the app. Without `keep` it is a new user with nothing installed. */
  const start = async (scenario, { keep = false } = {}) => {
    if (!keep) await js('sessionStorage.clear()').catch(() => {});
    await js(`sessionStorage.setItem('scenario', ${JSON.stringify(JSON.stringify(scenario))})`);
    await new Promise((resolve) => { win.webContents.once('did-finish-load', resolve); win.webContents.reload(); });
    await js(`document.getElementById('loading-screen')?.remove()`);
  };
  /** The line about a pause at several sizes: whether it is in sight and how far it moves the buttons in their row. */
  const pausePlaces = async (name = 'running') => {
    const found = {};
    win.webContents.debugger.attach('1.3');
    for (const [size, width, zoom] of [['1280', 1280, 1], ['800', 800, 1], ['800-text-150', 800, 1.5]]) {
      await win.webContents.debugger.sendCommand('Emulation.setDeviceMetricsOverride', { width: Math.round(width / zoom), height: Math.round(860 / zoom), deviceScaleFactor: zoom, mobile: false });
      await wait(300);
      found[size] = await js(`(() => {
        const line = document.getElementById('onboarding-download-paused');
        const body = document.querySelector('.onboarding-wizard-body');
        const place = () => {
          const footer = document.querySelector('.onboarding-wizard-footer').getBoundingClientRect();
          return [...document.querySelectorAll('.onboarding-wizard-footer button')].filter((b) => b.getClientRects().length).map((b) => { const r = b.getBoundingClientRect(); return [r.left, r.top - footer.top]; });
        };
        const withLine = place();
        const box = line.getBoundingClientRect();
        const seen = box.height > 0 && box.bottom <= body.getBoundingClientRect().bottom + 1;
        line.hidden = true;
        const without = place();
        line.hidden = false;
        return { moved: Math.max(...withLine.map(([x, y], i) => Math.max(Math.abs(x - without[i][0]), Math.abs(y - without[i][1])))), seen, wide: body.scrollWidth > body.clientWidth + 1 };
      })()`);
      await picture(`pause-${name}-${size}`);
    }
    await win.webContents.debugger.sendCommand('Emulation.clearDeviceMetricsOverride');
    win.webContents.debugger.detach();
    return found;
  };
  /** Narrow, and 125 % text, also with a wide font: nothing stands past the right edge of the window. */
  const widths = async (prefix) => {
    const found = {};
    win.webContents.debugger.attach('1.3');
    for (const [name, width, zoom] of [['narrow', 410, 1], ['text 125%', 1100, 1.25], ['narrow 125%', 410, 1.25]]) {
      await win.webContents.debugger.sendCommand('Emulation.setDeviceMetricsOverride', { width: Math.round(width / zoom), height: Math.round(860 / zoom), deviceScaleFactor: zoom, mobile: false });
      await wait(300);
      const past = () => js(`(() => {
        const box = document.querySelector('.onboarding-wizard-content');
        const edge = Math.min(box.getBoundingClientRect().right, document.documentElement.clientWidth) + 1;
        const body = document.querySelector('.onboarding-wizard-body');
        const past = [...box.querySelectorAll('*')].filter((el) => el.getClientRects().length && el.getBoundingClientRect().right > edge).map((el) => el.id || el.className || el.tagName);
        return body.scrollWidth > body.clientWidth + 1 ? ['scrolls sideways', ...past.slice(0, 3)] : past.slice(0, 3);
      })()`);
      found[name] = await past();
      // Some systems have a wider font than this one.
      await js(`document.body.style.letterSpacing = '0.08em'`);
      found[name].push(...(await past()).map((item) => `${item} with a wide font`));
      await js(`document.body.style.letterSpacing = ''`);
      await picture(`${prefix}-${name.replace(/[ %]+/g, '-')}`);
    }
    await win.webContents.debugger.sendCommand('Emulation.clearDeviceMetricsOverride');
    win.webContents.debugger.detach();
    return found;
  };
  /** Controls of the step that a screen reader could not name. */
  const unnamed = () => js(`[...document.querySelectorAll('#onboarding-wizard-modal button, #onboarding-wizard-modal input, #onboarding-wizard-modal select, #onboarding-wizard-modal summary')]
    .filter((el) => el.getClientRects().length && !(el.getAttribute('aria-label') || el.labels?.length || el.textContent.trim())).map((el) => el.outerHTML.slice(0, 80))`);
  /** Where the content, the main button and the words of "Set up later" end on the right. */
  const edges = () => js(`(() => {
    const right = (el) => Math.round(el.getBoundingClientRect().right * 10) / 10;
    const panel = document.querySelector('.onboarding-step-panel:not([hidden])');
    const later = document.getElementById('onboarding-wizard-skip-btn');
    const style = getComputedStyle(later);
    return {
      content: right(panel),
      button: right([...document.querySelectorAll('.onboarding-wizard-footer .btn-primary')].find((b) => !b.hidden)),
      later: Math.round((right(later) - parseFloat(style.paddingRight) - parseFloat(style.borderRightWidth)) * 10) / 10,
    };
  })()`);
  /** The language list: does it scroll sideways, and is its border drawn by a box that does not scroll? */
  const languageList = () => js(`(() => {
    const list = document.getElementById('onboarding-language-list');
    const frame = list.parentElement;
    return { sideways: list.scrollWidth - list.clientWidth, listBorder: getComputedStyle(list).borderTopWidth,
      frame: getComputedStyle(frame).borderBottomWidth, frameScrolls: frame.scrollHeight > frame.clientHeight + 1 };
  })()`);
  const openSections = (isOpen) => js(`for (const d of document.querySelectorAll('.onboarding-step-panel:not([hidden]) details')) d.open = ${isOpen}`);
  /** The add-ons step: each box with its name, whether it is ticked and whether it can be. */
  const addons = () => js(`(() => ({
    boxes: [...document.querySelectorAll('#onboarding-step-addons input[type="checkbox"]')].map((box) => [box.labels[0].textContent.trim(), box.checked, box.disabled]),
    text: document.getElementById('onboarding-step-addons').innerText,
    total: document.getElementById('onboarding-addons-total').hidden ? '' : document.getElementById('onboarding-addons-total-size').textContent,
  }))()`);
  const finishText = () => js(`(() => ({
    note: document.getElementById('onboarding-finish-note').hidden ? '' : document.getElementById('onboarding-finish-note').innerText.trim(),
    lines: ['onboarding-finish-languages', 'onboarding-finish-start', 'onboarding-finish-audio', 'onboarding-finish-transcription'].map((id) => document.getElementById(id).textContent),
  }))()`);
  const chooseMic = () => js(`(() => { const select = document.getElementById('onboarding-mic-select'); select.value = 'mic-1'; select.dispatchEvent(new Event('change')); })()`);
  const tick = (id) => js(`document.getElementById('${id}').click()`);
  const addonCalls = () => js('window.electronAPI.fake.addonCalls()');
  /** A new set-up at one of the last three steps, with English and what else is named. */
  const goTo = async (stepId, scenario = {}, codes = []) => {
    await start(scenario);
    await opened();
    await until(`document.querySelector('#onboarding-language-list input[value="en"]')?.checked`);
    if (codes.length) await choose(codes);
    await onwards();
    await click('onboarding-download-without-btn');
    await wait(250);
    for (let at = ['settings', 'addons', 'finish'].indexOf(stepId); at > 0; at -= 1) await onwards();
  };
  const opened = () => until(`!document.getElementById('onboarding-wizard-modal').classList.contains('hidden')`);
  const onwards = async () => { await click('onboarding-wizard-next-btn'); await wait(250); };
  const choose = (codes) => js(`(async () => { for (const code of ${JSON.stringify(codes)}) {
    const box = document.querySelector('#onboarding-language-list input[value="' + code + '"]');
    if (!box.checked) box.click(); await new Promise((r) => setTimeout(r, 30)); } })()`);
  const untick = (code) => js(`document.querySelector('#onboarding-language-list input[value="${code}"]').click()`);

  try {
    await win.loadFile(path.join(__dirname, '../../src/renderer/index.html'));

    if (part === 'first') {
      // Only Persian, by keyboard: the computer's language is ticked, and nothing asks about an NVIDIA card.
      await start({ systemLanguages: ['fa-IR'], gpu: true });
      await opened();
      await until(`document.querySelector('#onboarding-language-list input[value="fa"]')?.checked`);
      await wait(200);
      result.persian = { first: await step(), focus: await focus(), announced: await js(`document.getElementById('onboarding-wizard-live').textContent`) };
      await picture('1-languages-persian');
      result.persian.search = await tabTo('Search languages');
      result.persian.ticked = await tabTo('Persian');
      result.persian.onward = await tabTo('Continue');
      await key('Enter');
      await wait(300);
      result.persian.downloads = await step();
      result.persian.downloadFocus = await focus();
      result.persian.stored = await settings();
      await picture('2-downloads-persian');
      result.persian.button = await tabTo('Download');
      await key('Enter');
      await until(`document.getElementById('onboarding-download-btn').hidden`);
      await wait(200);
      result.persian.done = await step();
      result.persian.setups = await setups();
      await picture('2-downloads-done');
      for (const name of ['Continue', 'Continue', 'Continue']) { await tabTo(name); await key('Enter'); await wait(250); }
      result.persian.last = await step();
      await click('onboarding-wizard-finish-btn');
      result.persian.finished = await settings();
      // Finished: the next start asks nothing and offers no resume.
      await start({ systemLanguages: ['fa-IR'] }, { keep: true });
      await wait(600);
      result.persian.again = await js(`[document.getElementById('onboarding-wizard-modal').classList.contains('hidden'), document.getElementById('setup-resume-card').hidden]`);

      // English and Persian, with an NVIDIA card: the choice only at Parakeet.
      await start({ gpu: true });
      await opened();
      await until(`document.querySelector('#onboarding-language-list input[value="en"]')?.checked`);
      await choose(['fa']);
      result.two = { languages: await js(`[document.getElementById('onboarding-language-count').textContent, document.getElementById('onboarding-usual-field').hidden, document.getElementById('onboarding-usual-language').value]`) };
      await picture('1-languages-two');
      result.two.list = await languageList();
      result.two.listEdges = await edges();
      await js(`document.getElementById('onboarding-language-list').scrollTop = 1e6`);
      await picture('1-languages-end-of-list');
      result.two.listWidths = await widths('1-languages');
      result.two.listNarrow = [];
      win.webContents.debugger.attach('1.3');
      for (const [width, zoom] of [[410, 1], [410, 1.25]]) {
        await win.webContents.debugger.sendCommand('Emulation.setDeviceMetricsOverride', { width: Math.round(width / zoom), height: Math.round(860 / zoom), deviceScaleFactor: zoom, mobile: false });
        await wait(300);
        result.two.listNarrow.push((await languageList()).sideways);
      }
      await win.webContents.debugger.sendCommand('Emulation.clearDeviceMetricsOverride');
      win.webContents.debugger.detach();
      await js(`document.getElementById('onboarding-language-list').scrollTop = 0`);
      await js(`document.getElementById('onboarding-language-search').value = 'zzz'; document.getElementById('onboarding-language-search').dispatchEvent(new Event('input'))`);
      result.two.noMatch = await text('onboarding-language-empty');
      await picture('1-languages-no-match');
      await js(`document.getElementById('onboarding-language-search').value = ''; document.getElementById('onboarding-language-search').dispatchEvent(new Event('input'))`);
      await onwards();
      result.two.downloads = await step();
      await openSections(true);
      await wait(200);
      result.two.unnamed = await unnamed();
      await picture('2-downloads-open-sections');
      await openSections(false);
      await wait(200);
      await picture('2-downloads-two');
      result.two.edges = await edges();
      result.two.widths = await widths('2-downloads');

      // The NVIDIA card is chosen: the set-up that is asked for is the one of the card.
      await start({ gpu: true });
      await opened();
      await until(`document.querySelector('#onboarding-language-list input[value="en"]')?.checked`);
      await onwards();
      await js(`const select = document.querySelector('#onboarding-step-downloads .setup-details select'); select.value = 'cuda-1'; select.dispatchEvent(new Event('change'))`);
      await wait(300);
      result.nvidia = { step: await step() };
      await click('onboarding-download-btn');
      await wait(400);
      result.nvidia.setups = await setups();

      // A driver that is too old: the check of the card says so, and the processor is what downloads.
      await start({ gpu: true, driver: '550.00' });
      await opened();
      await until(`document.querySelector('#onboarding-language-list input[value="en"]')?.checked`);
      await onwards();
      await wait(300);
      result.oldDriver = { step: await step(), box: await text('onboarding-cuda-box') };
      // At 150% text the step is longer than the window, and the size still stands above the buttons.
      win.webContents.debugger.attach('1.3');
      await win.webContents.debugger.sendCommand('Emulation.setDeviceMetricsOverride', { width: 533, height: 573, deviceScaleFactor: 1.5, mobile: false });
      await wait(100);
      result.oldDriver.inSight = await js(`(() => {
        const body = document.querySelector('.onboarding-wizard-body');
        body.scrollTop = 0;
        const edge = (id) => document.getElementById(id).getBoundingClientRect().bottom <= body.getBoundingClientRect().bottom + 1;
        return { scrolls: body.scrollHeight > body.clientHeight + 1, total: edge('onboarding-download-total-size'), free: edge('onboarding-download-free') };
      })()`);
      await picture('2-downloads-old-driver-text-150');
      win.webContents.debugger.detach();
      await js(`document.getElementById('onboarding-cuda-box').scrollIntoView()`);
      await picture('2-downloads-old-driver');

      // Mandarin: Qwen3-ASR in the Direct build, TinyASR in the Store build.
      for (const [name, isStore] of [['mandarinDirect', false], ['mandarinStore', true]]) {
        await start({ isStore, systemLanguages: ['zh-CN'] });
        await opened();
        await until(`document.querySelector('#onboarding-language-list input[value="zh"]')?.checked`);
        await onwards();
        result[name] = await step();
        await picture(`2-downloads-${name}`);
      }

      // A Mac: no choice of a card.
      await start({ platform: 'darwin', arch: 'arm64' });
      await opened();
      await until(`document.querySelector('#onboarding-language-list input[value="en"]')?.checked`);
      await onwards();
      result.mac = await step();
      await picture('2-downloads-mac');

      // One of three downloads fails, the others arrive; Retry fetches only that one.
      await start({ fail: ['tinyasr-fa'] });
      await opened();
      await until(`document.querySelector('#onboarding-language-list input[value="en"]')?.checked`);
      await choose(['fa', 'ja']);
      await onwards();
      result.failed = { before: await step() };
      await click('onboarding-download-btn');
      await until(`document.getElementById('onboarding-download-btn').textContent === 'Try again'`);
      await wait(200);
      result.failed.after = await step();
      result.failed.line = await text('onboarding-download-failed');
      result.failed.tried = (await setups()).map((item) => item.id);
      await picture('2-downloads-failed');
      await click('onboarding-download-btn');
      await wait(400);
      result.failed.retried = (await setups()).map((item) => item.id);
      await click('onboarding-download-without-btn');
      await wait(200);
      result.failed.without = (await step()).id;

      // No network at all: each says so, and the set-up goes on.
      await start({ fail: ['parakeet-tdt-0.6b-v3', 'tinyasr-fa'] });
      await opened();
      await until(`document.querySelector('#onboarding-language-list input[value="en"]')?.checked`);
      await choose(['fa']);
      await onwards();
      await click('onboarding-download-btn');
      await until(`document.getElementById('onboarding-download-btn').textContent === 'Try again'`);
      result.offline = await step();
      await picture('2-downloads-no-network');

      // Too little space for all of them together: the numbers, and nothing is started.
      await start({ freeBytes: 8e6 });
      await opened();
      await until(`document.querySelector('#onboarding-language-list input[value="en"]')?.checked`);
      await choose(['fa']);
      await onwards();
      await click('onboarding-download-btn');
      await wait(300);
      result.space = { free: await text('onboarding-download-free'), after: await step(), line: await text('onboarding-download-shortage'), setups: await setups() };
      await picture('2-downloads-no-space');
      await click('onboarding-download-without-btn');
      await wait(200);
      result.space.without = (await step()).id;

      // Left while it downloads: it goes on, and the set-up opens where it was.
      await start({ hang: ['parakeet-tdt-0.6b-v3'] });
      await opened();
      await until(`document.querySelector('#onboarding-language-list input[value="en"]')?.checked`);
      await choose(['fa']);
      await onwards();
      await click('onboarding-download-btn');
      await wait(400);
      result.left = { running: await step(), progress: await text('onboarding-download-progress-text') };
      const described = () => js(`['onboarding-download-pause-btn', 'onboarding-download-btn'].map((id) => {
        const by = document.getElementById(id).getAttribute('aria-describedby');
        return by && document.getElementById(by).textContent;
      })`);
      result.left.before = [await text('onboarding-download-paused'), ...await described()];
      await click('onboarding-wizard-skip-btn');
      await wait(200);
      result.left.card = await js(`!document.getElementById('setup-resume-card').hidden`);
      result.left.stored = await settings();
      await picture('record-resume-card');
      result.left.resumeReached = await (async () => { await js(`document.getElementById('setup-resume-btn').focus()`); await key('Enter'); await wait(300); return step(); })();
      await click('onboarding-download-pause-btn');
      await wait(500);
      result.left.paused = { step: await step(), line: await text('onboarding-download-paused'), described: await described() };
      result.left.places = await pausePlaces('paused');
      await picture('2-downloads-paused');
      await click('onboarding-wizard-skip-btn');

      // A restart: what is left waits, and nothing starts by itself.
      await start({}, { keep: true });
      await wait(600);
      result.restart = { card: await js(`!document.getElementById('setup-resume-card').hidden`), wizard: await js(`!document.getElementById('onboarding-wizard-modal').classList.contains('hidden')`) };
      await click('setup-resume-btn');
      await wait(400);
      result.restart.step = await step();
      result.restart.line = await text('onboarding-download-paused');
      result.restart.setups = await setups();
      await picture('2-downloads-after-restart');

      // "Set up later" at once stores no language; "Run setup again" starts with the present ones and removes nothing.
      await start({ systemLanguages: ['it-IT'] });
      await opened();
      await until(`document.querySelector('#onboarding-language-list input[value="it"]')?.checked`);
      await key('Escape');
      result.later = await settings();
      await js(`saveSettings({ recordingLanguages: ['fa', 'en'], usualLanguage: 'fa', languageModels: {} }); openOnboardingWizard({ mode: 'rerun' });`);
      await wait(300);
      result.rerun = {
        ticked: await js(`[...document.querySelectorAll('#onboarding-language-list input:checked')].map((b) => b.value)`),
        usual: await js(`document.getElementById('onboarding-usual-language').value`),
      };
      await onwards();
      await js(`document.getElementById('onboarding-wizard-back-btn').click()`);
      await untick('en');
      await click('onboarding-wizard-skip-btn');
      result.rerun.stored = await settings();
      result.rerun.setups = await setups();

    } else if (part === 'again') {
      // ---- Step 2 again: what a second look found. ----

      // Two TinyASR models share a file: it is counted once. A damaged model and one that could not be checked.
      await start({ broken: ['tinyasr-fa'] });
      await opened();
      await until(`document.querySelector('#onboarding-language-list input[value="en"]')?.checked`);
      await choose(['fa', 'ja']);
      await untick('en');
      await onwards();
      result.shared = await step();
      result.shared.lines = await js(`[...document.querySelectorAll('#onboarding-download-list .language-status-line')].map((el) => el.textContent)`);
      result.shared.sizes = await js(`[...document.querySelectorAll('#onboarding-download-list .setup-model-size')].map((el) => el.textContent)`);
      await picture('2-downloads-needs-repair');
      await click('onboarding-download-btn');
      await wait(400);
      result.shared.setups = (await setups()).map((item) => [item.id, item.operation]);
      await start({ unknown: ['tinyasr'] });
      await opened();
      await until(`document.querySelector('#onboarding-language-list input[value="en"]')?.checked`);
      await choose(['fa']);
      await untick('en');
      await onwards();
      result.unknown = await step();
      result.unknown.text = await js(`document.getElementById('onboarding-download-list').innerText`);
      await picture('2-downloads-could-not-check');

      // A ticked other model keeps its place in the list when the set-up is opened again while it downloads.
      await start({ hang: ['qwen3-asr-0.6b'] });
      await opened();
      await until(`document.querySelector('#onboarding-language-list input[value="en"]')?.checked`);
      await choose(['fa']);
      await untick('en');
      await onwards();
      await js(`document.querySelector('#onboarding-download-others summary').click()`);
      await picture('2-downloads-add-another');
      await js(`document.querySelector('[data-focus-key="extra:qwen3-asr-0.6b"]').click()`);
      await wait(200);
      await click('onboarding-download-btn');
      await wait(500);
      await click('onboarding-wizard-skip-btn');
      await click('setup-resume-btn');
      await wait(300);
      result.extra = await step();
      await click('onboarding-download-pause-btn');
      await wait(400);
      // "Resume" asks for what is left again, and the set-up is running again.
      await click('onboarding-download-btn');
      await wait(500);
      result.resumed = { step: await step(), setups: (await setups()).map((item) => item.id) };
      await picture('2-downloads-resumed');
    } else if (part === 'rest') {
      // ---- Steps 3 to 5. ----

      await goTo('settings', { gpu: true, rate: 48000 }, ['fa']);
      await chooseMic();
      result.audio = { step: await step(), mic: await tabTo('Microphone'), test: await tabTo('Test mic'), unnamed: await unnamed() };
      // The sources are radios: Tab reaches the chosen one and the arrows choose.
      const capture = () => js(`[document.querySelector('[name="onboarding-capture-mode"]:checked').value, JSON.parse(localStorage.getItem('avanevis-settings')).defaultCaptureMode || '', document.getElementById('onboarding-mic-section').getClientRects().length > 0]`);
      result.audio.source = await tabTo('Microphone and desktop audio');
      result.audio.sources = [await capture()];
      for (const arrow of ['Right', 'Right', 'Left']) { await key(arrow); result.audio.sources.push(await capture()); }
      result.audio.rate = await js(`[document.getElementById('onboarding-mic-select').selectedOptions[0].textContent, document.getElementById('onboarding-audio-rate').textContent]`);
      await key('Left');
      result.audio.widths = await widths('3-audio');
      await picture('3-audio');
      await onwards();
      result.addons = { step: await step(), first: await addons() };
      await picture('4-addons');
      result.addons.tabbed = await tabTo('Speaker Identification');
      await key('Space');
      result.addons.tabbedNext = await tabTo('Summaries & Chat');
      await key('Space');
      await wait(200);
      result.addons.chosen = { ...await addons(), buttons: (await step()).buttons };
      await picture('4-addons-chosen');
      await openSections(true);
      await wait(200);
      result.addons.unnamed = await unnamed();
      await picture('4-addons-open-sections');
      result.addons.widths = await widths('4-addons-open');
      await openSections(false);
      await click('onboarding-wizard-skip-btn');

      // One press: both are asked for, the set-up goes on, and the last step says that they still come.
      await goTo('addons', { gpu: true, addons: { diarization: 'hang', summary: 'hang' } }, ['fa']);
      await tick('onboarding-diarization-pick');
      await tick('onboarding-summary-pick');
      await click('onboarding-download-btn');
      await wait(500);
      result.both = { step: await step(), calls: await addonCalls(), finish: await finishText() };
      await picture('5-finish-add-ons-downloading');
      await click('onboarding-wizard-back-btn');
      await wait(300);
      result.both.back = { ...await addons(), buttons: (await step()).buttons };
      await picture('4-addons-downloading');

      await goTo('addons', { gpu: true, addons: { diarization: 'fail' } });
      await tick('onboarding-diarization-pick');
      await tick('onboarding-summary-pick');
      await click('onboarding-download-btn');
      await wait(600);
      result.addonFailed = { calls: await addonCalls(), finish: await finishText() };
      await picture('5-finish-add-on-failed');
      await click('onboarding-wizard-back-btn');
      await wait(300);
      result.addonFailed.back = { ...await addons(), buttons: (await step()).buttons };
      await picture('4-addons-failed');

      await goTo('addons', { noAddons: true });
      result.unable = { ...await addons(), buttons: (await step()).buttons };
      await picture('4-addons-unable');

      await goTo('addons', { platform: 'darwin', arch: 'arm64' });
      result.macAddons = await addons();
      await picture('4-addons-mac');

      // The last step: all there, and a model missing.
      await start({});
      await opened();
      await until(`document.querySelector('#onboarding-language-list input[value="en"]')?.checked`);
      await onwards();
      await click('onboarding-download-btn');
      await until(`document.getElementById('onboarding-download-btn').hidden`);
      await onwards();
      await chooseMic();
      for (let i = 0; i < 2; i += 1) await onwards();
      result.ready = { step: await step(), ...await finishText() };
      await picture('5-finish');
      result.ready.widths = await widths('5-finish');
      result.ready.unnamed = await unnamed();
      await goTo('finish', {}, ['fa']);
      result.missing = await finishText();
      await picture('5-finish-missing');

      // "Record something" opens Record and records nothing, also while Enter is still held down.
      await goTo('finish', {});
      result.started = { reached: await tabTo('Record something') };
      for (const isAutoRepeat of [false, true, true]) {
        win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Enter', isAutoRepeat });
        win.webContents.sendInputEvent({ type: 'char', keyCode: '\r', isAutoRepeat });
      }
      await wait(300);
      Object.assign(result.started, await js(`({ closed: document.getElementById('onboarding-wizard-modal').classList.contains('hidden'),
        tab: document.querySelector('.tab-pane.active').id, state: recordingState, focus: document.activeElement.tagName })`));
      win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Enter' });

      // At each of the last steps: the app ends there and the next start goes on there; "Set up later" is final.
      result.cut = [];
      result.later3 = [];
      for (const id of ['settings', 'addons', 'finish']) {
        await goTo(id, { gpu: true });
        await start({ gpu: true }, { keep: true });
        await opened();
        result.cut.push((await step()).id);
        await key('Escape');
        await until(`document.getElementById('onboarding-wizard-modal').classList.contains('hidden')`);
        const stored = await settings();
        result.later3.push([stored.onboardingCompleted, stored.onboardingOpenStep]);
      }
    } else {
      // ---- "Continue" while step 2 downloads. ----

      const backwards = async () => { await click('onboarding-wizard-back-btn'); await wait(250); };
      const finishState = () => js(`(() => {
        const lines = (id) => { const el = document.getElementById(id); return el && !el.hidden && el.offsetParent ? el.innerText.trim().split('\\n').filter(Boolean) : []; };
        return { note: lines('onboarding-finish-note'), problems: lines('onboarding-finish-problem-list'),
          retry: document.getElementById('onboarding-finish-retry-btn').offsetParent ? document.getElementById('onboarding-finish-retry-btn').textContent : '' };
      })()`);
      /** English and Persian, "Download all" pressed; the Parakeet download does not end by itself. */
      const download = async (scenario = {}) => {
        await start({ hang: ['parakeet-tdt-0.6b-v3'], ...scenario });
        await opened();
        await until(`document.querySelector('#onboarding-language-list input[value="en"]')?.checked`);
        await choose(['fa']);
        await onwards();
        await click('onboarding-download-btn');
        await wait(400);
      };
      const toEnd = async () => { for (let i = 0; i < 3; i += 1) await onwards(); };
      const end = (code = '') => js(`window.electronAPI.fake.end('parakeet', '${code}')`);
      const countAnnouncements = () => js(`(() => { window.said = []; const el = document.getElementById('onboarding-download-announcer');
        new MutationObserver(() => { if (el.textContent) window.said.push(el.textContent); }).observe(el, { childList: true, characterData: true, subtree: true }); })()`);

      await download({ gpu: true });
      result.on = { step: await step(), reached: await tabTo('Continue') };
      await picture('2-downloads-running');
      await key('Enter');
      await wait(300);
      result.on.audio = (await step()).id;
      await onwards();
      await tick('onboarding-diarization-pick');
      await click('onboarding-download-btn');
      await wait(400);
      result.on.addonCalls = await addonCalls();
      result.on.last = await finishState();
      await picture('5-finish-downloading');
      for (let i = 0; i < 3; i += 1) await backwards();
      result.on.back = { step: await step(), progress: await text('onboarding-download-progress-text') };
      await toEnd();
      await end();
      await wait(600);
      result.on.done = await finishState();
      result.on.heard = await js(`document.getElementById('onboarding-download-announcer').textContent`);

      await download();
      await toEnd();
      await countAnnouncements();
      await end('PARAKEET_DOWNLOAD_FAILED');
      await wait(600);
      result.lost = { ...await finishState(), unnamed: await unnamed() };
      await picture('5-finish-failed');
      await backwards();
      await onwards();
      result.lost.said = await js('window.said');
      result.lost.reached = await tabTo('Try again');
      await key('Enter');
      await wait(600);
      result.lost.after = { ...await finishState(), focus: await focus(), tried: (await setups()).map((item) => item.id) };

      await download();
      await toEnd();
      await end('INSUFFICIENT_DISK_SPACE');
      await wait(600);
      result.full = await finishState();
      await picture('5-finish-no-space');

      await download();
      await click('onboarding-download-pause-btn');
      await wait(500);
      await click('onboarding-download-without-btn');
      await wait(250);
      await onwards();
      await onwards();
      result.stopped = await finishState();

      // The app ends on the Audio step while it downloads.
      await download();
      await onwards();
      await start({}, { keep: true });
      await opened();
      await wait(600);
      result.cutOff = { id: (await step()).id };
      await onwards();
      await onwards();
      result.cutOff.last = await finishState();
      result.cutOff.setups = await setups();

      // Back to step 1: the download of a removed language goes on and stays; an added one has its button.
      await download();
      await backwards();
      await untick('en');
      await choose(['ja']);
      await onwards();
      result.changed = { step: await step() };
      await click('onboarding-download-btn');
      await wait(300);
      result.changed.added = await step();
      await end();
      await wait(600);
      result.changed.ended = { step: await step(), tried: (await setups()).map((item) => item.id), stored: await settings() };

      // "Finish" while it downloads: the download goes on.
      await download();
      await toEnd();
      await click('onboarding-wizard-finish-btn');
      await wait(200);
      result.quit = { card: await js(`!document.getElementById('setup-resume-card').hidden`), stored: await settings() };
      await end();
      await wait(400);
      result.quit.installed = await js('window.electronAPI.fake.installed()');
    }
  } catch (error) {
    result.errors.push(String(error.stack || error));
  }
  console.log(`ONBOARDING_RESULT ${JSON.stringify(result)}`);
  app.quit();
});
