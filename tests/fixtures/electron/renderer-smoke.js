'use strict';

/**
 * Opens the real page with the real preload and stubbed answers, visits every tab and
 * the onboarding wizard, and prints one RENDERER_SMOKE line with everything that went
 * wrong. Started by tests/js/renderer-startup-smoke.test.js.
 *
 * --renderer-dir=<dir>  another src/renderer, with ../../node_modules beside it
 */

const { app, BrowserWindow, ipcMain } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const { fileURLToPath } = require('node:url');
const { EVENTS, createAnswers } = require('./renderer-smoke-ipc');

const ROOT = path.resolve(__dirname, '../../..');
const PRELOAD = path.join(ROOT, 'src/preload.js');
const dirArgument = process.argv.find((arg) => arg.startsWith('--renderer-dir='));
const RENDERER_DIR = dirArgument ? path.resolve(dirArgument.slice('--renderer-dir='.length)) : path.join(ROOT, 'src/renderer');
const STEP_TIMEOUT_MS = 10000;
/** A page that stops answering must end the run too, with the step it stopped in. */
const RUN_TIMEOUT_MS = 45000;

/** Errors that a handler caught, logged as a warning or wrote on the page. */
const CAUGHT_ERROR = /\b(?:ReferenceError|SyntaxError|TypeError|RangeError)\b|is not (?:defined|a function|iterable|a constructor)|Cannot (?:read|set) propert|No handler registered/;

const problems = [];
const visited = {};
let where = 'start';
let answers = {};
let inFlight = 0;
let calls = 0;
/** Thrown after a failed step: the steps after it would only repeat its error. */
class StepFailed extends Error {}
const problem = (text) => problems.push(`[${where}] ${text}`);

/** Runs in the page before its own scripts. A dialog would block the page for ever. */
const PAGE_SETUP = `
  window.alert = (text) => { console.error('alert: ' + text); };
  window.confirm = (text) => { console.error('confirm: ' + text); return false; };
  window.prompt = (text) => { console.error('prompt: ' + text); return null; };
`;

/** Helpers of the steps below. They only use the page as a person would. */
const PAGE_HELPERS = `
  window.__smoke = {
    async until(label, check) {
      const end = performance.now() + ${STEP_TIMEOUT_MS};
      for (;;) {
        const value = check();
        if (value) return value;
        if (performance.now() > end) throw new Error('timed out waiting for ' + label);
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    },
    find(selector) {
      const element = document.querySelector(selector);
      if (!element) throw new Error('nothing on the page matches ' + selector);
      return element;
    },
    click(selector) { this.find(selector).click(); },
    shown(selector) { return this.find(selector).getClientRects().length > 0; },
  };
  void 0;
`;

/**
 * Most names are read behind a `typeof` guard, so a page without one of its scripts can look
 * fine. Every script and style sheet of the folder must therefore be on the page.
 */
async function checkFilesAreLoaded(contents) {
  const page = await contents.executeJavaScript(`(() => {
    const sheets = [];
    const visit = (sheet) => {
      sheets.push({ href: sheet.href, rules: sheet.cssRules.length });
      for (const rule of sheet.cssRules) if (rule.styleSheet) visit(rule.styleSheet);
    };
    for (const sheet of document.styleSheets) if (sheet.href) visit(sheet);
    return { sheets, scripts: [...document.scripts].map((script) => script.src).filter(Boolean) };
  })()`);
  for (const sheet of page.sheets) if (!sheet.rules) problem(`the style sheet ${sheet.href} is empty or did not load`);
  const loaded = new Set([...page.scripts, ...page.sheets.map((sheet) => sheet.href)].map((url) => path.relative(RENDERER_DIR, fileURLToPath(url))));
  for (const file of fs.readdirSync(RENDERER_DIR, { recursive: true })) {
    if (/\.(?:js|css)$/.test(file) && !loaded.has(file)) problem(`index.html does not load ${file.split(path.sep).join('/')}`);
  }
}

