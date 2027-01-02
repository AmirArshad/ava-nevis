'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');

const { makeTempDir } = require('./temp-dir');
const {
  DEFAULT_RELEASES_URL,
  isMacAppDeveloperIdSigned,
  resolveUpdateMode,
  buildManualInstallCommand,
  sanitizeUpdaterError,
  createUpdaterService,
} = require('../../src/main/updater-service');

const EXPECTED_UPDATE_STATE_KEYS = [
  'allowsSelfUpdate',
  'autoCheck',
  'autoDownload',
  'availableVersion',
  'currentVersion',
  'downloadUrl',
  'error',
  'installOnNextQuit',
  'installerName',
  'lastCheckedAt',
  'manualCheck',
  'manualInstallCommand',
  'manualPackageKind',
  'mode',
  'progress',
  'releaseChanges',
  'releaseDate',
  'releaseNotes',
  'releaseUrl',
  'seq',
  'status',
  'storeChannel',
];

function createFakeAutoUpdater() {
  const emitter = new EventEmitter();
  emitter.autoDownload = true;
  emitter.autoInstallOnAppQuit = true;
  emitter.allowPrerelease = true;
  emitter.allowDowngrade = true;
  emitter.checkCalls = 0;
  emitter.downloadCalls = [];
  emitter.quitAndInstallCalls = [];

  emitter.checkForUpdates = async () => {
    emitter.checkCalls += 1;
    emitter.emit('checking-for-update');
    return null;
  };

  emitter.downloadUpdate = (token) => {
    emitter.downloadCalls.push(token);
    return new Promise((resolve, reject) => {
      emitter._resolveDownload = resolve;
      emitter._rejectDownload = reject;
    });
  };

  emitter.quitAndInstall = (isSilent, isForceRunAfter) => {
    emitter.quitAndInstallCalls.push({ isSilent, isForceRunAfter });
  };

  return emitter;
}

class FakeCancellationToken {
  constructor() {
    this.cancelled = false;
    this.cancelCount = 0;
  }

  cancel() {
    this.cancelled = true;
    this.cancelCount += 1;
  }
}

function makeTempUserData() {
  return makeTempDir('avanevis-updater-test-');
}

test('without the updater of Electron a new version is only announced, on every system', () => {
  for (const [platform, more] of [['win32'], ['darwin', { macAppDeveloperIdSigned: true }], ['linux', { env: { APPIMAGE: '/tmp/a.AppImage' } }]]) {
    const found = resolveUpdateMode({ isPackaged: true, platform, ...more, canInstall: false });
    assert.deepEqual(found, { mode: 'manual-package', manualPackageKind: null });
  }
});

test('resolveUpdateMode detects dev, win32, darwin, Linux AppImage, pacman, deb, and appimage', () => {
  assert.deepEqual(
    resolveUpdateMode({ isPackaged: false, platform: 'win32' }),
    { mode: 'dev-unpackaged', manualPackageKind: null },
  );
  assert.deepEqual(
    resolveUpdateMode({ isPackaged: true, platform: 'win32' }),
    { mode: 'in-app', manualPackageKind: null },
  );
  assert.deepEqual(
    resolveUpdateMode({ isPackaged: true, platform: 'darwin', macAppDeveloperIdSigned: true }),
    { mode: 'in-app', manualPackageKind: null },
  );
  assert.deepEqual(
    resolveUpdateMode({ isPackaged: true, platform: 'darwin', macAppDeveloperIdSigned: false }),
    { mode: 'manual-package', manualPackageKind: 'dmg' },
  );
  assert.deepEqual(
    resolveUpdateMode({ isPackaged: true, platform: 'linux', env: { APPIMAGE: '/tmp/AvaNevis.AppImage' } }),
    { mode: 'in-app', manualPackageKind: null },
  );
  assert.deepEqual(
    resolveUpdateMode({ isPackaged: true, platform: 'linux', env: { APPIMAGE: '1' }, osReleaseText: 'ID=arch\n' }),
    { mode: 'manual-package', manualPackageKind: 'pacman' },
  );
  assert.deepEqual(
    resolveUpdateMode({ isPackaged: true, platform: 'linux', env: { APPIMAGE: './AvaNevis.AppImage' }, osReleaseText: 'ID=ubuntu\n' }),
    { mode: 'manual-package', manualPackageKind: 'deb' },
  );
  assert.deepEqual(
    resolveUpdateMode({ isPackaged: true, platform: 'linux', env: { APPIMAGE: '/tmp/AvaNevis.AppImage\0evil' }, osReleaseText: 'ID=steamos\n' }),
    { mode: 'manual-package', manualPackageKind: 'appimage' },
  );
  assert.deepEqual(
    resolveUpdateMode({ isPackaged: true, platform: 'linux', env: {}, osReleaseText: 'ID=cachyos\nID_LIKE=arch\n' }),
    { mode: 'manual-package', manualPackageKind: 'pacman' },
  );
  assert.deepEqual(
    resolveUpdateMode({ isPackaged: true, platform: 'linux', env: {}, osReleaseText: 'ID=ubuntu\nID_LIKE=debian\n' }),
    { mode: 'manual-package', manualPackageKind: 'deb' },
  );
  assert.deepEqual(
    resolveUpdateMode({ isPackaged: true, platform: 'linux', env: {}, osReleaseText: 'ID=steamos\nID_LIKE=arch\n' }),
    { mode: 'manual-package', manualPackageKind: 'appimage' },
  );
});

test('buildManualInstallCommand strictly validates installer filename and rejects injection', () => {
  assert.equal(
    buildManualInstallCommand('AvaNevis-Setup-3.1.0.pkg.tar.zst', 'pacman'),
    'sudo pacman -U ~/Downloads/AvaNevis-Setup-3.1.0.pkg.tar.zst',
  );
  assert.equal(
    buildManualInstallCommand('AvaNevis-Setup-3.1.0-rc.1.deb', 'deb'),
    'sudo apt install ~/Downloads/AvaNevis-Setup-3.1.0-rc.1.deb',
  );
  assert.equal(buildManualInstallCommand('AvaNevis-Setup-3.1.0.AppImage', 'appimage'), null);
  assert.equal(buildManualInstallCommand('AvaNevis-Setup-3.1.0.AppImage', 'pacman'), null);
  assert.equal(buildManualInstallCommand('AvaNevis-Setup-3.1.0.pkg.tar.zst; rm -rf /', 'pacman'), null);
  assert.equal(buildManualInstallCommand('../AvaNevis-Setup-3.1.0.deb', 'deb'), null);
  assert.equal(buildManualInstallCommand('evil.deb', 'deb'), null);
  assert.equal(buildManualInstallCommand(null, 'pacman'), null);
});

test('isMacAppDeveloperIdSigned distinguishes Developer ID from ad-hoc signatures and errors', () => {
  assert.equal(isMacAppDeveloperIdSigned({ platform: 'win32', resourcesPath: '/Applications/AvaNevis.app/Contents/Resources' }), false);

  assert.equal(
    isMacAppDeveloperIdSigned({
      platform: 'darwin',
      resourcesPath: '/Applications/AvaNevis.app/Contents/Resources',
      spawnSync: (cmd, args) => {
        assert.equal(cmd, '/usr/bin/codesign');
        assert.deepEqual(args, ['-dv', '--verbose=4', '/Applications/AvaNevis.app']);
        return {
          status: 0,
          stdout: '',
          stderr: 'Executable=/Applications/AvaNevis.app/Contents/MacOS/AvaNevis\nAuthority=Developer ID Application: AvaNevis (TEAM123)\n',
        };
      },
    }),
    true,
  );

  assert.equal(
    isMacAppDeveloperIdSigned({
      platform: 'darwin',
      resourcesPath: '/Applications/AvaNevis.app/Contents/Resources',
      spawnSync: () => ({
        status: 0,
        stdout: '',
        stderr: 'Executable=/Applications/AvaNevis.app/Contents/MacOS/AvaNevis\nSignature=adhoc\n',
      }),
    }),
    false,
  );

  assert.equal(
    isMacAppDeveloperIdSigned({
      platform: 'darwin',
      resourcesPath: '/Applications/AvaNevis.app/Contents/Resources',
      spawnSync: () => ({ status: 1, stdout: '', stderr: 'code object is not signed at all' }),
    }),
    false,
  );
});

