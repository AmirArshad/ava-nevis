'use strict';

/** Takes the pictures of screens.js inside Electron, in one window that is never shown. Started by take.js. */

const { app, BrowserWindow, ipcMain, nativeImage } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const { createWorld, writeSilence, NEVER, NOW } = require('./world');
const { SCREENS } = require('./screens');

const ROOT = path.resolve(__dirname, '../..');
const PRELOAD = path.join(ROOT, 'src/preload.js');
const PAGE = path.join(ROOT, 'src/renderer/index.html');
/** Wide, and the narrowest width of the narrow layout: the two panes of a recording start at 901, the phone rules end at 640. */
const SIZES = { wide: [1200, 800], narrow: [641, 800] };
/** For the main screens also the other steps of the styles: very wide, both sides of 900, below 640 and 440, and a low window. */
const OTHER_SIZES = { w1600: [1600, 1000], w1000: [1000, 800], w900: [900, 800], w480: [480, 800], w420: [420, 800], low: [900, 520] };
const LOOKS = ['dark', 'light'];
const LIMIT_MS = 15000;
const SETTINGS = { onboardingCompleted: true, recordingLanguages: ['en'], languageModels: {} };
const STILL = `*, *::before, *::after { transition: none !important; animation-duration: 0s !important; animation-delay: 0s !important;
  animation-iteration-count: 1 !important; caret-color: transparent !important; scroll-behavior: auto !important; }`;
const BROKEN = /Uncaught|Unhandled|ReferenceError|TypeError|SyntaxError|is not (?:defined|a function)|No handler registered|No answer for/;

/** Runs in the page before its own scripts: a fixed clock, no dialogs, no devices, the stored settings. */
const pageSetup = (settings) => `(() => {
  const Real = Date;
  class Fixed extends Real {
    constructor(...args) { super(...(args.length ? args : [${NOW}])); }
    static now() { return ${NOW}; }
  }
  window.Date = Fixed;
  let seed = 7;
  Math.random = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
  window.alert = () => {};
  window.confirm = () => false;
  window.prompt = () => null;
  if (navigator.mediaDevices) navigator.mediaDevices.getUserMedia = () => Promise.reject(new DOMException('No device', 'NotFoundError'));
  localStorage.clear();
  localStorage.setItem('avanevis-settings', ${JSON.stringify(JSON.stringify(settings))});
})();`;

/** Helpers that the actions of screens.js use, in the page. */
const PAGE_HELPERS = `
  window.until = async (check, what) => {
    for (let i = 0; i < 800; i += 1) {
      const value = check();
      if (value) return value;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error('never came: ' + (what || check));
  };
  window.el = (selector) => {
    const element = document.querySelector(selector);
    if (!element) throw new Error('nothing matches ' + selector);
    return element;
  };
  window.click = (selector) => el(selector).click();
  window.shown = (selector) => [...document.querySelectorAll(selector)].some((item) => item.getClientRects().length && item.checkVisibility({ visibilityProperty: true }));
  window.byText = (selector, text) => until(() => [...document.querySelectorAll(selector)].find((item) => item.textContent.trim().startsWith(text) && item.getClientRects().length), selector + ' ' + text);
  void 0;
`;

const wait = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

