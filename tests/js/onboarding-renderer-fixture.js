'use strict';

// Drives the first set-up of the real page in a hidden window. --pictures=<dir> also saves a picture of each state.

const { app, BrowserWindow } = require('electron');
const fs = require('fs');
const path = require('path');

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
      runsOn: [...panel.querySelectorAll('.setup-details > summary')].map((s) => s.textContent).filter((t) => t.startsWith('Runs on')),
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
  const opened = () => until(`!document.getElementById('onboarding-wizard-modal').classList.contains('hidden')`);
  const onwards = async () => { await click('onboarding-wizard-next-btn'); await wait(250); };
  const choose = (codes) => js(`(async () => { for (const code of ${JSON.stringify(codes)}) {
    const box = document.querySelector('#onboarding-language-list input[value="' + code + '"]');
    if (!box.checked) box.click(); await new Promise((r) => setTimeout(r, 30)); } })()`);
  const untick = (code) => js(`document.querySelector('#onboarding-language-list input[value="${code}"]').click()`);

  try {
    await win.loadFile(path.join(__dirname, '../../src/renderer/index.html'));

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
    result.persian.button = await tabTo('Download all');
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
    await js(`document.getElementById('onboarding-language-search').value = 'zzz'; document.getElementById('onboarding-language-search').dispatchEvent(new Event('input'))`);
    result.two.noMatch = await text('onboarding-language-empty');
    await picture('1-languages-no-match');
    await js(`document.getElementById('onboarding-language-search').value = ''; document.getElementById('onboarding-language-search').dispatchEvent(new Event('input'))`);
    await onwards();
    result.two.downloads = await step();
    await js(`for (const d of document.querySelectorAll('#onboarding-step-downloads details')) d.open = true`);
    await wait(200);
    result.two.unnamed = await js(`[...document.querySelectorAll('#onboarding-wizard-modal button, #onboarding-wizard-modal input, #onboarding-wizard-modal select, #onboarding-wizard-modal summary')]
      .filter((el) => el.getClientRects().length && !(el.getAttribute('aria-label') || el.labels?.length || el.textContent.trim())).map((el) => el.outerHTML.slice(0, 80))`);
    await picture('2-downloads-open-sections');
    await js(`for (const d of document.querySelectorAll('#onboarding-step-downloads details')) d.open = false`);
    await wait(200);
    await picture('2-downloads-two');
    // Narrow, and 125 % text: nothing stands past the right edge of the window.
    result.two.widths = {};
    win.webContents.debugger.attach('1.3');
    for (const [name, width, zoom] of [['narrow', 410, 1], ['text 125%', 1100, 1.25], ['narrow 125%', 410, 1.25]]) {
      await win.webContents.debugger.sendCommand('Emulation.setDeviceMetricsOverride', { width: Math.round(width / zoom), height: Math.round(860 / zoom), deviceScaleFactor: zoom, mobile: false });
      await wait(300);
      result.two.widths[name] = await js(`(() => {
        const box = document.querySelector('.onboarding-wizard-content');
        const edge = Math.min(box.getBoundingClientRect().right, document.documentElement.clientWidth) + 1;
        const body = document.querySelector('.onboarding-wizard-body');
        const past = [...box.querySelectorAll('*')].filter((el) => el.getClientRects().length && el.getBoundingClientRect().right > edge).map((el) => el.id || el.className || el.tagName);
        return body.scrollWidth > body.clientWidth + 1 ? ['scrolls sideways', ...past.slice(0, 3)] : past.slice(0, 3);
      })()`);
      await picture(`2-downloads-${name.replace(/[ %]+/g, '-')}`);
    }
    await win.webContents.debugger.sendCommand('Emulation.clearDeviceMetricsOverride');
    win.webContents.debugger.detach();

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
    await until(`document.getElementById('onboarding-download-btn').textContent.startsWith('Retry')`);
    await wait(200);
    result.failed.after = await step();
    result.failed.line = await js(`document.querySelector('.setup-model .language-status-line').textContent`);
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
    await until(`document.getElementById('onboarding-download-btn').textContent === 'Retry downloads'`);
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
    result.space = { after: await step(), line: await text('onboarding-download-shortage'), setups: await setups() };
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
    result.left = { running: await step(), progress: await text('onboarding-download-progress') };
    await picture('2-downloads-running');
    await click('onboarding-wizard-skip-btn');
    await wait(200);
    result.left.card = await js(`!document.getElementById('setup-resume-card').hidden`);
    result.left.stored = await settings();
    await picture('record-resume-card');
    result.left.resumeReached = await (async () => { await js(`document.getElementById('setup-resume-btn').focus()`); await key('Enter'); await wait(300); return step(); })();
    await click('onboarding-download-pause-btn');
    await wait(500);
    result.left.paused = { step: await step(), line: await text('onboarding-download-paused') };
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
  } catch (error) {
    result.errors.push(String(error.stack || error));
  }
  console.log(`ONBOARDING_RESULT ${JSON.stringify(result)}`);
  app.quit();
});
