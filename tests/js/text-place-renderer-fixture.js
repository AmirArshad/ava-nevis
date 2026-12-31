'use strict';

// Measures the page itself: where the words of buttons stand, and what shows below a pinned row at several text sizes.

const { app, BrowserWindow } = require('electron');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const renderer = path.join(__dirname, '../../src/renderer');
// One face with the same line box on every system. Its letters stand low in it, as those of a system font can.
const FONT = pathToFileURL(path.join(renderer, 'fonts/CascadiaMono.woff2')).href;
const LOW_FONT = `@font-face { font-family: "Low"; src: url("${FONT}"); font-weight: 200 700; ascent-override: 120%; descent-override: 10%; line-gap-override: 0%; }
  :root { --font-sans: "Low" !important; }`;
const NOTES = '#update-popover-notes';

const settle = (win) => win.webContents.executeJavaScript('new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)))');

/** How far the middle of the capitals is below the middle of each button, and the height that its padding and line give. */
const measureButtons = () => {
  const context = document.createElement('canvas').getContext('2d');
  const place = document.createElement('div');
  place.style.cssText = 'display: block !important';
  document.getElementById('record-tab').append(place);
  const measure = (className, id, parentClass = '') => {
    place.className = parentClass;
    const button = Object.assign(document.createElement('button'), { className, textContent: 'HELD' });
    if (id) { document.getElementById(id).id = ''; button.id = id; }
    place.replaceChildren(button);
    const box = button.getBoundingClientRect();
    const range = document.createRange();
    range.selectNodeContents(button);
    const text = range.getBoundingClientRect();
    const style = getComputedStyle(button);
    context.font = `${style.fontWeight} ${style.fontSize} "Low"`;
    const { actualBoundingBoxAscent: capital } = context.measureText('H');
    const baseline = text.top + (text.height * 120) / 130;
    return { low: baseline - capital / 2 - (box.top + box.height / 2), height: box.height };
  };
  const measured = {
    normal: measure('btn btn-secondary'), small: measure('btn btn-small'), primary: measure('btn btn-small btn-primary'),
    kept: measure('btn btn-small btn-secondary', '', 'transcript-retry'), attention: measure('btn btn-secondary btn-small history-attention-recover'),
    manageModels: measure('btn btn-small btn-link-subtle', 'summary-manage-models'),
  };
  place.remove();
  return measured;
};

/** A computer without a graphics card can fail to draw a hidden window once ("UnknownVizError"), as a hosted one did. */
async function takePicture(win, tries = 3) {
  try {
    return await win.webContents.capturePage();
  } catch (error) {
    if (tries <= 1) throw error;
    await new Promise((resolve) => setTimeout(resolve, 250));
    return takePicture(win, tries - 1);
  }
}

/** The rows of the picture below the pinned "Show all changes" row that show the scrolled notes, which are painted red. */
async function findNotesBelowRow(win, zoom, height) {
  win.webContents.setZoomFactor(zoom);
  win.setContentSize(1000, height);
  await settle(win);
  await win.webContents.executeJavaScript(`document.querySelector('${NOTES}').scrollTop = 100`);
  await settle(win);
  const place = await win.webContents.executeJavaScript(`(() => {
    const notes = document.querySelector('${NOTES}').getBoundingClientRect();
    const row = document.getElementById('update-popover-changes').getBoundingClientRect();
    return { left: notes.left + 20, right: notes.right - 20, rowTop: row.top, bottom: notes.bottom, page: innerHeight };
  })()`);
  const picture = await takePicture(win);
  const size = picture.getSize();
  const pixels = picture.toBitmap();
  const scale = size.height / place.page;
  const isRed = (x, y) => { const at = (y * size.width + x) * 4; return pixels[at + 2] > 70 && pixels[at + 1] < 40; };
  const countRed = (from, to) => {
    let rows = 0;
    for (let y = Math.max(0, Math.floor(from * scale)); y < Math.min(size.height, Math.ceil(to * scale)); y += 1) {
      const x = Math.round(((place.left + place.right) / 2) * scale);
      if (isRed(x, y)) rows += 1;
    }
    return rows;
  };
  return { zoom, height, above: countRed(place.rowTop - 30, place.rowTop - 5), below: countRed(place.rowTop + 5, place.bottom + 2) };
}

app.whenReady().then(async () => {
  const win = new BrowserWindow({
    width: 1000, height: 800, useContentSize: true, show: false, paintWhenInitiallyHidden: true,
    webPreferences: { backgroundThrottling: false, offscreen: true, contextIsolation: false, preload: path.join(__dirname, 'history-detail-renderer-preload.js') },
  });
  win.webContents.setAudioMuted(true);
  const result = { notes: [] };
  try {
    await win.loadFile(path.join(renderer, 'index.html'));
    await win.webContents.insertCSS(`${LOW_FONT} .update-popover { animation: none !important; }
      #update-popover-notes-summary * { color: #f00 !important; background: #f00 !important; }`);
    await win.webContents.executeJavaScript("document.fonts.load('13px Low').then(() => { document.getElementById('loading-screen')?.remove(); })");
    result.buttons = await win.webContents.executeJavaScript(`(${measureButtons})()`);
    await win.webContents.executeJavaScript(`updateUiState = {
      mode: 'in-app', currentVersion: '1.0.0', availableVersion: '2.0.0', status: 'available',
      releaseNotes: ${JSON.stringify(`- ${'word '.repeat(60)}\n`.repeat(6))}, releaseChanges: 'Everything',
    }; renderUpdateUi(); document.getElementById('update-popover').hidden = false;`);
    for (const [zoom, height] of JSON.parse(process.env.AVANEVIS_TEST_SIZES)) result.notes.push(await findNotesBelowRow(win, zoom, height));
  } catch (error) {
    result.error = error?.stack || String(error);
  }
  process.stdout.write(`\nTEXT_PLACE_RESULT ${JSON.stringify(result)}\n`);
  app.exit(result.error ? 1 : 0);
});
