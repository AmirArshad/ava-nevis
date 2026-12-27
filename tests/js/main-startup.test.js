'use strict';

/**
 * Runs the real src/main.js in plain Node with a stub in place of Electron. This is the only
 * test that runs the wiring in main.js: every other test reads it as text or builds one
 * service on its own. See tests/fixtures/main-startup/run-main.js.
 */

const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { promisify } = require('node:util');
const {
  ROOT, readUtf8, readCombinedMainProcessSource, extractIpcMainHandleChannels,
} = require('./source-scan-helpers');

const FIXTURE = path.join(ROOT, 'tests/fixtures/main-startup/run-main.js');
const NOT_PASSED = require('../fixtures/main-startup/names-main-does-not-pass.json');
const MARKER = 'MAIN_STARTUP ';

/** Starts main.js. `change` edits the text of a copy that sits next to the real file's folders. */
async function startMain(t, change = null) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-main-startup-')));
  t.after(() => fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  let mainFile = path.join(ROOT, 'src/main.js');
  if (change) {
    const before = readUtf8(mainFile);
    const after = change(before);
    assert.notEqual(after, before, 'the change to main.js did nothing');
    const copyRoot = path.join(home, 'copy');
    fs.cpSync(path.join(ROOT, 'src'), path.join(copyRoot, 'src'), { recursive: true });
    fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(copyRoot, 'node_modules'), 'junction');
    fs.copyFileSync(path.join(ROOT, 'package.json'), path.join(copyRoot, 'package.json'));
    mainFile = path.join(copyRoot, 'src/main.js');
    fs.writeFileSync(mainFile, after);
  }
  const { stdout } = await promisify(execFile)(process.execPath, [FIXTURE, mainFile, path.join(home, 'user')], {
    env: {
      ...process.env, HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home, XDG_CONFIG_HOME: home, XDG_CACHE_HOME: home,
    },
    signal: t.signal,
    timeout: 60_000,
    windowsHide: true,
  });
  const line = stdout.split(/\r?\n/).find((item) => item.startsWith(MARKER));
  assert.ok(line, `main.js gave no result:\n${stdout}`);
  return JSON.parse(line.slice(MARKER.length));
}

function checkStartup(report) {
  assert.deepEqual(report.errors, []);
  assert.deepEqual(
    [...report.channels].sort(),
    [...extractIpcMainHandleChannels(readCombinedMainProcessSource())].sort(),
    'the channels main.js registers differ from the ones in the source',
  );
  assert.deepEqual(report.answeredStranger, [], 'a channel answers a page that is not the window of the app: call assertTrustedRendererSender first');
  for (const file of ['main/updater-service.js', 'main-process/retired-linux-cuda-cleanup.js']) {
    assert.ok(!report.loadedBeforeReady.includes(file), `${file} slows the start: load it when it is first needed`);
  }
  assert.equal(report.windows.length, 1);
  assert.ok(fs.existsSync(report.windows[0].preload), `no preload at ${report.windows[0].preload}`);
  assert.ok(fs.existsSync(report.windows[0].page), `no page at ${report.windows[0].page}`);
  assert.deepEqual(
    report.missing.filter((name) => !NOT_PASSED.includes(name)),
    [],
    'a service reads a name that main.js does not pass. Pass it, or list it in names-main-does-not-pass.json if the service has its own default',
  );
}

function checkQuit({ quit, askedForStorageWork }) {
  assert.equal(askedForStorageWork, true, 'a quit has to ask for a running export or cache clean-up');
  assert.deepEqual(quit, {
    firstPrevented: true,
    steps: [
      { name: 'audioImport', waitedFor: true, quitBefore: false },
      { name: 'storageWork', waitedFor: true, quitBefore: false },
      { name: 'libraryAction', waitedFor: true, quitBefore: false },
      { name: 'libraryChange', waitedFor: true, quitBefore: false },
    ],
    quitCalls: 1,
    secondPrevented: false,
  }, 'quit has to wait for the AI work, then quit once, then go through');
}

function checkStayingOpen({ resumes }) {
  assert.deepEqual(resumes, {
    withoutQuit: [],
    quitCancelled: [{ reason: 'quit-cancelled', quitting: false }],
  }, 'waiting transcriptions go on once after a quit that was cancelled');
}

function checkSystemInfo({ systemInfo, errors }) {
  assert.deepEqual(errors, []);
  assert.equal(systemInfo.python, 'unavailable', 'a Python that could not start gives an answer');
  assert.equal(systemInfo.app, '0.0.0');
}

test('main.js starts, registers every channel, opens the window and waits for AI work before it quits', async (t) => {
  const report = await startMain(t);
  checkStartup(report);
  checkQuit(report);
  checkStayingOpen(report);
  checkSystemInfo(report);
});

const BROKEN = [
  ['a channel without the check of the sender', checkStartup, '  assertTrustedRendererSender(event);\n', ' ', "ipcMain.handle('get-platform'"],
  ['the updater loaded at start', checkStartup, "const { createUpdaterWiring }", "require('./main/updater-service');\nconst { createUpdaterWiring }"],
  ['a service used before it exists', checkStartup, 'ensureUpdaterService: () => ensureUpdaterService(),', 'ensureUpdaterService,'],
  ['a wrong folder for the window', checkStartup, 'dirname: __dirname', "dirname: path.join(__dirname, 'main')", '= createAppWindow({'],
  ['a copy of the app state in the quit code', checkQuit, '  appState, summaryProcessSlot, aiComputeActionQueue, gpuResourceActionQueue, sendToRenderer,', '  appState: { ...appState }, summaryProcessSlot, aiComputeActionQueue, gpuResourceActionQueue, sendToRenderer,'],
  ['no resume after a cancelled quit', checkStayingOpen, "onQuitCancelled: () => resumeWaitingTranscriptions('quit-cancelled'),", 'onQuitCancelled: () => {},'],
  ['a forwarded call that drops its promise', checkQuit, 'stopForQuit: () => storageExportService.stopForQuit(),', 'stopForQuit: () => { storageExportService.stopForQuit(); },'],
  ['a quit that does not wait for a delete', checkQuit, 'whenSettled: () => libraryActions.whenSettled(),', 'whenSettled: () => { libraryActions.whenSettled(); },'],
  ['a quit that does not wait for a title that is being saved', checkQuit, 'libraryChanges', '', '} = createQuitDrain({'],
  ...['drainAiWorkBeforeQuit', 'hasInFlightAiWork', 'signalProcessTree', 'recordingsMaintenanceGate'].map((name) => [
    `a recorder without ${name}`, checkStartup, name, '', 'appState.recorderService = createRecorderService({',
  ]),
];

for (const [what, check, from, to, after = ''] of BROKEN) {
  test(`the start-up test fails on ${what}`, async (t) => {
    const report = await startMain(t, (source) => {
      const start = source.indexOf(after);
      const line = to === '' ? `\n  ${from},` : from;
      const at = source.indexOf(line, start);
      assert.ok(start >= 0 && at >= 0, `${from} is not in main.js any more`);
      return source.slice(0, at) + to + source.slice(at + line.length);
    });
    assert.throws(() => check(report), assert.AssertionError);
  });
}