test('ad-hoc macOS build uses manual .dmg download mode without Squirrel.Mac', async () => {
  const userDataPath = makeTempUserData();
  const openedUrls = [];

  const service = createUpdaterService({
    app: { isPackaged: true, getVersion: () => '3.0.0' },
    platform: 'darwin',
    macAppDeveloperIdSigned: false,
    userDataPath,
    checkManualRelease: async () => ({
      version: '3.1.0',
      releaseUrl: 'https://github.com/AmirArshad/ava-nevis/releases/tag/v3.1.0',
      downloadUrl: 'https://github.com/AmirArshad/ava-nevis/releases/download/v3.1.0/AvaNevis-Setup-3.1.0.dmg',
      installerName: 'AvaNevis-Setup-3.1.0.dmg',
      releaseDate: '2026-11-21T00:00:00Z',
      releaseNotes: 'macOS release',
    }),
    openDownloadPage: async (url) => {
      openedUrls.push(url);
    },
  });

  const checked = await service.checkForUpdates({ manual: true });
  assert.equal(checked.mode, 'manual-package');
  assert.equal(checked.manualPackageKind, 'dmg');
  assert.equal(checked.status, 'manual-required');
  assert.equal(checked.manualInstallCommand, null);

  const downloadRes = await service.downloadUpdate();
  assert.equal(downloadRes.ok, true);
  assert.deepEqual(openedUrls, [
    'https://github.com/AmirArshad/ava-nevis/releases/download/v3.1.0/AvaNevis-Setup-3.1.0.dmg',
  ]);
});

test('ad-hoc macOS manual check propagates GitHub errors as status=error instead of up-to-date', async () => {
  const userDataPath = makeTempUserData();
  const receivedOptions = [];

  const service = createUpdaterService({
    app: { isPackaged: true, getVersion: () => '3.0.0' },
    platform: 'darwin',
    macAppDeveloperIdSigned: false,
    userDataPath,
    checkManualRelease: async (options) => {
      receivedOptions.push(options);
      throw new Error('GitHub API returned 503: Service Unavailable');
    },
    log: { warn: () => {} },
  });

  const checked = await service.checkForUpdates({ manual: true });
  assert.deepEqual(receivedOptions, [{ throwOnError: true }]);
  assert.equal(checked.status, 'error');
  assert.ok(checked.error);
  assert.match(checked.error.message, /GitHub API returned 503/);
  assert.equal(checked.error.step, 'check');
});

test('both ways to an update give the notes for this system, and a new check without an update takes them away', async () => {
  const body = '## In short\n\n- For all.\n- **macOS:** Mac only.\n- **Linux:** Linux only.\n\n## All changes\n\n- Everything.\n';
  const manual = createUpdaterService({
    app: { isPackaged: true, getVersion: () => '3.0.0' }, platform: 'linux', env: {}, osReleaseText: 'ID=arch\n',
    userDataPath: makeTempUserData(),
    checkManualRelease: async () => ({ version: '3.2.0', releaseNotes: `### Downloads\n\n- An installer\n\n${body}` }),
  });
  const found = await manual.checkForUpdates({ manual: true });
  assert.deepEqual([found.releaseNotes, found.releaseChanges], ['**In short**\n\n- For all.\n- **Linux:** Linux only.', '- Everything.']);
  manual.dispose();

  const updater = createFakeAutoUpdater();
  const service = createUpdaterService({
    app: { isPackaged: true, getVersion: () => '3.0.0' }, platform: 'win32', userDataPath: makeTempUserData(),
    autoUpdater: updater, CancellationToken: FakeCancellationToken,
  });
  const notes = () => [service.getState().releaseNotes, service.getState().releaseChanges];
  const info = { version: '3.2.0', releaseNotes: '**In short**\n\n- For all.', vendor: { allChanges: '- Everything.' } };
  updater.emit('update-available', info);
  assert.deepEqual(notes(), [info.releaseNotes, '- Everything.']);
  updater.emit('update-downloaded', { version: '3.2.0' });
  assert.deepEqual(notes(), [info.releaseNotes, '- Everything.'], 'a finished download without notes keeps them');
  updater.emit('update-downloaded', info);
  assert.deepEqual(notes(), [info.releaseNotes, '- Everything.']);
  updater.emit('update-not-available');
  assert.deepEqual(notes(), [null, null]);
  service.dispose();
});

test('preferences default to autoDownload=false, survive corrupt JSON, and persist atomically', async () => {
  const userDataPath = makeTempUserData();
  const prefsPath = path.join(userDataPath, 'updater-preferences.json');
  fs.writeFileSync(prefsPath, '{not valid json', 'utf8');

  const fakeUpdater = createFakeAutoUpdater();
  const service = createUpdaterService({
    app: { isPackaged: true, getVersion: () => '3.0.0' },
    platform: 'win32',
    userDataPath,
    autoUpdater: fakeUpdater,
    CancellationToken: FakeCancellationToken,
  });

  const initial = service.getState();
  assert.deepEqual(Object.keys(initial).sort(), EXPECTED_UPDATE_STATE_KEYS);
  assert.equal(initial.autoDownload, false);
  assert.equal(fakeUpdater.autoDownload, false);
  assert.equal(fakeUpdater.autoInstallOnAppQuit, false);
  assert.equal(fakeUpdater.allowPrerelease, false);
  assert.equal(fakeUpdater.allowDowngrade, false);

  const res = await service.setAutoDownloadUpdates(true);
  assert.equal(res.ok, true);
  assert.equal(res.autoDownload, true);
  assert.equal(fakeUpdater.autoDownload, true);
  assert.deepEqual(JSON.parse(fs.readFileSync(prefsPath, 'utf8')), { autoCheck: true, autoDownload: true });

  // No leftover .tmp files after atomic rename.
  const leftoverTmp = fs.readdirSync(userDataPath).filter((name) => name.includes('.tmp.'));
  assert.deepEqual(leftoverTmp, []);

  // Re-instantiating loads persisted preference.
  const fakeUpdater2 = createFakeAutoUpdater();
  const service2 = createUpdaterService({
    app: { isPackaged: true, getVersion: () => '3.0.0' },
    platform: 'win32',
    userDataPath,
    autoUpdater: fakeUpdater2,
    CancellationToken: FakeCancellationToken,
  });
  assert.equal(service2.getState().autoDownload, true);
  assert.equal(fakeUpdater2.autoDownload, true);
  service.dispose();
  service2.dispose();
});

