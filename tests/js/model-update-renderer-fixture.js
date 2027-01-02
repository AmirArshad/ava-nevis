'use strict';

// Drives "Update your models" on the real page in a hidden window. --pictures=<dir> also saves a picture of each state.

const { app, BrowserWindow } = require('electron');
const fs = require('fs');
const path = require('path');

const pictures = process.argv.find((arg) => arg.startsWith('--pictures='))?.slice('--pictures='.length);
const BIG = 'qwen3-asr-1.7b';
const SMALL = 'qwen3-asr-0.6b';
/** The settings of v0.5.5: an engine and one language, and no version. */
const old = (modelId, more = {}) => ({
  onboardingCompleted: true, onboardingVersion: 1, hasRecordedBefore: true, activeEngine: 'qwen3-asr', qwen3Asr: { modelId },
  recordingLanguages: ['fa'], transcriptionLanguage: 'fa', ...more,
});
const persian = (more = {}) => ({ settings: old(BIG), installed: [BIG], ...more });
/** Everything that an update from v0.5.4 can leave behind. */
const full = (more = {}) => ({
  settings: old(BIG, { recordingLanguages: ['en', 'fa'], transcriptionLanguage: 'auto' }), installed: [BIG],
  broken: ['cpu', 'speakers', 'qwen3.5-9b', 'gemma-4-12b', 'qwen3.5-4b'], ...more,
});

