'use strict';
const { app, BrowserWindow } = require('electron');
const path = require('path');

app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, width: 1200, height: 800, useContentSize: true, webPreferences: { contextIsolation: false, sandbox: false, preload: path.join(__dirname, 'language-page-renderer-preload.js') } });
  const result = { errors: [], widths: {} };
  win.webContents.on('console-message', (event) => { if (/Uncaught/.test(event.message)) result.errors.push(event.message); });
  const wait = (ms = 60) => new Promise((resolve) => { setTimeout(resolve, ms); });
  const js = (code) => win.webContents.executeJavaScript(code, true);
  const key = async (keyCode) => {
    for (const type of keyCode === 'Enter' || keyCode === 'Space' ? ['keyDown', 'char', 'keyUp'] : ['keyDown', 'keyUp']) {
      win.webContents.sendInputEvent({ type, keyCode: keyCode === 'Enter' && type === 'char' ? '\r' : keyCode });
    }
    await wait();
  };
  const focus = () => js(`(() => { const el = document.activeElement; return el === document.body ? 'body'
    : el.getAttribute('aria-label') || el.dataset.answer || el.dataset.focusKey || el.id || el.textContent.trim(); })()`);
  /** Presses Tab until the focus is on `name`. */
  const tabTo = async (name) => {
    for (let i = 0; i < 40; i += 1) {
      await key('Tab');
      if (await focus() === name) return true;
    }
    return false;
  };
  try {
    await win.loadFile(path.join(__dirname, '../../src/renderer/index.html'));
    await js(`document.getElementById('loading-screen')?.remove(); document.getElementById('onboarding-wizard-modal').classList.add('hidden');`);
    await js(`(async () => { activateTab('settings'); showSettingsArea(document.getElementById('transcription-settings')); await initSettingsTab(); })()`);
    await wait(300);

    await js(`document.getElementById('languages-add').focus()`);
    result.lineReached = await tabTo('line:fa');
    await key('Enter');
    result.opened = await js(`document.activeElement.getAttribute('aria-expanded')`);
    result.removeReached = await tabTo('Remove language, Persian');
    await key('Enter');
    result.questionFocus = await focus();
    await key('Escape');
    result.afterEscape = await focus();
    await key('Enter');
    await tabTo('remove');
    await key('Enter');
    await wait(200);
    result.afterRemoval = await focus();
    result.removedModels = await js(`window.electronAPI.removedModels()`);
    result.announced = await js(`document.getElementById('languages-announcer').textContent`);

    await js(`document.getElementById('languages-add').focus()`);
    await key('Enter');
    result.addFocus = await focus();
    await win.webContents.insertText('farsi');
    await wait();
    await key('Enter');
    await wait(200);
    result.afterAdd = await focus();

    // Every width, with a line and "All models" open: nothing of the page stands past its right edge.
    await js(`languagePageState.allOpen = true; document.getElementById('languages-all').open = true; languagePageState.open = 'ckb'; renderLanguagePage();`);
    // The viewport is set, because a host's screen can be smaller than the window that a journey asks for.
    win.webContents.debugger.attach('1.3');
    for (const [name, width, zoom] of [['narrow', 410, 1], ['800', 800, 1], ['1200', 1200, 1], ['1600', 1600, 1], ['text 125%', 1200, 1.25]]) {
      await win.webContents.debugger.sendCommand('Emulation.setDeviceMetricsOverride', { width: Math.round(width / zoom), height: 800, deviceScaleFactor: zoom, mobile: false });
      await wait(250);
      result.widths[name] = await js(`(() => {
        const section = document.getElementById('transcription-settings');
        const edge = section.getBoundingClientRect().right + 1;
        return [...section.querySelectorAll('*')].filter((el) => el.getClientRects().length && el.getBoundingClientRect().right > edge)
          .map((el) => el.className || el.tagName).slice(0, 3);
      })()`);
    }
    result.unnamed = await js(`[...document.querySelectorAll('#transcription-settings button, #transcription-settings input, #transcription-settings select, #transcription-settings textarea')]
      .filter((el) => !(el.getAttribute('aria-label') || el.labels?.length || el.textContent.trim())).map((el) => el.outerHTML.slice(0, 80))`);
  } catch (error) {
    result.errors.push(String(error.stack || error));
  }
  console.log(`LANGUAGE_PAGE_RESULT ${JSON.stringify(result)}`);
  app.quit();
});