test('in-app lifecycle transitions, throttled progress, cancellation, and monotonic seq', async () => {
  const userDataPath = makeTempUserData();
  const fakeUpdater = createFakeAutoUpdater();
  const pushed = [];
  let clock = 1000;

  const service = createUpdaterService({
    app: { isPackaged: true, getVersion: () => '3.0.0' },
    platform: 'darwin',
    macAppDeveloperIdSigned: true,
    userDataPath,
    autoUpdater: fakeUpdater,
    CancellationToken: FakeCancellationToken,
    sendToRenderer: (channel, payload) => pushed.push({ channel, payload }),
    now: () => clock,
  });

  await service.checkForUpdates({ manual: true });
  fakeUpdater.emit('update-available', {
    version: '3.1.0',
    releaseDate: '2026-11-20T00:00:00Z',
    releaseNotes: '## What is new\n- In-app updates',
  });

  assert.equal(service.getState().status, 'available');
  assert.equal(service.getState().availableVersion, '3.1.0');
  assert.equal(
    service.getState().releaseUrl,
    'https://github.com/AmirArshad/ava-nevis/releases/tag/v3.1.0',
  );

  // Start download
  const dlStart = await service.downloadUpdate();
  assert.equal(dlStart.ok, true);
  assert.equal(service.getState().status, 'downloading');
  assert.equal(service.getState().progress.percent, 0);
  assert.equal(fakeUpdater.downloadCalls.length, 1);

  // Progress throttling: 50ms later should be throttled, 200ms later should emit.
  const countBeforeProgress = pushed.length;
  clock += 50;
  fakeUpdater.emit('download-progress', { percent: 12, bytesPerSecond: 1000, transferred: 120, total: 1000 });
  assert.equal(pushed.length, countBeforeProgress);

  clock += 150;
  fakeUpdater.emit('download-progress', { percent: 45, bytesPerSecond: 2000, transferred: 450, total: 1000 });
  assert.equal(pushed.length, countBeforeProgress + 1);
  assert.equal(service.getState().progress.percent, 45);

  // Cancel download -> must return to 'available', NOT 'error'
  const cancelRes = await service.cancelUpdateDownload();
  assert.equal(cancelRes.ok, true);
  assert.equal(fakeUpdater.downloadCalls[0].cancelled, true);
  assert.equal(service.getState().status, 'available');
  assert.equal(service.getState().progress, null);
  assert.equal(service.getState().error, null);

  // Late rejection and error event from electron-updater after cancel must be ignored.
  fakeUpdater.emit('error', new Error('Cancelled'));
  fakeUpdater._rejectDownload(Object.assign(new Error('Cancelled'), { name: 'CancellationError' }));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(service.getState().status, 'available');
  assert.equal(service.getState().error, null);

  // Re-download and complete -> ready-to-install
  await service.downloadUpdate();
  clock += 10;
  // 100% edge always emits even within throttle window
  fakeUpdater.emit('download-progress', { percent: 100, bytesPerSecond: 2000, transferred: 1000, total: 1000 });
  assert.equal(service.getState().progress.percent, 100);

  fakeUpdater.emit('update-downloaded', { version: '3.1.0' });
  assert.equal(service.getState().status, 'ready-to-install');

  // Verify monotonic seq across all pushed snapshots
  assert.ok(pushed.length > 0);
  assert.ok(pushed.every((entry) => entry.channel === 'update-state-changed'));
  for (let i = 1; i < pushed.length; i += 1) {
    assert.ok(pushed[i].payload.seq > pushed[i - 1].payload.seq);
  }

  service.dispose();
});

test('manual-package mode validates URLs, builds safe install command, and opens download page', async () => {
  const userDataPath = makeTempUserData();
  const openedUrls = [];

  const service = createUpdaterService({
    app: { isPackaged: true, getVersion: () => '3.0.0' },
    platform: 'linux',
    env: {},
    osReleaseText: 'ID=arch\n',
    userDataPath,
    checkManualRelease: async () => ({
      version: '3.2.0',
      releaseUrl: 'https://github.com/AmirArshad/ava-nevis/releases/tag/v3.2.0',
      downloadUrl: 'https://evil.example.com/malware.pkg.tar.zst',
      releaseNotes: 'Linux release',
      releaseDate: '2026-11-20T00:00:00Z',
      installerName: 'AvaNevis-Setup-3.2.0.pkg.tar.zst',
    }),
    openDownloadPage: async (url) => {
      openedUrls.push(url);
    },
  });

  const checked = await service.checkForUpdates({ manual: true });
  assert.equal(checked.mode, 'manual-package');
  assert.equal(checked.manualPackageKind, 'pacman');
  assert.equal(checked.status, 'manual-required');
  assert.equal(checked.availableVersion, '3.2.0');
  // Untrusted downloadUrl must be rejected and fall back to verified releaseUrl.
  assert.equal(
    checked.downloadUrl,
    'https://github.com/AmirArshad/ava-nevis/releases/tag/v3.2.0',
  );
  assert.equal(
    checked.manualInstallCommand,
    'sudo pacman -U ~/Downloads/AvaNevis-Setup-3.2.0.pkg.tar.zst',
  );

  const dl = await service.downloadUpdate();
  assert.equal(dl.ok, true);
  assert.deepEqual(openedUrls, ['https://github.com/AmirArshad/ava-nevis/releases/tag/v3.2.0']);

  await service.openUpdateReleasePage();
  assert.equal(openedUrls.length, 2);
  assert.equal(openedUrls[1], 'https://github.com/AmirArshad/ava-nevis/releases/tag/v3.2.0');
  service.dispose();
});

test('an answer that names another page, another repository or an odd file is not taken over', async () => {
  const PAGE = 'https://github.com/AmirArshad/ava-nevis/releases/tag/v3.2.0';
  // The last two are addresses that the app opens elsewhere, but not for an update.
  for (const url of [
    'https://evil.example.com/v3.2.0', 'https://github.com/AmirArshad/ava-nevis-other/releases/tag/v3.2.0',
    'https://github.com/sponsors/AmirArshad', 'https://developer.nvidia.com/cuda-downloads',
  ]) {
    for (const installerName of ['../AvaNevis-Setup-3.2.0.pkg.tar.zst', 'Other-3.2.0.pkg.tar.zst']) {
      const opened = [];
      const service = createUpdaterService({
        app: { isPackaged: true, getVersion: () => '3.0.0' }, platform: 'linux', env: {}, osReleaseText: 'ID=arch\n',
        userDataPath: makeTempUserData(), openDownloadPage: async (address) => { opened.push(address); },
        checkManualRelease: async () => ({ version: '3.2.0', releaseUrl: url, downloadUrl: url, installerName }),
      });
      const state = await service.checkForUpdates({ manual: true });
      assert.deepEqual([state.status, state.releaseUrl, state.downloadUrl], ['manual-required', PAGE, PAGE], url);
      assert.deepEqual([state.installerName, state.manualInstallCommand], [null, null]);
      await service.downloadUpdate();
      await service.openUpdateReleasePage();
      assert.deepEqual(opened, [PAGE, PAGE]);
      service.dispose();
    }
  }
});

