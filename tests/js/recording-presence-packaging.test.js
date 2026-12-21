'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { readAppSource } = require('./renderer-source-helpers');

const pkg = require('../../package.json');
const ROOT = path.join(__dirname, '..', '..');

test('recording presence resources preserve app identity', () => {
  assert.equal(pkg.build.productName, 'AvaNevis');
  assert.equal(pkg.build.appId, 'com.avanevis.app');
  // Start/Spotlight search labels may be descriptive; storage/installer identity stays AvaNevis.
  assert.equal(pkg.build.nsis.shortcutName, 'AvaNevis Audio Recorder & Transcriber');
  assert.match(pkg.description, /audio recorder.*transcriber/i);
  assert.match(
    pkg.build.mac.extendInfo.CFBundleDisplayName,
    /AvaNevis.*Audio.*Recorder.*Transcriber/i,
  );
  assert.ok(pkg.build.extraResources.some((entry) => entry.to === 'recording-overlay.png'));
  for (const name of ['iconRecording.png', 'iconRecording@2x.png']) {
    assert.ok(pkg.build.extraResources.some((entry) => entry.to === name));
  }
  assert.equal(
    pkg.build.extraResources.some((entry) => String(entry.to || '').includes('Glow')),
    false,
  );
});

test('recording presence PNG assets exist and are non-empty', () => {
  for (const name of ['recording-overlay.png', 'iconRecording.png', 'iconRecording@2x.png']) {
    const filePath = path.join(ROOT, 'build', name);
    assert.ok(fs.existsSync(filePath), `missing ${name}`);
    const bytes = fs.readFileSync(filePath);
    assert.ok(bytes.length > 50, `${name} too small`);
    assert.equal(bytes[0], 0x89);
    assert.equal(bytes.toString('ascii', 1, 4), 'PNG');
  }
  // Overlay must be HiDPI-friendly (not a 16x16 upscale source).
  const overlay = fs.readFileSync(path.join(ROOT, 'build', 'recording-overlay.png'));
  const overlayWidth = overlay.readUInt32BE(16);
  const overlayHeight = overlay.readUInt32BE(20);
  assert.ok(overlayWidth >= 32 && overlayHeight >= 32, `overlay too small: ${overlayWidth}x${overlayHeight}`);
});

test('main process pins a stable Windows toast activator CLSID', () => {
  const mainSource = fs.readFileSync(path.join(ROOT, 'src', 'main.js'), 'utf8');
  assert.match(mainSource, /AVANEVIS_TOAST_ACTIVATOR_CLSID\s*=\s*'\{[0-9A-Fa-f-]{36}\}'/);
  assert.match(mainSource, /setToastActivatorCLSID/);
  assert.match(mainSource, /setAppUserModelId\('com\.avanevis\.app'\)|AVANEVIS_APP_USER_MODEL_ID/);
  assert.match(mainSource, /requestSingleInstanceLock/);
});

test('uninstaller removes the Electron toast shortcut and CLSID it cannot otherwise see', () => {
  const mainSource = fs.readFileSync(path.join(ROOT, 'src', 'main.js'), 'utf8');
  const installerSource = fs.readFileSync(path.join(ROOT, 'build', 'installer.nsh'), 'utf8');
  const mainClsid = mainSource.match(/AVANEVIS_TOAST_ACTIVATOR_CLSID\s*=\s*'(\{[0-9A-Fa-f-]{36}\})'/);
  const nsisClsid = installerSource.match(/!define AVANEVIS_TOAST_ACTIVATOR_CLSID "(\{[0-9A-Fa-f-]{36}\})"/);
  assert.ok(mainClsid && nsisClsid, 'expected the toast CLSID in src/main.js and build/installer.nsh');
  assert.equal(nsisClsid[1].toUpperCase(), mainClsid[1].toUpperCase());

  const macro = installerSource.match(/!macro customUnInstall([\s\S]*?)!macroend/);
  assert.ok(macro, 'expected customUnInstall in build/installer.nsh');
  // Electron names its shortcut after the exe ProductName, not nsis.shortcutName.
  assert.match(macro[1], /\$\{ifNot\} \$\{isUpdated\}/);
  assert.match(macro[1], /Delete "\$SMPROGRAMS\\\$\{PRODUCT_NAME\}\.lnk"/);
  assert.match(macro[1], /DeleteRegKey HKCU "Software\\Classes\\CLSID\\\$\{AVANEVIS_TOAST_ACTIVATOR_CLSID\}"/);
  assert.notEqual(pkg.build.nsis.shortcutName, pkg.build.productName);
});

test('installer artifactName stays aligned with updater INSTALLER_NAME_TOKEN', () => {
  assert.equal(pkg.build.productName, 'AvaNevis');
  assert.equal(pkg.build.artifactName, '${productName}-Setup-${version}.${ext}');

  const updaterSource = fs.readFileSync(path.join(ROOT, 'src', 'updater.js'), 'utf8');
  const tokenMatch = updaterSource.match(/INSTALLER_NAME_TOKEN\s*=\s*'([^']+)'/);
  assert.ok(tokenMatch, 'expected INSTALLER_NAME_TOKEN in src/updater.js');
  assert.equal(tokenMatch[1], 'AvaNevis-Setup-');
  assert.equal(`${pkg.build.productName}-Setup-`, tokenMatch[1]);
});

test('createWindow refreshes presence after window recreation', () => {
  // The window and the services are properties of appState.
  const mainSource = fs.readFileSync(path.join(ROOT, 'src', 'main.js'), 'utf8').replaceAll('appState.', '');

  // showMainWindow must recreate a destroyed BrowserWindow before show/focus.
  assert.match(
    mainSource,
    /function showMainWindow\(\) \{[\s\S]*?if \(!mainWindow \|\| mainWindow\.isDestroyed\(\)\) \{\s*createWindow\(\);/,
  );

  // createWindow itself must re-apply overlay/Dock for an in-progress capture.
  const windowSource = fs.readFileSync(path.join(ROOT, 'src', 'main', 'app-window.js'), 'utf8').replaceAll('appState.', '');
  assert.match(
    windowSource,
    /function createWindow\(\) \{[\s\S]*?recordingPresenceService\.refreshPresentation\(\);/,
  );
});

test('renderer init finally hydrates recording state after partial init failure', () => {
  const appSource = readAppSource();

  assert.match(
    appSource,
    /async function ensureRecordingHydration\(\) \{[\s\S]*?await hydrateRecordingStateFromMain\(\);/,
  );
  assert.match(
    appSource,
    /async function init\(\) \{[\s\S]*?\} finally \{\s*(?:\/\/[^\n]*\n\s*)*isInitializing = false;\s*await ensureRecordingHydration\(\);\s*\}/,
  );
});