app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, width: 1100, height: 860, useContentSize: true, webPreferences: { offscreen: Boolean(pictures), backgroundThrottling: false, contextIsolation: false, sandbox: false, preload: path.join(__dirname, 'model-update-renderer-preload.js') } });
  const result = { errors: [] };
  win.webContents.on('console-message', (event) => { if (/Uncaught|Unhandled/.test(event.message)) result.errors.push(event.message); });
  const wait = (ms = 80) => new Promise((resolve) => { setTimeout(resolve, ms); });
  const js = (code) => win.webContents.executeJavaScript(code, true);
  const key = async (keyCode) => {
    for (const type of keyCode === 'Enter' ? ['keyDown', 'char', 'keyUp'] : ['keyDown', 'keyUp']) win.webContents.sendInputEvent({ type, keyCode: type === 'char' ? '\r' : keyCode });
    await wait();
  };
  const until = async (code) => {
    // A hosted Mac under load needed more than 6 seconds.
    for (const end = Date.now() + 30000; Date.now() < end;) {
      if (await js(code)) return true;
      await wait(50);
    }
    result.errors.push(`never true: ${code}, but ${JSON.stringify(await see())}`);
    return false;
  };
  const start = async (scenario, { keep = false } = {}) => {
    if (!keep) await js('sessionStorage.clear()').catch(() => {});
    await js(`sessionStorage.setItem('scenario', ${JSON.stringify(JSON.stringify(scenario))})`);
    await new Promise((resolve) => { win.webContents.once('did-finish-load', resolve); win.webContents.reload(); });
    await js(`document.getElementById('loading-screen')?.remove()`);
  };
  const IS_OPEN = `Boolean(document.querySelector('.model-update-window'))`;
  const opened = () => until(IS_OPEN);
  const title = (words) => until(`document.getElementById('model-update-title')?.textContent === ${JSON.stringify(words)}`);
  const see = () => js(`(() => {
    const overlay = document.querySelector('.model-update-window');
    const card = document.getElementById('model-update-card');
    const line = card.hidden ? '' : card.innerText.trim().replace(/\\s*\\n\\s*/g, ' | ');
    if (!overlay) return { open: false, line };
    const words = (item) => item.innerText.trim().split(/\\n+/).map((text) => text.trim()).filter(Boolean);
    return {
      open: true, line, title: document.getElementById('model-update-title').textContent, intro: document.getElementById('model-update-intro').textContent,
      rows: [...overlay.querySelectorAll('.model-update-row')].map((row) => ({ key: row.dataset.key, words: words(row), checked: row.querySelector('input').checked, disabled: row.querySelector('input').disabled })),
      total: document.getElementById('model-update-total').innerText.trim(), body: document.getElementById('model-update-body').innerText,
      buttons: [...document.querySelectorAll('#model-update-footer button')].map((button) => [button.textContent, button.disabled]),
      focus: document.activeElement.id || document.activeElement.textContent, live: document.getElementById('model-update-live').textContent,
    };
  })()`);
  const press = async (label) => {
    // 'start' is the main button of the review, whose label counts the updates.
    await js(label === 'start' ? `document.querySelector('[data-focus-key="button:start"]').click()`
      : `[...document.querySelectorAll('#model-update-footer button')].find((button) => button.textContent === ${JSON.stringify(label)}).click()`);
    await wait(120);
  };
  const tick = async (rowKey) => {
    await js(`[...document.querySelectorAll('.model-update-row')].find((row) => row.dataset.key === ${JSON.stringify(rowKey)}).querySelector('input').click()`);
    await wait(60);
  };
  const state = () => js(`({ disk: window.electronAPI.fake.disk(), settings: JSON.parse(localStorage.getItem('avanevis-settings')) })`);
  // Six looks of the page, see the preload.
  const quiet = () => wait(600);
  const picture = async (name) => {
    if (!pictures) return;
    await wait(250);
    fs.writeFileSync(path.join(pictures, `${name}.png`), (await win.webContents.capturePage()).toPNG());
  };
  /** Runs the code as if the window had the focus. */
  const withFocus = async (code) => {
    win.webContents.debugger.attach('1.3');
    await win.webContents.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true });
    try {
      return await js(code);
    } finally {
      win.webContents.debugger.detach();
    }
  };
  const widths = async (name = 'review') => {
    const found = {};
    win.webContents.debugger.attach('1.3');
    for (const [size, width, zoom] of [['1280', 1280, 1], ['800', 800, 1], ['narrow', 410, 1], ['text-125', 1100, 1.25], ['narrow-125', 410, 1.25]]) {
      await win.webContents.debugger.sendCommand('Emulation.setDeviceMetricsOverride', { width: Math.round(width / zoom), height: Math.round(860 / zoom), deviceScaleFactor: zoom, mobile: false });
      await wait(300);
      found[size] = await js(`(() => {
        const box = document.querySelector('.model-update-window .modal-content');
        const edge = Math.min(box.getBoundingClientRect().right, document.documentElement.clientWidth) + 1;
        const body = document.getElementById('model-update-body');
        const bottom = document.getElementById('model-update-footer').getBoundingClientRect().bottom;
        return [...(body.scrollWidth > body.clientWidth + 1 ? ['sideways'] : []), ...(bottom > innerHeight ? ['buttons out of sight'] : []), ...(body.clientHeight < 60 ? ['no room for the list'] : []),
          ...[...box.querySelectorAll('*')].filter((el) => !el.closest('.sr-only') && el.getClientRects().length && el.getBoundingClientRect().right > edge).map((el) => el.className || el.tagName)].slice(0, 4);
      })()`);
      await picture(`${name}-${size}`);
    }
    await win.webContents.debugger.sendCommand('Emulation.clearDeviceMetricsOverride');
    win.webContents.debugger.detach();
    return found;
  };
  const cases = {
    async sizes() {
      result.sizes = {};
      for (const size of [SMALL, BIG]) {
        await start({ settings: old(size), installed: [size] });
        await opened();
        const first = await see();
        await press('start');
        await title('Updates complete');
        result.sizes[size] = { first, done: await see(), ...(await state()) };
        await press('Done');
        result.sizes[size].after = await see();
        await start({}, { keep: true });
        await quiet();
        result.sizes[size].second = await see();
      }
    },
    async full() {
      await start(full());
      await opened();
      await until(`document.getElementById('model-update-total').innerText.includes('available')`);
      result.full = { first: await see() };
      result.full.unnamed = await js(`[...document.querySelectorAll('.model-update-window :is(button, input, summary)')].filter((el) => !(el.getAttribute('aria-label') || el.labels?.length || el.textContent.trim())).length`);
      result.full.boxNames = await js(`[...document.querySelectorAll('.model-update-window input')].map((el) => el.labels[0].innerText.split('\\n')[0])`);
      await picture('review');
      result.full.widths = await widths();
      await js(`document.querySelectorAll('.model-update-window details').forEach((item, index) => { item.open = index < 2; })`);
      await picture('review-details');
      await js(`document.querySelectorAll('.model-update-window details').forEach((item) => { item.open = false; })`);
      await tick('better:tinyasr-fa');
      await tick('speakers');
      result.full.unticked = await see();
      await picture('review-unticked');
      await tick('better:tinyasr-fa');
      await tick('speakers');
      await press('start');
      await title('Updates complete');
      result.full.done = { ...(await see()), ...(await state()) };
      await picture('finished');
    },
    /** Ends the app at one step, and starts it again from what is stored. */
    async breaks() {
      result.breaks = {};
      for (const [stopAt, reached] of [
        ['setup tinyasr-fa', `document.querySelector('.model-update-progress-text')?.textContent.includes('43%')`],
        ['checked', `window.electronAPI.fake.disk().installed.includes('tinyasr-fa')`],
        ['stored', `window.electronAPI.fake.disk().calls.includes('settings written') && Boolean(qwenEngineOperation)`],
        ['removed', `window.electronAPI.fake.disk().calls.includes('remove ${BIG}')`],
        ['setup cpu', `window.electronAPI.fake.disk().calls.includes('repair cpu')`],
      ]) {
        const scenario = stopAt === 'setup cpu' ? persian({ broken: ['cpu'], stopAt }) : persian({ stopAt });
        await start(scenario);
        await opened();
        await press('start');
        await until(reached);
        await wait(150);
        await start({ installed: [] }, { keep: true });
        const cut = await state();
        const works = await js(`(async () => { await refreshTinyAsrEngineStatus(); await refreshQwen3AsrEngineStatus(); const { modelId } = getTranscriptionModel('fa'); return [modelId, getModelRow(modelId).ready]; })()`);
        await quiet();
        const next = await see();
        if (next.open) {
          await press(next.buttons.at(-1)[0]);
          // What is left can be the old model alone, and then no update ran.
          await until(`['Updates complete', 'Model removed'].includes(document.getElementById('model-update-title')?.textContent)`);
        }
        result.breaks[stopAt] = { cut, works, next, end: await state() };
      }
    },
    async problems() {
      await start(persian({ broken: ['cpu'], freeBytes: 8e6 }));
      await opened();
      await press('start');
      result.noSpace = { ...(await see()), calls: (await state()).disk.calls };
      await picture('no-space');

      await start(persian({ broken: ['cpu'], fail: ['tinyasr-fa'] }));
      await opened();
      await press('start');
      await title('One update failed');
      result.failed = { ...(await see()), ...(await state()) };
      await picture('failed');
      await js(`window.electronAPI.fake.live.fail = []`);
      await press('Retry TinyASR Persian');
      await title('Updates complete');
      result.retried = await state();

      await start(persian({ hang: ['tinyasr-fa'], broken: ['cpu'] }));
      await opened();
      await press('start');
      await until(`document.querySelector('.model-update-progress-text')?.textContent.includes('43%')`);
      await picture('downloading');
      result.running = await see();
      await press('Stop after this update');
      result.stopping = await see();
      await js(`window.electronAPI.fake.release()`);
      await until(`!isModelUpdateRunning()`);
      await wait();
      result.stopped = { ...(await see()), ...(await state()) };
      // The titles of an end that no scripted run reaches: cancelled rows, failed beside cancelled, a removal not made.
      result.titles = await js(`(() => {
        const rows = [{ key: 'a', name: 'A', kind: 'repair' }, { key: 'b', name: 'B', kind: 'repair' }];
        const titleOf = (results, more = {}) => {
          modelUpdate.run = { rows: rows.slice(0, results.length), results: new Map(results.map((state, i) => [rows[i].key, { state }])), removals: [], kept: [], isRunning: false, ...more };
          return describeModelUpdateWindow().title;
        };
        const real = modelUpdate.run;
        const titles = [titleOf(['cancelled']), titleOf(['cancelled', 'cancelled']), titleOf(['failed', 'cancelled']),
          titleOf([], { removals: ['parakeet-tdt-0.6b-v3'], kept: ['kept'] })];
        modelUpdate.run = real;
        return titles;
      })()`);
      // Paused rows go on where they stopped: the words say so, and what is saved is not downloaded again.
      result.paused = await js(`(() => {
        const real = modelUpdate.run;
        const realSpeakers = aiAddonStatusSnapshot.features.diarization;
        aiAddonStatusSnapshot.features.diarization = { ...realSpeakers, storage: { downloadFacts: { totalBytes: 100, savedBytes: 40 } } };
        const row = { key: 'speakers', name: 'Speaker Identification', kind: 'repair', engine: 'speakers', sizeBytes: 100, facts: { totalBytes: 100, parts: [] }, checked: true };
        const see = (state) => {
          modelUpdate.run = { rows: [row], results: new Map([['speakers', { state }]]), removals: [], kept: [], isRunning: false };
          const { message, buttons, downloadBytes } = describeModelUpdateWindow();
          return [message, buttons[1].label, downloadBytes];
        };
        const seen = [see('cancelled'), see('failed')];
        aiAddonStatusSnapshot.features.diarization = realSpeakers;
        modelUpdate.run = real;
        return seen;
      })()`);
    },
    async work() {
      // A job starts while the new model downloads: the old one stays, and is listed until it can go.
      await start(persian({ hang: ['tinyasr-fa'] }));
      await opened();
      await press('start');
      await until(`Boolean(document.querySelector('.model-update-progress-text'))`);
      await js(`window.electronAPI.fake.setQueue(1); window.electronAPI.fake.release()`);
      await title('Models updated');
      result.job = { ...(await see()), ...(await state()) };
      await picture('kept');
      await press('Done');
      result.job.line = (await see()).line;
      // Main has the last word, also where the page saw nothing.
      await start(persian());
      await opened();
      await js(`window.electronAPI.fake.live.refuse = true`);
      await press('start');
      await title('Models updated');
      result.refused = { ...(await see()), ...(await state()) };
      // A job is waiting at the start: the window comes when it is done.
      await start(persian({ queue: 1 }));
      await quiet();
      result.waiting = [await js(IS_OPEN)];
      await js(`window.electronAPI.fake.setQueue(0)`);
      await opened();
      result.waiting.push(await js(IS_OPEN));
      // A recording that starts takes the window away, and the update goes on.
      await js(`window.electronAPI.fake.live.hang = ['tinyasr-fa']`);
      await press('start');
      await js(`setRecordingState('starting')`);
      result.recording = [await see(), await js('isPageLocked()')];
      await js(`setRecordingState('idle'); window.electronAPI.fake.release()`);
      await until(`!isModelUpdateRunning()`);
      result.recording.push((await state()).disk.installed);
    },
    async choices() {
      await start(persian());
      await opened();
      await tick('better:tinyasr-fa');
      result.none = await see();
      await picture('nothing-ticked');
      await key('Escape');
      await wait();
      result.declined = { ...(await see()), ...(await state()) };
      await start({}, { keep: true });
      await quiet();
      result.declinedAgain = await see();

      await start(persian({ broken: ['cpu'] }));
      await opened();
      await press('Later');
      result.later = await see();
      await picture('later');
      await start({}, { keep: true });
      await quiet();
      result.laterAgain = await see();
      await js(`document.getElementById('model-update-card-btn').click()`);
      await opened();
      result.reopened = await see();
      await js(`[...document.querySelectorAll('.model-update-row button')].find((button) => button.textContent === 'Remove').click()`);
      await wait();
      result.question = await js(`document.querySelector('.question-dialog').innerText`);
      await picture('remove-question');
      await js(`document.querySelector('.question-dialog [data-answer="cancel"]').click()`);
      await wait();
      result.questionCancelled = [(await see()).rows.length, (await state()).disk.calls];
      await js(`[...document.querySelectorAll('.model-update-row button')].find((button) => button.textContent === 'Remove').click()`);
      await wait();
      // A job starts while the question stands.
      await js(`window.electronAPI.fake.setQueue(1); document.querySelector('.question-dialog [data-answer="remove"]').click()`);
      await wait(300);
      result.questionBusy = (await state()).disk.calls;
      await js(`window.electronAPI.fake.setQueue(0); [...document.querySelectorAll('.model-update-row button')].find((button) => button.textContent === 'Remove').click()`);
      await wait();
      await js(`document.querySelector('.question-dialog [data-answer="remove"]').click()`);
      await wait(400);
      result.removed = [(await see()).rows.map((row) => row.key), (await state()).disk.calls];

      await start({ settings: old(BIG, { languageModels: {}, usualLanguage: 'fa' }), installed: ['tinyasr-fa'], broken: ['speakers'] });
      await opened();
      await js(`[...document.querySelectorAll('.model-update-row button')].find((button) => button.textContent === 'Remove').click()`);
      await wait();
      await js(`document.querySelector('.question-dialog [data-answer="remove"]').click()`);
      await title('Everything is up to date');
      result.lastRow = await see();
      await picture('empty');
    },
    async starts() {
      result.starts = {};
      const look = async (name, scenario) => {
        await start(scenario);
        await quiet();
        const { settings } = await state();
        result.starts[name] = { ...(await see()), setup: await js(`!document.getElementById('onboarding-wizard-modal').classList.contains('hidden')`), stored: [settings.lastAppVersion, settings.modelUpdateReview] };
      };
      await look('new install', { settings: {} });
      await look('unfinished set-up', { settings: { hasRecordedBefore: true, activeEngine: 'qwen3-asr', qwen3Asr: { modelId: BIG }, recordingLanguages: ['fa'], transcriptionLanguage: 'fa' }, installed: [BIG] });
      await look('put off', persian({ settings: old(BIG, { onboardingOpenStep: 'downloads', recordingLanguages: ['fa', 'ar'] }) }));
      await look('set-up open', { settings: { recordingLanguages: ['fa'], onboardingOpenStep: 'downloads' }, broken: ['qwen3.5-9b'] });
      await look('put off, model missing', { settings: old(BIG, { onboardingOpenStep: 'downloads', languageModels: {}, usualLanguage: 'fa' }), broken: ['qwen3.5-9b'] });
      await look('nothing to do', { settings: { onboardingCompleted: true, activeEngine: 'parakeet', recordingLanguages: ['en'], transcriptionLanguage: 'auto' }, installed: ['cpu'] });
      await look('same version', persian({ settings: old(BIG, { lastAppVersion: '0.5.6' }) }));
      await look('store', { isStore: true, settings: { onboardingCompleted: true, activeEngine: 'parakeet', recordingLanguages: ['en'], transcriptionLanguage: 'auto' }, broken: ['cpu', 'qwen3.5-9b'] });
      await look('not known', persian({ unknown: ['qwen3-asr'], settings: old(BIG, { languageModels: { fa: BIG }, declinedLanguageModels: { fa: 'tinyasr-fa' } }) }));
      await look('nvidia', { gpu: true, settings: { onboardingCompleted: true, activeEngine: 'parakeet', recordingLanguages: ['en'], transcriptionLanguage: 'auto' }, installed: ['cpu'], broken: ['cuda'] });
      await press('start');
      await title('Updates complete');
      result.starts.nvidia.calls = (await state()).disk.calls;
      result.starts.nvidia.end = await see();
    },
  };
  const more = require('./model-update-renderer-cases')({ js, wait, until, start, opened, title, see, press, tick, state, quiet, key, old, persian, picture, widths, withFocus, BIG, SMALL });
  try {
    await win.loadFile(path.join(__dirname, '..', '..', 'src', 'renderer', 'index.html'));
    const every = await js('MODEL_UPDATE_QUIET_MS');
    if (every !== 1500) result.errors.push(`the preload shortens a look every 1500 ms, the page now looks every ${every} ms`);
    const only = process.argv.find((arg) => arg.startsWith('--only='))?.slice('--only='.length);
    if (process.argv.includes('--more')) {
      for (const [name, run] of Object.entries(more)) {
        // Those of the language check have a test file of their own.
        if (only ? name.startsWith(only) : !name.startsWith('languageCheck')) result[name] = await run().catch((error) => { result.errors.push(`${name}: ${error.stack || error}`); });
      }
      return;
    }
    for (const [name, run] of Object.entries(cases)) {
      if (!only || only === name) await run().catch((error) => { result.errors.push(`${name}: ${error.stack || error}`); });
    }
  } catch (error) {
    result.errors.push(String(error.stack || error));
  } finally {
    console.log(`MODEL_UPDATE_RESULT ${JSON.stringify(result)}`);
    app.quit();
  }
});