test('installUpdateNow enforces recording, import, summary metadata, and AI confirmation safety gates', async () => {
  const userDataPath = makeTempUserData();
  const fakeUpdater = createFakeAutoUpdater();
  let recordingActive = false;
  let audioImportActive = false;
  let protectedSummaryWrite = false;
  let aiWorkActive = false;
  let drainedCount = 0;
  let armedCount = 0;

  const service = createUpdaterService({
    app: { isPackaged: true, getVersion: () => '3.0.0' },
    platform: 'win32',
    userDataPath,
    autoUpdater: fakeUpdater,
    CancellationToken: FakeCancellationToken,
    getQuitInterceptState: () => ({ interceptQuit: recordingActive }),
    hasActiveAudioImport: () => audioImportActive,
    hasProtectedSummaryWrite: () => protectedSummaryWrite,
    hasInFlightAiWork: () => aiWorkActive,
    drainAiWorkBeforeQuit: async () => {
      drainedCount += 1;
    },
    armUpdateQuit: () => {
      armedCount += 1;
    },
  });

  // Not ready yet
  let res = await service.installUpdateNow();
  assert.equal(res.ok, false);
  assert.equal(res.code, 'UPDATE_NOT_READY');

  // Move to ready-to-install
  fakeUpdater.emit('update-available', { version: '3.1.0' });
  fakeUpdater.emit('update-downloaded', { version: '3.1.0' });

  // Blocked by active recording
  recordingActive = true;
  res = await service.installUpdateNow();
  assert.equal(res.ok, false);
  assert.equal(res.code, 'UPDATE_BLOCKED_RECORDING');
  recordingActive = false;

  // Blocked by active audio import
  audioImportActive = true;
  res = await service.installUpdateNow();
  assert.equal(res.ok, false);
  assert.equal(res.code, 'UPDATE_BLOCKED_IMPORT_SAVE');
  audioImportActive = false;

  // Blocked by protected summary metadata write
  protectedSummaryWrite = true;
  res = await service.installUpdateNow();
  assert.equal(res.ok, false);
  assert.equal(res.code, 'UPDATE_BLOCKED_SUMMARY_FINALIZING');
  protectedSummaryWrite = false;

  // Requires confirmation when AI work is in flight
  aiWorkActive = true;
  res = await service.installUpdateNow();
  assert.equal(res.ok, false);
  assert.equal(res.code, 'UPDATE_CONFIRM_AI_INTERRUPT');
  // An export counts as work in progress too, and it does not go on after the restart.
  assert.match(res.message, /setup tasks, and exports will need to be restarted/);
  const page = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'renderer', 'index.html'), 'utf8');
  assert.ok(page.includes(res.message), 'the window asks with the same words');
  assert.equal(drainedCount, 0);
  assert.equal(armedCount, 0);

  // Confirmed AI interrupt drains, arms quit, and invokes quitAndInstall(false, true)
  res = await service.installUpdateNow({ confirmAiInterrupt: true });
  assert.equal(res.ok, true);
  assert.equal(drainedCount, 1);
  assert.equal(armedCount, 1);
  assert.deepEqual(fakeUpdater.quitAndInstallCalls, [{ isSilent: false, isForceRunAfter: true }]);
  service.dispose();
});

test('installUpdateNow aborts restart if recording starts while draining AI work', async () => {
  const userDataPath = makeTempUserData();
  const fakeUpdater = createFakeAutoUpdater();
  let recordingActive = false;
  let armedCount = 0;

  const service = createUpdaterService({
    app: { isPackaged: true, getVersion: () => '3.0.0' },
    platform: 'win32',
    userDataPath,
    autoUpdater: fakeUpdater,
    CancellationToken: FakeCancellationToken,
    getQuitInterceptState: () => ({ interceptQuit: recordingActive }),
    hasInFlightAiWork: () => true,
    drainAiWorkBeforeQuit: async () => {
      // Simulate user starting a recording during drain
      recordingActive = true;
    },
    armUpdateQuit: () => {
      armedCount += 1;
    },
  });

  fakeUpdater.emit('update-available', { version: '3.1.0' });
  fakeUpdater.emit('update-downloaded', { version: '3.1.0' });

  const res = await service.installUpdateNow({ confirmAiInterrupt: true });
  assert.equal(res.ok, false);
  assert.equal(res.code, 'UPDATE_BLOCKED_RECORDING');
  assert.equal(service.getState().status, 'ready-to-install');
  assert.equal(armedCount, 0);
  assert.equal(fakeUpdater.quitAndInstallCalls.length, 0);
  service.dispose();
});

test('registerIpcHandlers registers all 8 channels and enforces assertTrustedRendererSender', async () => {
  const userDataPath = makeTempUserData();
  const openedUrls = [];
  const service = createUpdaterService({
    app: { isPackaged: false, getVersion: () => '3.0.0' },
    userDataPath,
    checkManualRelease: async () => null,
    openDownloadPage: async (url) => openedUrls.push(url),
  });

  const handlers = {};
  const fakeIpcMain = {
    handle(channel, handler) {
      handlers[channel] = handler;
    },
  };
  const assertTrusted = (event) => {
    if (!event || !event.trusted) {
      throw new Error('Untrusted IPC sender.');
    }
  };

  service.registerIpcHandlers(fakeIpcMain, assertTrusted);

  const channels = Object.keys(handlers).sort();
  assert.deepEqual(channels, [
    'cancel-update-download',
    'check-for-updates',
    'download-update',
    'get-update-state',
    'install-update-now',
    'open-update-release-page',
    'set-auto-check-updates',
    'set-auto-download-updates',
  ]);

  // Every channel must reject untrusted senders
  for (const channel of channels) {
    await assert.rejects(
      () => handlers[channel]({ trusted: false }),
      /Untrusted IPC sender/,
    );
  }

  // Trusted calls succeed
  const state = await handlers['get-update-state']({ trusted: true });
  assert.equal(state.status, 'idle');

  const releaseRes = await handlers['open-update-release-page']({ trusted: true });
  assert.equal(releaseRes.ok, true);
  assert.deepEqual(openedUrls, [DEFAULT_RELEASES_URL]);
  service.dispose();
});

test('sanitizeUpdaterError classifies network, verification, disk, and redacts URLs', () => {
  assert.equal(sanitizeUpdaterError(new Error('getaddrinfo ENOTFOUND api.github.com')).code, 'UPDATE_NETWORK_ERROR');
  assert.equal(sanitizeUpdaterError(new Error('sha512 checksum mismatch')).code, 'UPDATE_VERIFICATION_FAILED');
  assert.equal(sanitizeUpdaterError(new Error('ENOSPC: no space left on device')).code, 'UPDATE_DISK_FULL');
  const redacted = sanitizeUpdaterError(new Error('Failed fetching https://secret.example/token=abc'));
  assert.equal(redacted.code, 'UPDATE_ERROR');
  assert.equal(redacted.message.includes('secret.example'), false);
});

test('initInAppUpdater enforces privacy contract by disabling .updaterId and stripping x-user-staging-id headers', async () => {
  const userDataPath = makeTempUserData();
  const legacyIdPath = path.join(userDataPath, '.updaterId');
  fs.writeFileSync(legacyIdPath, '11111111-2222-5333-8444-555555555555', 'utf8');

  const fakeUpdater = createFakeAutoUpdater();
  fakeUpdater.requestHeaders = {
    'x-user-staging-id': 'leaked-id',
    'X-Custom-Header': 'kept',
  };

  const service = createUpdaterService({
    app: { isPackaged: true, getVersion: () => '3.0.0' },
    platform: 'win32',
    userDataPath,
    autoUpdater: fakeUpdater,
    CancellationToken: FakeCancellationToken,
  });

  assert.equal(fs.existsSync(legacyIdPath), false, 'legacy .updaterId file must be removed');
  assert.equal(fakeUpdater.disableWebInstaller, true);
  assert.equal(fakeUpdater.forceDevUpdateConfig, false);
  assert.equal(fakeUpdater.fullChangelog, false);
  assert.equal(fakeUpdater.isUserWithinRollout(), true);
  assert.equal(await fakeUpdater.getOrCreateStagingUserId(), null);
  assert.equal(await fakeUpdater.stagingUserIdPromise.value, null);

  const computedHeaders = fakeUpdater.computeFinalHeaders({
    'x-user-staging-id': 'staging-uuid',
    'X-User-Staging-Id': 'staging-uuid-2',
    Accept: 'application/json',
  });
  assert.deepEqual(computedHeaders, {
    Accept: 'application/json',
    'X-Custom-Header': 'kept',
  });

  service.dispose();
});

