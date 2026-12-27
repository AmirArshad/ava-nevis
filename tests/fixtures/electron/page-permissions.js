'use strict';

/**
 * Opens the real page in the window of src/main/app-window.js, hidden, and tries what the page needs and
 * what it does not need. The microphone is the made-up one of Chromium. Prints one PAGE_PERMISSIONS line.
 */

const { app, BrowserWindow, Menu, clipboard, dialog } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { createAppWindow } = require('../../../src/main/app-window');

app.commandLine.appendSwitch('use-fake-device-for-media-stream');
app.commandLine.appendSwitch('mute-audio');

/** One second of silence. */
function writeWav(file) {
  const samples = 16000;
  const wav = Buffer.alloc(44 + samples * 2);
  wav.write('RIFF', 0);
  wav.writeUInt32LE(36 + samples * 2, 4);
  wav.write('WAVEfmt ', 8);
  [[16, 16, 4], [1, 20, 2], [1, 22, 2], [samples, 24, 4], [samples * 2, 28, 4], [2, 32, 2], [16, 34, 2]]
    .forEach(([value, at, bytes]) => wav.writeUIntLE(value, at, bytes));
  wav.write('data', 36);
  wav.writeUInt32LE(samples * 2, 40);
  fs.writeFileSync(file, wav);
}

const IN_PAGE = `(async (audioUrl) => {
  const outcome = (promise) => Promise.race([
    promise.then(() => 'allowed', (error) => error.name),
    new Promise((resolve) => setTimeout(resolve, 5000, 'no answer')),
  ]);
  const result = {};

  // The level display: names of the microphones, one chosen by its ID, and a sound that is heard.
  const first = await navigator.mediaDevices.getUserMedia({ audio: true });
  first.getTracks().forEach((track) => track.stop());
  const microphones = (await navigator.mediaDevices.enumerateDevices()).filter(({ kind }) => kind === 'audioinput');
  result.namedMicrophones = microphones.length > 0 && microphones.every(({ label }) => label !== '');
  const { deviceId } = microphones.at(-1);
  const stream = await navigator.mediaDevices.getUserMedia({ audio: { deviceId: { exact: deviceId } } });
  const context = new AudioContext();
  const analyser = context.createAnalyser();
  context.createMediaStreamSource(stream).connect(analyser);
  const samples = new Float32Array(analyser.fftSize);
  result.heard = false;
  for (let tries = 0; tries < 100 && !result.heard; tries += 1) {
    await new Promise((resolve) => setTimeout(resolve, 30));
    analyser.getFloatTimeDomainData(samples);
    result.heard = samples.some((sample) => Math.abs(sample) > 0.01);
  }
  stream.getTracks().forEach((track) => track.stop());

  const player = new Audio(audioUrl);
  await player.play();
  await new Promise((resolve) => { player.onended = resolve; setTimeout(resolve, 5000); });
  result.played = player.ended;

  result.camera = await outcome(navigator.mediaDevices.getUserMedia({ video: true }));
  result.cameraWithMicrophone = await outcome(navigator.mediaDevices.getUserMedia({ video: true, audio: true }));
  result.readClipboard = await outcome(navigator.clipboard.readText());
  result.notifications = await Notification.requestPermission();
  result.place = (await navigator.permissions.query({ name: 'geolocation' })).state;
  return result;
})`;

async function run() {
  const appState = {};
  createAppWindow({
    app, Menu, dialog, appState,
    BrowserWindow: class extends BrowserWindow { constructor(options) { super({ ...options, show: false }); } },
    dirname: path.join(__dirname, '../../../src'), distributionMode: {}, showMainWindow() {}, getWindowIconPath: () => null,
    isDevToolsEnabled: () => false, openTrustedExternalUrl: async () => {}, ensureUpdaterService: async () => null,
  }).createWindow();
  const page = appState.mainWindow.webContents;
  await new Promise((resolve) => { page.once('did-finish-load', resolve); });
  page.debugger.attach('1.3');
  // Copy works only in a page that has the focus.
  await page.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true });

  const wav = path.join(app.getPath('userData'), 'silence.wav');
  writeWav(wav);
  const result = await page.executeJavaScript(`${IN_PAGE}(${JSON.stringify(pathToFileURL(wav).href)})`, true);

  // Never over something that a person copied.
  if ((await clipboard.read()).every(({ types }) => types.length === 0)) {
    result.copy = await page.executeJavaScript("navigator.clipboard.writeText('copied by the page').then(() => 'allowed', (error) => error.name)", true);
    // The page is told before the text is there.
    for (let tries = 0; tries < 40 && !result.copied; tries += 1) {
      await new Promise((resolve) => { setTimeout(resolve, 50); });
      result.copied = await clipboard.readText();
    }
    clipboard.clear();
  } else {
    result.copy = 'not tried';
  }
  return result;
}

app.whenReady().then(run).catch((error) => ({ error: String(error && error.stack || error) })).then((result) => {
  process.stdout.write(`PAGE_PERMISSIONS ${JSON.stringify(result)}\n`, () => app.exit(0));
});