async function runScenario(win, scenario) {
  const contents = win.webContents;
  const run = async (body) => {
    try {
      return await contents.executeJavaScript(`(async () => { const smoke = window.__smoke; ${body} })()`);
    } catch (error) {
      problem(`the step failed: ${error.message}`);
      throw new StepFailed();
    }
  };
  /** Waits until the page has no open request and has drawn twice without a new one. */
  const settle = async () => {
    const end = Date.now() + STEP_TIMEOUT_MS;
    for (let quiet = 0; quiet < 2;) {
      const before = calls;
      await contents.executeJavaScript('new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve, 0)))');
      quiet = inFlight === 0 && calls === before ? quiet + 1 : 0;
      if (Date.now() > end) { problem('the page never came to rest'); return; }
    }
  };
  const step = async (name, body) => {
    where = `${scenario}: ${name}`;
    const result = await run(body);
    await settle();
    return result;
  };

  where = `${scenario}: start-up`;
  const seen = { tabs: [], wizardSteps: [], dialogs: [] };
  visited[scenario] = seen;
  answers = createAnswers(scenario);
  await contents.session.clearStorageData({ storages: ['localstorage'] });
  const ready = new Promise((resolve) => {
    const timer = setTimeout(() => { problem('the app did not finish starting'); resolve(); }, STEP_TIMEOUT_MS);
    const listen = ({ message }) => {
      if (message !== 'App initialized' && !message.startsWith('Initialization error')) return;
      clearTimeout(timer);
      contents.off('console-message', listen);
      resolve();
    };
    contents.on('console-message', listen);
  });
  await win.loadFile(path.join(RENDERER_DIR, 'index.html'));
  if (scenario === 'fresh') await checkFilesAreLoaded(contents);
  // A page whose main script did not run will never say that it is ready.
  if (problems.length) return;
  await ready;
  if (problems.length) return;
  await contents.executeJavaScript(PAGE_HELPERS);
  await settle();

  const walkWizard = async () => {
    const steps = [];
    for (let index = 0; index < 8; index += 1) {
      const state = await step(`wizard step ${index + 1}`, `
        const panel = await smoke.until('a wizard step', () => [...document.querySelectorAll('.onboarding-step-panel')].find((item) => !item.hidden));
        for (const details of panel.querySelectorAll('details')) details.open = true;
        // A list without a ticked language cannot be left.
        const next = smoke.find('#onboarding-wizard-next-btn');
        if (panel.dataset.onboardingStep === 'languages' && next.disabled) panel.querySelector('input[type="checkbox"]').click();
        const without = smoke.find('#onboarding-download-without-btn');
        const onward = without.hidden ? next : without;
        return { id: panel.dataset.onboardingStep, text: panel.innerText.trim().length, more: !onward.hidden && !onward.disabled, onward: '#' + onward.id };
      `);
      if (!state.text) problem(`the ${state.id} step is empty`);
      steps.push(state.id);
      if (!state.more) break;
      await step(`after ${state.id}`, `smoke.click('${state.onward}');`);
    }
    seen.wizardSteps.push(...steps);
    await step('wizard finish', `
      const finish = smoke.find('#onboarding-wizard-finish-btn');
      if (finish.hidden) throw new Error('the last step has no Finish button');
      finish.click();
      await smoke.until('the wizard to close', () => !smoke.shown('#onboarding-wizard-modal'));
    `);
  };
  const dialog = async (id, open) => {
    await step(`dialog ${id}`, `
      ${open}
      await smoke.until('${id}', () => smoke.shown('#${id}'));
      document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      await smoke.until('${id} to close', () => !smoke.shown('#${id}'));
    `);
    seen.dialogs.push(id);
  };

  // Without recordings and models the wizard opens by itself.
  if (scenario !== 'used') {
    await step('wizard opens on first launch', "await smoke.until('the wizard', () => smoke.shown('#onboarding-wizard-modal'));");
    await walkWizard();
  }

  const tabs = await step('tab list', "return [...document.querySelectorAll('.rail-btn[data-tab]')].map((button) => button.dataset.tab);");
  for (const tab of tabs) {
    const text = await step(`tab ${tab}`, `
      smoke.click('.rail-btn[data-tab="${tab}"]');
      const pane = await smoke.until('the pane', () => document.querySelector('#${tab}-tab.active'));
      return pane.innerText.trim().length;
    `);
    if (!text) problem(`the ${tab} tab is empty`);
    seen.tabs.push(tab);

    if (tab === 'settings') {
      await step('settings areas', `
        for (const details of document.querySelectorAll('#settings-tab details')) details.open = true;
        for (const inner of document.querySelectorAll('#settings-tab [role="tab"]')) inner.click();
        for (const link of document.querySelectorAll('#settings-tab .settings-subnav a')) link.click();
        await smoke.until('the storage figures', () => smoke.find('#storage-usage-list').children.length);
        await smoke.until('the model library', () => smoke.find('#summary-model-library').children.length);
      `);
    }
    if (scenario !== 'used') continue;
    if (tab === 'record') {
      await step('record menus', `
        smoke.click('#record-mode-toggle');
        smoke.click('#record-mode-toggle');
        smoke.click('#recording-tag-btn');
        smoke.click('#recording-tag-btn');
      `);
    } else if (tab === 'history') {
      await step('open a recording', `
        await smoke.until('the list', () => document.querySelectorAll('#history-tab .meeting-item').length === 2);
        smoke.click('.meeting-item[data-id="meeting-2"] .meeting-info');
        smoke.click('.meeting-item[data-id="meeting-1"] .meeting-info');
        await smoke.until('the transcript', () => smoke.find('#meeting-transcript').textContent.includes('Hello and welcome'));
      `);
      await step('recording details', `
        for (const inner of document.querySelectorAll('.history-detail-tabs [role="tab"]')) inner.click();
        document.querySelector('.history-detail-tabs [role="tab"]').click();
        smoke.click('#history-speaker-toggle');
      `);
      await dialog('transcript-export-modal', "smoke.click('#save-meeting-transcript-btn');");
      await dialog('import-audio-modal', "smoke.click('#import-audio-button');");
      await step('search', `
        const input = smoke.find('#meeting-search');
        input.value = 'welcome';
        input.dispatchEvent(new Event('input', { bubbles: true }));
        await smoke.until('a result', () => document.querySelector('#history-tab .meeting-item-snippet'));
      `);
    } else if (tab === 'chat') {
      await step('open a chat', `
        const thread = await smoke.until('the thread', () => document.querySelector('#chat-thread-list button'));
        thread.click();
        await smoke.until('the answer', () => smoke.find('#chat-messages').textContent.includes('approved'));
        if (![...document.querySelectorAll('#chat-messages strong')].some((item) => item.textContent === 'approved')) throw new Error('the answer is not rendered Markdown');
        smoke.click('#chat-scope-btn');
        await smoke.until('the scope', () => smoke.shown('#chat-scope-popover'));
        smoke.click('#chat-scope-btn');
      `);
      await step('ask', `
        const input = smoke.find('#chat-input');
        input.value = 'And then?';
        input.dispatchEvent(new Event('input', { bubbles: true }));
        smoke.click('#chat-send-btn');
        await smoke.until('the question to be sent', () => !input.value);
        const spoken = await smoke.until('the answer to be read out', () => smoke.find('#chat-answer-live').textContent);
        if (!spoken.includes('approved') || spoken.includes('**')) throw new Error('the answer is not read out as plain text: ' + spoken);
      `);
    } else if (tab === 'settings') {
      await dialog('data-export-zip-modal', "smoke.click('#storage-export-zip-btn');");
      await step('wizard opens from settings', "smoke.click('#settings-rerun-onboarding-btn'); await smoke.until('the wizard', () => smoke.shown('#onboarding-wizard-modal'));");
      await walkWizard();
    }
  }
  if (scenario === 'used') {
    for (const [channel, payload] of EVENTS) {
      where = `${scenario}: event ${channel}`;
      contents.send(channel, payload);
      await settle();
    }
    for (const tab of tabs) await step(`tab ${tab} after the events`, `smoke.click('.rail-btn[data-tab="${tab}"]');`);
  }
  // What a handler caught may only be visible in the text of the page and its log.
  const lines = await contents.executeJavaScript('document.body.textContent.split("\\n")');
  for (const line of lines) if (CAUGHT_ERROR.test(line)) problem(`text on the page: ${line.trim().slice(0, 300)}`);
}