test('setAutoDownloadUpdates(true) starts download immediately when an update is already available', async () => {
  const userDataPath = makeTempUserData();
  const fakeUpdater = createFakeAutoUpdater();
  const service = createUpdaterService({
    app: { isPackaged: true, getVersion: () => '3.0.0' },
    platform: 'win32',
    userDataPath,
    autoUpdater: fakeUpdater,
    CancellationToken: FakeCancellationToken,
  });

  fakeUpdater.emit('update-available', { version: '3.1.0' });
  assert.equal(service.getState().status, 'available');
  assert.equal(fakeUpdater.downloadCalls.length, 0);

  const res = await service.setAutoDownloadUpdates(true);
  assert.equal(res.ok, true);
  assert.equal(res.autoDownload, true);
  assert.equal(res.state.status, 'downloading');
  assert.equal(fakeUpdater.downloadCalls.length, 1);

  service.dispose();
});

test('cancel-then-redownload generation race and late error events never clobber active download or ready-to-install', async () => {
  const userDataPath = makeTempUserData();
  const fakeUpdater = createFakeAutoUpdater();
  const downloadRejectors = [];
  fakeUpdater.downloadUpdate = (token) => {
    fakeUpdater.downloadCalls.push(token);
    return new Promise((_resolve, reject) => {
      downloadRejectors.push(reject);
    });
  };

  const service = createUpdaterService({
    app: { isPackaged: true, getVersion: () => '3.0.0' },
    platform: 'win32',
    userDataPath,
    autoUpdater: fakeUpdater,
    CancellationToken: FakeCancellationToken,
  });

  fakeUpdater.emit('update-available', { version: '3.1.0' });

  // Start Download #1, cancel it, then immediately start Download #2 before #1 rejects.
  await service.downloadUpdate();
  await service.cancelUpdateDownload();
  assert.equal(service.getState().status, 'available');

  await service.downloadUpdate();
  assert.equal(service.getState().status, 'downloading');
  assert.equal(fakeUpdater.downloadCalls.length, 2);

  // Late rejection of Download #1 must NOT revert Download #2 back to 'available'.
  downloadRejectors[0](Object.assign(new Error('Cancelled'), { name: 'CancellationError' }));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(service.getState().status, 'downloading');

  // Complete Download #2 -> ready-to-install.
  fakeUpdater.emit('update-downloaded', { version: '3.1.0' });
  assert.equal(service.getState().status, 'ready-to-install');

  // Late error event after update-downloaded must not overwrite ready-to-install.
  fakeUpdater.emit('error', new Error('net::ERR_CONNECTION_RESET'));
  assert.equal(service.getState().status, 'ready-to-install');

  // Manual check while ready-to-install emits manualCheck=true so the UI can surface the popover.
  const prevSeq = service.getState().seq;
  const manualSnap = await service.checkForUpdates({ manual: true });
  assert.equal(manualSnap.status, 'ready-to-install');
  assert.equal(manualSnap.manualCheck, true);
  assert.ok(manualSnap.seq > prevSeq);

  service.dispose();
});

test('an update download keeps the computer awake until it ends or is cancelled', async () => {
  const held = [];
  const fakeUpdater = createFakeAutoUpdater();
  const service = createUpdaterService({
    app: { isPackaged: true, getVersion: () => '3.0.0' },
    platform: 'win32',
    userDataPath: makeTempUserData(),
    autoUpdater: fakeUpdater,
    CancellationToken: FakeCancellationToken,
    keepAwake: (work) => { held.push(work); return work; },
  });
  fakeUpdater.emit('update-available', { version: '3.1.0' });
  assert.equal(held.length, 0);
  await service.downloadUpdate();
  assert.equal(held.length, 1);
  await service.cancelUpdateDownload();
  fakeUpdater._rejectDownload(Object.assign(new Error('Cancelled'), { name: 'CancellationError' }));
  await assert.rejects(held[0]);
  assert.equal(service.getState().status, 'available');
  service.dispose();
});

test('installUpdateNow re-verifies import save and summary metadata after drain and disarms quit on failure or post-drain block', async () => {
  const userDataPath = makeTempUserData();
  const fakeUpdater = createFakeAutoUpdater();
  let audioImportActive = false;
  let protectedSummaryWrite = false;
  let shouldThrowInDrain = false;
  let armedCount = 0;
  let disarmedCount = 0;
  let drainStep = 'none';

  const service = createUpdaterService({
    app: { isPackaged: true, getVersion: () => '3.0.0' },
    platform: 'win32',
    userDataPath,
    autoUpdater: fakeUpdater,
    CancellationToken: FakeCancellationToken,
    hasActiveAudioImport: () => audioImportActive,
    hasProtectedSummaryWrite: () => protectedSummaryWrite,
    hasInFlightAiWork: () => true,
    drainAiWorkBeforeQuit: async () => {
      if (shouldThrowInDrain) {
        throw new Error('Drain failed');
      }
      if (drainStep === 'import') {
        audioImportActive = true;
      } else if (drainStep === 'summary') {
        protectedSummaryWrite = true;
      }
    },
    armUpdateQuit: () => {
      armedCount += 1;
    },
    disarmUpdateQuit: () => {
      disarmedCount += 1;
    },
  });

  fakeUpdater.emit('update-available', { version: '3.1.0' });
  fakeUpdater.emit('update-downloaded', { version: '3.1.0' });

  // 1. Audio import enters commit/save phase during drain -> blocked & disarmed.
  drainStep = 'import';
  let res = await service.installUpdateNow({ confirmAiInterrupt: true });
  assert.equal(res.ok, false);
  assert.equal(res.code, 'UPDATE_BLOCKED_IMPORT_SAVE');
  assert.equal(service.getState().status, 'ready-to-install');
  assert.equal(armedCount, 0);
  assert.equal(disarmedCount, 1);
  audioImportActive = false;

  // 2. Summary enters metadata phase during drain -> blocked & disarmed.
  drainStep = 'summary';
  res = await service.installUpdateNow({ confirmAiInterrupt: true });
  assert.equal(res.ok, false);
  assert.equal(res.code, 'UPDATE_BLOCKED_SUMMARY_FINALIZING');
  assert.equal(service.getState().status, 'ready-to-install');
  assert.equal(armedCount, 0);
  assert.equal(disarmedCount, 2);
  protectedSummaryWrite = false;

  // 3. Drain throws -> disarmed and reverted to ready-to-install.
  drainStep = 'none';
  shouldThrowInDrain = true;
  res = await service.installUpdateNow({ confirmAiInterrupt: true });
  assert.equal(res.ok, false);
  assert.equal(service.getState().status, 'ready-to-install');
  assert.equal(disarmedCount, 3);
  shouldThrowInDrain = false;

  // 4. Async error emitted after quitAndInstall is armed -> disarms wedged quit state.
  res = await service.installUpdateNow({ confirmAiInterrupt: true });
  assert.equal(res.ok, true);
  assert.equal(armedCount, 1);
  fakeUpdater.emit('error', new Error('Squirrel install error'));
  assert.equal(disarmedCount, 4);
  assert.equal(service.getState().status, 'error');
  assert.equal(service.getState().error.step, 'install');

  service.dispose();
});