async function openWindow() {
  let world = {};
  let inFlight = 0;
  let calls = 0;
  /** Keeps the calls that stay open: Electron fails a call whose promise was cleaned away. */
  const held = [];
  const source = fs.readFileSync(PRELOAD, 'utf8');
  for (const [, channel] of source.matchAll(/ipcRenderer\.invoke\(\s*'([^']+)'/g)) {
    ipcMain.handle(channel, async (_event, argument) => {
      calls += 1;
      if (!world[channel]) throw new Error(`No answer for ${channel}`);
      inFlight += 1;
      try {
        const answer = await world[channel](argument);
        if (answer !== NEVER) return answer;
        inFlight -= 1;
        await new Promise((resolve) => { held.push(resolve); });
      } finally {
        inFlight -= 1;
      }
      return undefined;
    });
  }
  const win = new BrowserWindow({
    width: 1200, height: 800, show: false, paintWhenInitiallyHidden: true,
    webPreferences: { backgroundThrottling: false, contextIsolation: true, nodeIntegration: false, offscreen: true, preload: PRELOAD, sandbox: true },
  });
  const contents = win.webContents;
  contents.setAudioMuted(true);
  contents.session.setPermissionRequestHandler((_contents, _permission, answer) => answer(false));
  contents.session.webRequest.onBeforeRequest((details, done) => done({ cancel: /^(?:https?|wss?):/.test(details.url) }));
  await win.loadURL('about:blank');
  contents.debugger.attach('1.3');
  const send = (method, params) => contents.debugger.sendCommand(method, params);
  await send('Page.enable');
  await send('Emulation.setFocusEmulationEnabled', { enabled: true });
  await send('Emulation.setLocaleOverride', { locale: 'en-US' });
  await send('Emulation.setUserAgentOverride', { userAgent: contents.getUserAgent(), platform: 'Linux x86_64', acceptLanguage: 'en-US' });

  const run = (body) => {
    let timer;
    const late = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('no answer from the page')), LIMIT_MS); });
    return Promise.race([contents.executeJavaScript(`(async () => { ${body} })()`, true), late]).finally(() => clearTimeout(timer));
  };
  const frame = () => run('await new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve, 0)));');
  /** No open request and no new one over a few frames. */
  const settle = async () => {
    const end = Date.now() + 4000;
    for (let quiet = 0; quiet < 3 && Date.now() < end;) {
      const before = calls;
      await frame();
      await wait(20);
      quiet = inFlight === 0 && calls === before ? quiet + 1 : 0;
    }
  };
  const errors = [];
  contents.on('console-message', ({ message }) => { if (BROKEN.test(message)) errors.push(message.slice(0, 300)); });

  let setupScript = null;
  let touch = false;
  /** A new start of the app on the world and the look of one picture. */
  const start = async (screen, look, [width, height]) => {
    world = createWorld(screen.world);
    inFlight = 0;
    errors.length = 0;
    if (setupScript) await send('Page.removeScriptToEvaluateOnNewDocument', { identifier: setupScript });
    ({ identifier: setupScript } = await send('Page.addScriptToEvaluateOnNewDocument', { source: pageSetup({ ...SETTINGS, ...screen.settings }) }));
    await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 2, mobile: false });
    if (Boolean(screen.touch) !== touch) await send('Emulation.setTouchEmulationEnabled', { enabled: touch = Boolean(screen.touch) });
    await send('Emulation.setEmulatedMedia', { features: [
      { name: 'prefers-reduced-motion', value: 'reduce' }, { name: 'prefers-color-scheme', value: look },
      { name: 'prefers-contrast', value: screen.contrast ? 'more' : 'no-preference' },
    ] });
    const ready = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('the app did not start')), LIMIT_MS);
      const listen = ({ message }) => {
        if (message !== 'App initialized' && !message.startsWith('Initialization error')) return;
        clearTimeout(timer);
        contents.off('console-message', listen);
        resolve();
      };
      if (screen.whileStarting) resolve();
      else contents.on('console-message', listen);
    });
    await win.loadFile(PAGE);
    await contents.insertCSS(STILL);
    await ready;
    await run(PAGE_HELPERS);
    if (!screen.whileStarting) {
      // "Update your models" opens by itself in a quiet moment; only its own screen shows it.
      await run('modelUpdateWindow.wasShown = true; await until(() => !document.getElementById("loading-screen"), "the loading screen to go");');
      await settle();
    }
  };

  const push = async (messages = []) => {
    for (const [channel, payload] of messages) {
      contents.send(channel, payload);
      await frame();
    }
  };
  /** Draws until two pictures in a row are the same, as what opens may still be on its way. */
  const picture = async () => {
    const shoot = async () => Buffer.from((await send('Page.captureScreenshot', { format: 'png' })).data, 'base64');
    let last = await shoot();
    for (let i = 0; i < 6; i += 1) {
      await wait(60);
      const next = await shoot();
      if (next.equals(last)) break;
      last = next;
    }
    return last;
  };
  return { start, push, run, settle, frame, picture, errors, setAnswers: (answers) => Object.assign(world, answers) };
}