async function main() {
  setTimeout(() => { problem(`the run took longer than ${RUN_TIMEOUT_MS / 1000} seconds`); finish(); }, RUN_TIMEOUT_MS);
  const source = fs.readFileSync(PRELOAD, 'utf8');
  for (const [, channel] of source.matchAll(/ipcRenderer\.invoke\(\s*'([^']+)'/g)) {
    ipcMain.handle(channel, async (_event, argument) => {
      calls += 1;
      if (!answers[channel]) {
        problem(`the page called ${channel}, which has no answer in renderer-smoke-ipc.js`);
        throw new Error(`No answer for ${channel}`);
      }
      inFlight += 1;
      try {
        return await answers[channel](argument);
      } finally {
        inFlight -= 1;
      }
    });
  }

  const win = new BrowserWindow({
    width: 1280,
    height: 800,
    show: false,
    paintWhenInitiallyHidden: true,
    webPreferences: {
      backgroundThrottling: false, contextIsolation: true, nodeIntegration: false, offscreen: true, preload: PRELOAD, sandbox: true,
    },
  });
  const contents = win.webContents;
  contents.on('console-message', ({ level, message, sourceId, lineNumber }) => {
    // Uncaught errors, unhandled rejections, parse errors and missing files all arrive here.
    if (level === 'error' || CAUGHT_ERROR.test(message)) {
      problem(`${message.slice(0, 500)} (${path.basename(sourceId || '')}:${lineNumber})`);
    }
  });
  contents.on('preload-error', (_event, _file, error) => problem(`preload: ${error.message}`));
  contents.on('render-process-gone', (_event, details) => { problem(`the page crashed: ${details.reason}`); finish(); });
  contents.session.webRequest.onErrorOccurred((details) => {
    // The recordings of the stub have no audio file.
    if (details.resourceType !== 'media') problem(`could not load ${details.url}: ${details.error}`);
  });
  // Without a first page there is no renderer yet and the commands below never answer.
  await win.loadURL('about:blank');
  contents.debugger.attach('1.3');
  // The page also asks the browser for its platform. Use one everywhere, so every host runs the same code.
  await contents.debugger.sendCommand('Page.enable');
  await contents.debugger.sendCommand('Page.addScriptToEvaluateOnNewDocument', { source: PAGE_SETUP });
  await contents.debugger.sendCommand('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });

  for (const scenario of ['fresh', 'used', 'store']) {
    await contents.debugger.sendCommand('Emulation.setUserAgentOverride', { userAgent: contents.getUserAgent(), platform: scenario === 'store' ? 'Win32' : 'Linux x86_64' });
    try {
      await runScenario(win, scenario);
    } catch (error) {
      if (!(error instanceof StepFailed)) throw error;
    }
    if (problems.length) break;
  }
  finish();
}

let finished = false;
function finish() {
  if (finished) return;
  finished = true;
  process.stdout.write(`\nRENDERER_SMOKE ${JSON.stringify({ problems, visited })}\n`, () => app.exit(0));
}

app.whenReady().then(main).catch((error) => {
  problem(error.stack || String(error));
  finish();
});