test('IPC handlers validate argument types for set-auto-download-updates and install-update-now', async () => {
  const userDataPath = makeTempUserData();
  const service = createUpdaterService({
    app: { isPackaged: false, getVersion: () => '3.0.0' },
    userDataPath,
    checkManualRelease: async () => null,
  });

  const handlers = {};
  service.registerIpcHandlers(
    { handle(ch, fn) { handlers[ch] = fn; } },
    () => {},
  );

  await assert.rejects(
    () => handlers['set-auto-download-updates']({}, 'false'),
    /must be a boolean/i,
  );
  await assert.rejects(
    () => handlers['set-auto-download-updates']({}, { enabled: false }),
    /must be a boolean/i,
  );
  await assert.rejects(
    () => handlers['install-update-now']({}, null),
    /must be a plain object/i,
  );
  await assert.rejects(
    () => handlers['install-update-now']({}, []),
    /must be a plain object/i,
  );
  await assert.rejects(
    () => handlers['install-update-now']({}, { confirmAiInterrupt: 'false' }),
    /confirmAiInterrupt must be a boolean/i,
  );

  service.dispose();
});

test('cancelPendingInstall restores ready-to-install after quit cancellation without bypassing in-flight drain or non-installing states', async () => {
  const userDataPath = makeTempUserData();
  const fakeUpdater = createFakeAutoUpdater();
  let releaseDrain;
  const drainStarted = new Promise((resolve) => {
    releaseDrain = resolve;
  });
  let drainPromise = null;
  let aiActive = false;

  const service = createUpdaterService({
    app: { isPackaged: true, getVersion: () => '3.0.0' },
    platform: 'win32',
    userDataPath,
    autoUpdater: fakeUpdater,
    CancellationToken: FakeCancellationToken,
    hasInFlightAiWork: () => aiActive,
    drainAiWorkBeforeQuit: async () => {
      releaseDrain();
      await drainPromise;
    },
  });

  // Returns false before an install is pending.
  assert.equal(service.cancelPendingInstall(), false);

  fakeUpdater.emit('update-available', { version: '3.1.0' });
  fakeUpdater.emit('update-downloaded', { version: '3.1.0' });
  assert.equal(service.getState().status, 'ready-to-install');
  assert.equal(service.cancelPendingInstall(), false);

  // While installInFlight drain is still running, cancelPendingInstall() must return false.
  aiActive = true;
  let finishDrain;
  drainPromise = new Promise((resolve) => {
    finishDrain = resolve;
  });
  const firstInstallPromise = service.installUpdateNow({ confirmAiInterrupt: true });
  await drainStarted;
  assert.equal(service.getState().status, 'installing');
  assert.equal(service.cancelPendingInstall(), false);
  assert.equal(service.getState().status, 'installing');

  aiActive = false;
  finishDrain();
  const firstInstall = await firstInstallPromise;
  assert.equal(firstInstall.ok, true);
  assert.equal(service.getState().status, 'installing');
  assert.equal(fakeUpdater.quitAndInstallCalls.length, 1);

  // After quitAndInstall is armed (e.g. user cancels quit on active recording),
  // cancelPendingInstall() restores ready-to-install so subsequent checks and installs work.
  assert.equal(service.cancelPendingInstall(), true);
  assert.equal(service.getState().status, 'ready-to-install');
  assert.equal(service.getState().error, null);
  assert.equal(service.cancelPendingInstall(), false);

  const manualCheck = await service.checkForUpdates({ manual: true });
  assert.equal(manualCheck.status, 'ready-to-install');
  assert.equal(manualCheck.manualCheck, true);

  const secondInstall = await service.installUpdateNow();
  assert.equal(secondInstall.ok, true);
  assert.equal(secondInstall.state.status, 'installing');
  assert.equal(fakeUpdater.quitAndInstallCalls.length, 2);

  service.dispose();
  assert.equal(service.cancelPendingInstall(), false);
});

test('resolveUpdateMode returns store-managed for store channels and distributionMode objects', () => {
  assert.deepEqual(
    resolveUpdateMode({
      isPackaged: true,
      platform: 'win32',
      processFlags: { windowsStore: true, mas: false },
    }),
    { mode: 'store-managed', manualPackageKind: null, storeChannel: 'microsoft-store' },
  );
  assert.deepEqual(
    resolveUpdateMode({
      isPackaged: true,
      platform: 'darwin',
      processFlags: { windowsStore: false, mas: true },
    }),
    { mode: 'store-managed', manualPackageKind: null, storeChannel: 'mac-app-store' },
  );
  assert.deepEqual(
    resolveUpdateMode({
      isPackaged: true,
      platform: 'linux',
      env: { FLATPAK_ID: 'org.avanevis.AvaNevis' },
      processFlags: { windowsStore: false, mas: false },
    }),
    { mode: 'store-managed', manualPackageKind: null, storeChannel: 'flathub' },
  );
  assert.deepEqual(
    resolveUpdateMode({
      isPackaged: false,
      platform: 'linux',
      distributionMode: { isStoreBuild: true, storeChannel: 'flathub' },
    }),
    { mode: 'store-managed', manualPackageKind: null, storeChannel: 'flathub' },
  );
  assert.deepEqual(
    resolveUpdateMode({
      isPackaged: false,
      platform: 'win32',
      isStoreBuild: true,
      storeChannel: 'microsoft-store',
    }),
    { mode: 'store-managed', manualPackageKind: null, storeChannel: 'microsoft-store' },
  );
  assert.deepEqual(
    resolveUpdateMode({
      isPackaged: true,
      platform: 'win32',
      distributionMode: { isStoreBuild: false, storeChannel: 'direct' },
    }),
    { mode: 'in-app', manualPackageKind: null },
  );
});

