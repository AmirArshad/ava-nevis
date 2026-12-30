'use strict';

// A mistake in these files ends the run at once, not after its time limit.
process.once('uncaughtException', (error) => { console.error(error); process.exit(1); });

/** Runs the journeys of the recording-view-*journeys.js files in the real page and prints what each one saw. */

const { app, BrowserWindow, ipcMain } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const viewJourneys = require('./recording-view-journeys');
const pressJourneys = require('./recording-view-press-journeys');
const accessJourneys = require('./recording-view-access-journeys');
const languageJourneys = require('./recording-view-language-journeys');

const journeys = { ...viewJourneys, ...pressJourneys, ...accessJourneys, ...languageJourneys };
const tools = Object.values({ ...viewJourneys.tools, ...pressJourneys.tools, ...accessJourneys.tools, ...languageJourneys.tools });

/** All at once, the pages of a computer with few processors wait for each other, and the sound with them. */
const WINDOWS_AT_ONCE = 6;

/** A minute of silence, so that nothing can be heard and the player still has a real file. */
function writeSilence(file) {
  const rate = 8000;
  const data = Buffer.alloc(rate * 60, 128);
  const header = Buffer.alloc(44);
  header.write('RIFF', 0); header.writeUInt32LE(36 + data.length, 4); header.write('WAVEfmt ', 8);
  header.writeUInt32LE(16, 16); header.writeUInt16LE(1, 20); header.writeUInt16LE(1, 22);
  header.writeUInt32LE(rate, 24); header.writeUInt32LE(rate, 28); header.writeUInt16LE(1, 32); header.writeUInt16LE(8, 34);
  header.write('data', 36); header.writeUInt32LE(data.length, 40);
  fs.writeFileSync(file, Buffer.concat([header, data]));
}

/** One journey in a window of its own. */
async function runJourney(name, journey) {
  const win = new BrowserWindow({
    show: false,
    width: journey.size?.[0] || 1280,
    height: journey.size?.[1] || 900,
    webPreferences: {
      backgroundThrottling: false, offscreen: true, contextIsolation: false, sandbox: false,
      // Its own storage: a log that one journey opens must not be open in the next page that starts.
      partition: name,
      preload: path.join(__dirname, 'recording-view-preload.js'),
    },
  });
  win.webContents.setAudioMuted(true);
  win.webContents.on('console-message', (details) => {
    if (details.level === 'error') process.stderr.write(`${name}: ${details.message}\n`);
  });
  await win.loadFile(path.join(__dirname, '../../src/renderer/index.html'));
  win.webContents.debugger.attach('1.3');
  // Without it a hidden window reports no focus and no blur, and leaving a field is what saves it.
  await win.webContents.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true });
  // Windows makes no window wider than its screen, and the screen of a test computer can be 1,024 pixels.
  const [width, height] = journey.size || [];
  if (width > 1280) await win.webContents.debugger.sendCommand('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
  const seen = await win.webContents.executeJavaScript(`
    ${tools.map((tool) => tool.toString()).join('\n')}
    startPage().then(${journey.toString()}).catch((error) => ({ error: error.stack }))
  `, true);
  win.destroy();
  return seen;
}

ipcMain.handle('test-input', (event, method, params) => event.sender.debugger.sendCommand(method, params));
app.commandLine.appendSwitch('mute-audio');
// The sound goes on by a clock of its own, also where no speaker is.
app.commandLine.appendSwitch('disable-audio-output');
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
app.whenReady().then(async () => {
  const result = {};
  try {
    const audio = path.join(app.getPath('userData'), 'silence.wav');
    writeSilence(audio);
    process.env.AVANEVIS_TEST_RECORDING_URL = pathToFileURL(audio).href;
    // JOURNEYS: only those whose name fits, while one of them is being worked on.
    const only = new RegExp(process.env.JOURNEYS || '');
    const waiting = Object.entries(journeys).filter(([name]) => only.test(name));
    const runNext = async () => {
      for (let next = waiting.shift(); next; next = waiting.shift()) result[next[0]] = await runJourney(...next);
    };
    await Promise.all(Array.from({ length: WINDOWS_AT_ONCE }, runNext));
  } catch (error) {
    result.error = error.stack || String(error);
  }
  process.stdout.write(`\nRECORDING_VIEW_RESULT ${JSON.stringify(result)}\n`);
  app.exit(0);
});
app.on('window-all-closed', () => {});
