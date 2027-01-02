'use strict';

/**
 * The real page with the real preload and made-up answers, for tests of Settings. `hold` keeps the check of the GPU
 * waiting, so that Settings stays in its first opening until `release`, as on a slow computer.
 */

const { BrowserWindow, ipcMain } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const { createAnswers } = require('./renderer-smoke-ipc');

const ROOT = path.resolve(__dirname, '../../..');
const PRELOAD = path.join(ROOT, 'src/preload.js');
const PAGE = path.join(ROOT, 'src/renderer/index.html');
const TIMEOUT_MS = 5000;
/** The start of the whole app: a hosted Mac under load needs more than the 5 seconds of a step. */
const START_TIMEOUT_MS = 30000;

const MODELS = { broken: 'qwen3.5-9b-q4-k-m', loading: 'gemma-4-12b' };
const DOWNLOAD = { feature: 'summary', operation: 'setup', phase: 'downloading', percent: 42, downloadedBytes: 3_360_000_000, totalBytes: 8_000_000_000, message: 'Downloading' };
const PARAKEET_DOWNLOAD = { engine: 'parakeet', operationId: 'op-1', operation: 'install', phase: 'downloading', downloadedBytes: 10, totalBytes: 100 };

/** What a test needs instead of the usual answers. `repair` names what is broken: `summary`, `parakeet`. */
function createSettingsAnswers({ repair = [], speakers = 'ready', summary = true } = {}) {
  const answers = createAnswers('used');
  const readAddons = answers['get-ai-addon-status'];
  const readEngine = answers['get-transcription-engine-status'];
  return {
    ...answers,
    'get-ai-addon-status': () => {
      const status = readAddons();
      status.features.diarization.status = speakers;
      const models = status.summaryLibrary.models;
      const first = models.find((model) => model.modelId === MODELS.broken);
      if (repair.includes('summary')) Object.assign(first, { status: 'error', setupComplete: false, modelWeightsValid: false, error: 'A model file is damaged.' });
      if (!summary) Object.assign(status.features.summary, { status: 'notConfigured', setupComplete: false });
      if (!summary) Object.assign(first, { status: 'notConfigured', installed: false, setupComplete: false, installedBytes: 0 });
      return status;
    },
    'get-transcription-engine-status': (options) => {
      const status = structuredClone(readEngine(options));
      const isParakeet = !options?.engine || options.engine === 'parakeet';
      return isParakeet && repair.includes('parakeet') ? { ...status, status: 'repair-required', ready: false } : status;
    },
    'set-appearance': (choice) => choice,
  };
}

async function openSettingsPage({ width = 1280, height = 860 } = {}) {
  let answers = {};
  let hold = null;
  for (const [, channel] of fs.readFileSync(PRELOAD, 'utf8').matchAll(/ipcRenderer\.invoke\(\s*'([^']+)'/g)) {
    ipcMain.handle(channel, async (_event, argument) => {
      if (!answers[channel]) throw new Error(`No answer for ${channel}`);
      if (channel === 'check-gpu') await hold?.promise;
      return answers[channel](argument);
    });
  }
  const win = new BrowserWindow({
    width, height, show: false, paintWhenInitiallyHidden: true,
    webPreferences: { backgroundThrottling: false, contextIsolation: true, nodeIntegration: false, offscreen: true, preload: PRELOAD, sandbox: true },
  });
  const contents = win.webContents;
  contents.session.webRequest.onBeforeRequest((details, done) => done({ cancel: /^(?:https?|wss?):/.test(details.url) }));
  await win.loadURL('about:blank');
  contents.debugger.attach('1.3');
  const send = (method, params) => contents.debugger.sendCommand(method, params);
  await send('Emulation.setFocusEmulationEnabled', { enabled: true });
  await send('Page.enable');
  const settings = { onboardingCompleted: true, recordingLanguages: ['en'], languageModels: {} };
  await send('Page.addScriptToEvaluateOnNewDocument', { source: `localStorage.setItem('avanevis-settings', ${JSON.stringify(JSON.stringify(settings))});` });
  await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
  let media = [{ name: 'prefers-reduced-motion', value: 'reduce' }];

  const page = {
    contents,
    send,
    /** A step that never ends must name itself, not run into the time limit of the whole test. */
    run: (body) => {
      let timer;
      const late = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`no answer to: ${body.trim().slice(0, 160)}`)), TIMEOUT_MS); });
      return Promise.race([contents.executeJavaScript(`(async () => { ${body} })()`), late]).finally(() => clearTimeout(timer));
    },
    async until(what, check) {
      const end = Date.now() + TIMEOUT_MS;
      while (!await page.run(`return Boolean(${check})`)) {
        if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
        await new Promise((resolve) => { setTimeout(resolve, 10); });
      }
    },
    frame: () => page.run('await new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve, 0)));'),
    async resize(nextWidth, nextHeight = 860) {
      await send('Emulation.setDeviceMetricsOverride', { width: nextWidth, height: nextHeight, deviceScaleFactor: 1, mobile: false });
      await page.frame();
    },
    /** `forced` is a contrast theme of Windows, with the system colours that Chromium has for it. */
    async look(scheme, contrast = 'no-preference', forced = 'none') {
      media = [media[0], { name: 'prefers-color-scheme', value: scheme }, { name: 'prefers-contrast', value: contrast }, { name: 'forced-colors', value: forced }];
      await send('Emulation.setEmulatedMedia', { features: media });
      await page.frame();
    },
    async key(key, modifiers = 0) {
      const windowsVirtualKeyCode = { Tab: 9, Enter: 13 }[key];
      const event = { key, code: key, windowsVirtualKeyCode, modifiers };
      await send('Input.dispatchKeyEvent', { type: 'keyDown', ...event, ...(key === 'Enter' ? { text: '\r' } : {}) });
      await send('Input.dispatchKeyEvent', { type: 'keyUp', ...event });
      await page.frame();
    },
    push: async (channel, payload) => { contents.send(channel, payload); await page.frame(); },
    /** Starts the app anew, with an empty profile. */
    async start(options = {}) {
      answers = { ...createSettingsAnswers(options), ...options.answers };
      hold = null;
      await contents.session.clearStorageData({ storages: ['localstorage'] });
      const ready = new Promise((resolve, reject) => {
        setTimeout(() => reject(new Error('the app did not start')), START_TIMEOUT_MS).unref();
        const listen = ({ message }) => { if (message === 'App initialized') { contents.off('console-message', listen); resolve(); } };
        contents.on('console-message', listen);
      });
      await win.loadFile(PAGE);
      await ready;
      // "Update your models" opens by itself in a quiet moment, 1.5 seconds after the start: a slow computer is still at it.
      await page.run('modelUpdateWindow.wasShown = true;');
      // The start of the app checks the GPU too. Only the check of Settings has to wait.
      if (options.hold) { hold = {}; hold.promise = new Promise((resolve) => { hold.release = resolve; }); }
      await page.frame();
    },
    async release() {
      hold?.release();
      await page.run('await initSettingsTab.promise; await new Promise((resolve) => setTimeout(resolve, 0));');
      await page.frame();
    },
  };
  return page;
}

module.exports = { DOWNLOAD, MODELS, PARAKEET_DOWNLOAD, openSettingsPage };