test('createUpdaterService in store-managed mode suppresses autoUpdater, timers, network, FS, and URL side effects', async () => {
  const userDataPath = makeTempUserData();
  const prefsPath = path.join(userDataPath, 'updater-preferences.json');
  fs.writeFileSync(prefsPath, JSON.stringify({ autoDownload: true }), 'utf8');

  const fakeUpdater = createFakeAutoUpdater();
  let manualCheckCalls = 0;
  let openPageCalls = 0;
  const pushed = [];

  const service = createUpdaterService({
    app: { isPackaged: true, getVersion: () => '3.0.0' },
    platform: 'win32',
    distributionMode: { isStoreBuild: true, storeChannel: 'microsoft-store' },
    userDataPath,
    autoUpdater: fakeUpdater,
    CancellationToken: FakeCancellationToken,
    checkManualRelease: async () => {
      manualCheckCalls += 1;
      return { version: '9.9.9' };
    },
    openDownloadPage: async () => {
      openPageCalls += 1;
    },
    sendToRenderer: (channel, payload) => pushed.push({ channel, payload }),
    startupDelayMs: 10,
    periodicIntervalMs: 15,
  });

  const initialState = service.getState();
  assert.deepEqual(Object.keys(initialState).sort(), EXPECTED_UPDATE_STATE_KEYS);
  assert.equal(initialState.mode, 'store-managed');
  assert.equal(initialState.storeChannel, 'microsoft-store');
  assert.equal(initialState.allowsSelfUpdate, false);
  assert.equal(initialState.autoDownload, false);
  assert.equal(initialState.status, 'idle');
  // autoUpdater must never have listeners or config mutated
  assert.equal(fakeUpdater.listenerCount('checking-for-update'), 0);
  assert.equal(fakeUpdater.autoInstallOnAppQuit, true);

  service.startPeriodicChecks();
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(manualCheckCalls, 0);
  assert.equal(fakeUpdater.checkCalls, 0);

  const checkRes = await service.checkForUpdates({ manual: true });
  assert.equal(checkRes.mode, 'store-managed');
  assert.equal(checkRes.status, 'idle');
  assert.equal(checkRes.manualCheck, false);
  assert.equal(manualCheckCalls, 0);
  assert.equal(fakeUpdater.checkCalls, 0);

  const dlRes = await service.downloadUpdate();
  assert.equal(dlRes.ok, false);
  assert.equal(dlRes.blocked, true);
  assert.equal(dlRes.code, 'STORE_MANAGED_UPDATES');
  assert.equal(dlRes.mode, 'store-managed');
  assert.equal(dlRes.storeChannel, 'microsoft-store');
  assert.equal(dlRes.allowsSelfUpdate, false);
  assert.match(dlRes.message, /Microsoft Store/);
  assert.equal(openPageCalls, 0);
  assert.equal(fakeUpdater.downloadCalls.length, 0);

  const cancelRes = await service.cancelUpdateDownload();
  assert.equal(cancelRes.ok, false);
  assert.equal(cancelRes.blocked, true);
  assert.equal(cancelRes.code, 'STORE_MANAGED_UPDATES');

  await assert.rejects(() => service.installUpdateNow(null), /must be a plain object/i);
  const installRes = await service.installUpdateNow();
  assert.equal(installRes.ok, false);
  assert.equal(installRes.blocked, true);
  assert.equal(installRes.code, 'STORE_MANAGED_UPDATES');
  assert.equal(fakeUpdater.quitAndInstallCalls.length, 0);

  await assert.rejects(() => service.setAutoDownloadUpdates('true'), /must be a boolean/i);
  const autoDlRes = await service.setAutoDownloadUpdates(true);
  assert.equal(autoDlRes.ok, false);
  assert.equal(autoDlRes.blocked, true);
  assert.equal(autoDlRes.code, 'STORE_MANAGED_UPDATES');
  assert.equal(autoDlRes.autoDownload, false);
  assert.equal(initialState.autoCheck, false);
  await assert.rejects(() => service.setAutoCheckUpdates('false'), /must be a boolean/i);
  for (const enabled of [false, true]) {
    const autoCheckRes = await service.setAutoCheckUpdates(enabled);
    assert.equal(autoCheckRes.ok, false);
    assert.equal(autoCheckRes.blocked, true);
    assert.equal(autoCheckRes.code, 'STORE_MANAGED_UPDATES');
    assert.equal(autoCheckRes.autoCheck, false);
    assert.equal(autoCheckRes.state.autoCheck, false);
  }
  assert.deepEqual(JSON.parse(fs.readFileSync(prefsPath, 'utf8')), { autoDownload: true });

  const openRes = await service.openUpdateReleasePage();
  assert.equal(openRes.ok, false);
  assert.equal(openRes.blocked, true);
  assert.equal(openRes.code, 'STORE_MANAGED_UPDATES');
  assert.equal(openPageCalls, 0);
  assert.equal(pushed.length, 0);

  service.dispose();
});

test('an error names the step that failed: the check or the download', async () => {
  const start = () => {
    const updater = createFakeAutoUpdater();
    const service = createUpdaterService({
      app: { isPackaged: true, getVersion: () => '3.0.0' },
      platform: 'win32',
      userDataPath: makeTempUserData(),
      autoUpdater: updater,
      CancellationToken: FakeCancellationToken,
      log: { warn() {} },
    });
    return { updater, service, step: () => [service.getState().status, service.getState().error?.step] };
  };
  const rejected = start();
  rejected.updater.emit('update-available', { version: '3.1.0' });
  await rejected.service.downloadUpdate();
  rejected.updater._rejectDownload(undefined);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(rejected.step(), ['error', 'download']);
  assert.equal(rejected.service.getState().error.message, 'Could not download the update.');

  // The event comes before the rejection, and a second event does not rename the failure.
  const event = start();
  event.updater.emit('update-available', { version: '3.1.0' });
  await event.service.downloadUpdate();
  event.updater.emit('error', new Error('net::ERR_CONNECTION_RESET'));
  event.updater.emit('error', new Error('net::ERR_CONNECTION_RESET'));
  assert.deepEqual(event.step(), ['error', 'download']);
  assert.equal((await event.service.downloadUpdate()).ok, true, 'the download can be tried again');

  const check = start();
  check.updater.checkForUpdates = async () => {
    check.updater.emit('checking-for-update');
    check.updater.emit('error', new Error('net::ERR_CONNECTION_RESET'));
    throw new Error('net::ERR_CONNECTION_RESET');
  };
  await check.service.checkForUpdates({ manual: true });
  assert.deepEqual(check.step(), ['error', 'check']);
  for (const { service } of [rejected, event, check]) service.dispose();
});

const SIX_HOURS = 6 * 60 * 60 * 1000;
const DAY = 24 * 60 * 60 * 1000;

/**
 * A service on a fake clock. Every check is answered, with no newer release unless
 * `release` is set, and `checks()` counts the checks that asked the update host.
 */
function startSwitchService(t, { stored, mode = 'in-app', release = null, fsImpl = fs, userDataPath = makeTempUserData() } = {}) {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const prefsPath = path.join(userDataPath, 'updater-preferences.json');
  if (stored) fs.writeFileSync(prefsPath, JSON.stringify(stored), 'utf8');
  const updater = createFakeAutoUpdater();
  updater.checkForUpdates = async () => {
    updater.checkCalls += 1;
    updater.emit(release ? 'update-available' : 'update-not-available', release || {});
    return null;
  };
  let releaseLookups = 0;
  const pushed = [];
  const service = createUpdaterService({
    app: { isPackaged: true, getVersion: () => '3.0.0' },
    platform: mode === 'in-app' ? 'win32' : 'darwin',
    macAppDeveloperIdSigned: false,
    userDataPath,
    fs: fsImpl,
    autoUpdater: mode === 'in-app' ? updater : null,
    CancellationToken: FakeCancellationToken,
    checkManualRelease: async () => {
      releaseLookups += 1;
      return release;
    },
    sendToRenderer: (channel, payload) => pushed.push(payload),
  });
  t.after(() => service.dispose());
  return {
    service,
    updater,
    pushed,
    userDataPath,
    checks: () => updater.checkCalls + releaseLookups,
    stored: () => JSON.parse(fs.readFileSync(prefsPath, 'utf8')),
    /** Moves the clock, then lets the check that started finish. */
    async pass(milliseconds) {
      t.mock.timers.tick(milliseconds);
      await new Promise((resolve) => setImmediate(resolve));
    },
  };
}

for (const mode of ['in-app', 'manual-package']) {
  test(`with automatic checks stored as off, a ${mode} build never checks by itself`, async (t) => {
    const run = startSwitchService(t, { mode, stored: { autoCheck: false, autoDownload: true } });
    assert.equal(run.service.getState().autoCheck, false);
    assert.equal(run.service.getState().autoDownload, false);
    if (mode === 'in-app') assert.equal(run.updater.autoDownload, false);
    run.service.startPeriodicChecks();
    run.service.startPeriodicChecks();
    await run.pass(5000);
    await run.pass(DAY);
    assert.equal(run.checks(), 0);
    assert.equal(run.updater.downloadCalls.length, 0);
  });
}

test('turning checks off stops the start-up timer and the periodic timer', async (t) => {
  const run = startSwitchService(t);
  run.service.startPeriodicChecks();
  await run.pass(4999);
  const res = await run.service.setAutoCheckUpdates(false);
  assert.equal(res.ok, true);
  assert.equal(res.autoCheck, false);
  assert.equal(res.state.autoCheck, false);
  assert.equal(run.pushed.at(-1).autoCheck, false);
  assert.deepEqual(run.stored(), { autoCheck: false, autoDownload: false });
  await run.pass(1);
  await run.pass(DAY);
  assert.equal(run.checks(), 0);

  await run.service.setAutoCheckUpdates(true);
  await run.pass(5000);
  assert.equal(run.checks(), 1);
  await run.service.setAutoCheckUpdates(false);
  await run.pass(DAY);
  assert.equal(run.checks(), 1);
});