/** A picture of one colour, or nearly, shows nothing. */
function isBlank(png) {
  const pixels = nativeImage.createFromBuffer(png).toBitmap();
  const colours = new Set();
  for (let at = 0; at < pixels.length && colours.size < 20; at += 4 * 997) colours.add(pixels.readUInt32LE(at));
  return colours.size < 5;
}

async function takeOne(page, screen, look, size, file) {
  await page.start(screen, look, size);
  await page.push(screen.push);
  if (screen.open) await page.run(screen.open);
  if (screen.after) {
    await page.settle();
    if (screen.after.answers) page.setAnswers(screen.after.answers);
    await page.push(screen.after.push);
    if (screen.after.open) await page.run(screen.after.open);
  }
  if (!screen.whileStarting) await page.settle();
  await page.frame();
  await wait(120);
  const png = await page.picture();
  fs.writeFileSync(file, png);
  // The words of one picture of each screen, so that a screen can be found by what it says.
  if (look === 'dark' && size[0] === SIZES.wide[0] && !screen.contrast && !screen.isSizeCheck) {
    fs.writeFileSync(path.join(path.dirname(file), 'text', `${screen.name}.txt`), `${await page.run('return document.body.innerText.replace(/\\n\\s*\\n+/g, "\\n").trim();')}\n`);
  }
  const problems = [...page.errors];
  if (screen.expect && !await page.run(`return shown(${JSON.stringify(screen.expect)});`)) problems.push(`not on the screen: ${screen.expect}`);
  if (isBlank(png)) problems.push('the picture is blank');
  return problems;
}

async function takeAll({ out, only, shard }) {
  const [index, count] = shard.split('/').map(Number);
  writeSilence(app.getPath('userData'));
  fs.mkdirSync(path.join(out, 'text'), { recursive: true });
  const page = await openWindow();
  const result = { taken: 0, problems: [] };
  const screens = SCREENS.map((screen) => ({ ...screen, name: screen.contrast ? `${screen.name}-contrast` : screen.name }))
    .filter((screen, at) => at % count === index && screen.name.includes(only));
  for (const screen of screens) {
    for (const look of LOOKS) {
      for (const [size, box] of Object.entries(screen.isSizeCheck ? OTHER_SIZES : SIZES)) {
        const name = `${screen.name}--${look}--${size}`;
        try {
          const problems = await takeOne(page, screen, look, box, path.join(out, `${name}.png`));
          result.taken += 1;
          result.problems.push(...problems.map((problem) => `${name}: ${problem}`));
        } catch (error) {
          result.problems.push(`${name}: no picture: ${error.message.slice(0, 300)}`);
        }
      }
    }
  }
  return result;
}

function shoot(options) {
  // No icon in the Dock, no window, nothing that could take the focus or ask for the keychain.
  if (process.platform === 'darwin') {
    app.setActivationPolicy('accessory');
    app.dock.hide();
    app.commandLine.appendSwitch('use-mock-keychain');
  }
  app.commandLine.appendSwitch('lang', 'en-US');
  app.commandLine.appendSwitch('disable-background-networking');
  app.commandLine.appendSwitch('host-resolver-rules', 'MAP * ~NOTFOUND');
  app.commandLine.appendSwitch('force-color-profile', 'srgb');
  app.setPath('userData', process.argv.find((arg) => arg.startsWith('--user-data-dir=')).slice('--user-data-dir='.length));
  app.on('window-all-closed', () => {});
  app.whenReady().then(() => takeAll(options))
    .catch((error) => ({ taken: 0, problems: [error.stack || String(error)] }))
    .then((result) => process.stdout.write(`\nPICTURES ${JSON.stringify(result)}\n`, () => app.exit(0)));
}

module.exports = { shoot };