test('turning checks on starts them as a start does, and only one pair of timers', async (t) => {
  const run = startSwitchService(t, { stored: { autoCheck: false } });
  run.service.startPeriodicChecks();
  await run.pass(DAY);
  await run.service.setAutoCheckUpdates(true);
  await run.pass(4999);
  assert.equal(run.checks(), 0);
  // Asking for what is already so does not put the first check off.
  await run.service.setAutoCheckUpdates(true);
  await run.pass(1);
  assert.equal(run.checks(), 1);
  await run.pass(SIX_HOURS - 5000);
  assert.equal(run.checks(), 2);

  // No timer is left behind by switching quickly.
  for (const enabled of [false, true, true, false, true, false]) {
    await run.service.setAutoCheckUpdates(enabled);
  }
  await run.pass(DAY);
  assert.equal(run.checks(), 2);
});

test('turning checks on starts no timer before the service was started or after it was disposed', async (t) => {
  const run = startSwitchService(t, { stored: { autoCheck: false } });
  await run.service.setAutoCheckUpdates(true);
  await run.pass(DAY);
  assert.equal(run.checks(), 0);

  await run.service.setAutoCheckUpdates(false);
  run.service.startPeriodicChecks();
  run.service.dispose();
  await run.service.setAutoCheckUpdates(true);
  run.service.startPeriodicChecks();
  await run.pass(DAY);
  assert.equal(run.checks(), 0);
});

test('a check that is running when checks are turned off does not download the update', async (t) => {
  const run = startSwitchService(t, { stored: { autoDownload: true } });
  let answer;
  const answered = new Promise((resolve) => { answer = resolve; });
  run.updater.checkForUpdates = async () => {
    run.updater.checkCalls += 1;
    run.updater.emit('checking-for-update');
    await answered;
    run.updater.emit('update-available', { version: '3.1.0' });
    // electron-updater reads its own setting when the answer comes.
    const token = new FakeCancellationToken();
    return run.updater.autoDownload
      ? { cancellationToken: token, downloadPromise: run.updater.downloadUpdate(token) }
      : { cancellationToken: token, downloadPromise: null };
  };
  run.service.startPeriodicChecks();
  await run.pass(5000);
  assert.equal(run.checks(), 1);
  await run.service.setAutoCheckUpdates(false);
  answer();
  await run.pass(0);
  assert.equal(run.service.getState().status, 'available');
  assert.equal(run.updater.downloadCalls.length, 0);
});

test('while checks are off automatic download stays off, also after they are turned on again', async (t) => {
  const run = startSwitchService(t, { stored: { autoDownload: true }, release: { version: '3.1.0' } });
  await run.service.setAutoCheckUpdates(false);
  assert.equal(run.service.getState().autoDownload, false);
  assert.equal(run.updater.autoDownload, false);
  assert.deepEqual(run.stored(), { autoCheck: false, autoDownload: false });

  await run.service.checkForUpdates({ manual: true });
  const events = run.pushed.length;
  const refused = await run.service.setAutoDownloadUpdates(true);
  assert.deepEqual(refused, {
    ok: false,
    code: 'UPDATE_AUTO_CHECK_OFF',
    autoDownload: false,
    message: 'Turn on automatic update checks before automatic download.',
    state: run.service.getState(),
  });
  assert.equal(run.pushed.length, events);
  assert.equal(run.updater.autoDownload, false);
  assert.equal(run.updater.downloadCalls.length, 0);
  assert.deepEqual(run.stored(), { autoCheck: false, autoDownload: false });
  assert.equal((await run.service.setAutoDownloadUpdates(false)).ok, true);
  assert.deepEqual(run.stored(), { autoCheck: false, autoDownload: false });

  await run.service.setAutoCheckUpdates(true);
  assert.deepEqual(run.stored(), { autoCheck: true, autoDownload: false });
  assert.equal(run.service.getState().autoDownload, false);
  assert.equal(run.updater.autoDownload, false);
});

test('the switch is still off after a restart, and changing automatic download leaves it alone', async (t) => {
  const first = startSwitchService(t);
  await first.service.setAutoCheckUpdates(false);
  t.mock.timers.reset();
  const second = startSwitchService(t, { userDataPath: first.userDataPath });
  assert.equal(second.service.getState().autoCheck, false);
  await second.service.setAutoDownloadUpdates(false);
  assert.deepEqual(second.stored(), { autoCheck: false, autoDownload: false });
  await second.service.setAutoCheckUpdates(true);
  await second.service.setAutoDownloadUpdates(true);
  assert.deepEqual(second.stored(), { autoCheck: true, autoDownload: true });
  await second.service.setAutoDownloadUpdates(false);
  assert.deepEqual(second.stored(), { autoCheck: true, autoDownload: false });
});

test('with checks off a check and a download by hand work, and a downloaded update can be installed', async (t) => {
  const run = startSwitchService(t, { stored: { autoCheck: false }, release: { version: '3.1.0' } });
  const checked = await run.service.checkForUpdates({ manual: true });
  assert.equal(checked.status, 'available');
  assert.equal(run.checks(), 1);
  assert.equal(run.updater.downloadCalls.length, 0);
  assert.equal((await run.service.downloadUpdate()).ok, true);
  run.updater.emit('update-downloaded', { version: '3.1.0' });
  await run.service.setAutoCheckUpdates(true);
  await run.service.setAutoCheckUpdates(false);
  assert.equal(run.service.getState().status, 'ready-to-install');
  assert.equal((await run.service.installUpdateNow()).ok, true);
  assert.equal(run.updater.quitAndInstallCalls.length, 1);
});

test('a preference that cannot be saved changes nothing', async (t) => {
  let full = false;
  const fsImpl = {
    ...fs,
    renameSync(from, to) {
      if (full) throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' });
      fs.renameSync(from, to);
    },
  };
  const run = startSwitchService(t, { stored: { autoDownload: true }, fsImpl });
  run.service.startPeriodicChecks();
  full = true;
  const before = run.service.getState();
  await assert.rejects(() => run.service.setAutoCheckUpdates(false), { code: 'ENOSPC' });
  await assert.rejects(() => run.service.setAutoDownloadUpdates(false), { code: 'ENOSPC' });
  assert.deepEqual(run.service.getState(), before);
  assert.equal(run.updater.autoDownload, true);
  assert.equal(run.pushed.length, 0);
  assert.deepEqual(run.stored(), { autoDownload: true });
  await run.pass(5000);
  assert.equal(run.checks(), 1, 'the timers still run');

  full = false;
  await run.service.setAutoCheckUpdates(false);
  full = true;
  await assert.rejects(() => run.service.setAutoCheckUpdates(true), { code: 'ENOSPC' });
  assert.equal(run.service.getState().autoCheck, false);
  await run.pass(DAY);
  assert.equal(run.checks(), 1);
});

test('the switch channel takes a boolean from the app window only', async (t) => {
  const run = startSwitchService(t);
  const handlers = {};
  run.service.registerIpcHandlers({ handle: (channel, handler) => { handlers[channel] = handler; } }, (event) => {
    if (!event.trusted) throw new Error('Untrusted IPC sender.');
  });
  const set = handlers['set-auto-check-updates'];
  await assert.rejects(() => set({ trusted: false }, false), /Untrusted IPC sender/);
  for (const value of [undefined, 'false', 0, null, { enabled: false }]) {
    await assert.rejects(() => set({ trusted: true }, value), /must be a boolean/i);
  }
  assert.equal(run.service.getState().autoCheck, true);
  assert.equal((await set({ trusted: true }, false)).autoCheck, false);
  assert.equal(run.service.getState().autoCheck, false);
});
