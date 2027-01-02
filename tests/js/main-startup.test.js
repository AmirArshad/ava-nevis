'use strict';

/**
 * Runs the real src/main.js in plain Node with a stub in place of Electron. This is the only
 * test that runs the wiring in main.js: every other test reads it as text or builds one
 * service on its own. See tests/fixtures/main-startup/run-main.js.
 */

const assert = require('node:assert/strict');
const { execFile, spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { describe } = require('node:test');
const { promisify } = require('node:util');
const {
  ROOT, readUtf8, readCombinedMainProcessSource, extractIpcMainHandleChannels,
} = require('./source-scan-helpers');

const FIXTURE = path.join(ROOT, 'tests/fixtures/main-startup/run-main.js');
const NOT_PASSED = require('../fixtures/main-startup/names-main-does-not-pass.json');
const MARKER = 'MAIN_STARTUP ';

/** Starts main.js. `change` edits the text of main.js, or of `changed`, in a copy of the source folder. */
async function startMain(t, change = null, changed = 'src/main.js', { prepare = () => {}, args = [] } = {}) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-main-startup-')));
  let endPrepared;
  t.after(async () => {
    // Windows removes no file that a process has open.
    await endPrepared?.();
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  let mainFile = path.join(ROOT, 'src/main.js');
  if (change) {
    const before = readUtf8(path.join(ROOT, changed));
    const after = change(before);
    assert.notEqual(after, before, 'the change to main.js did nothing');
    const copyRoot = path.join(home, 'copy');
    fs.cpSync(path.join(ROOT, 'src'), path.join(copyRoot, 'src'), { recursive: true });
    fs.cpSync(path.join(ROOT, 'build/shared'), path.join(copyRoot, 'build/shared'), { recursive: true });
    // main.js reads the pins of the TinyASR models at the start. The package has them in the same place.
    fs.cpSync(path.join(ROOT, 'build/tinyasr'), path.join(copyRoot, 'build/tinyasr'), { recursive: true });
    fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(copyRoot, 'node_modules'), 'junction');
    fs.copyFileSync(path.join(ROOT, 'package.json'), path.join(copyRoot, 'package.json'));
    mainFile = path.join(copyRoot, 'src/main.js');
    fs.writeFileSync(path.join(copyRoot, changed), after);
  }
  endPrepared = await prepare(path.join(home, 'user', 'userData'));
  const { stdout } = await promisify(execFile)(process.execPath, [FIXTURE, mainFile, path.join(home, 'user'), ...args], {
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

/** The start tasks run after the window has loaded. */
function checkStartTasks({ atStart }) {
  assert.deepEqual(atStart.network, [], 'the start asks nothing of the network');
  assert.ok(atStart.commands.some((command) => command.endsWith('-version')), 'the start tasks did not run');
  assert.deepEqual(atStart.commands.filter((command) => / -m |pip|preload|download/i.test(command)), [], 'the start sets up no model');
  assert.deepEqual(atStart.left, ['manifest.json'], 'the token and the speaker files of an old version are deleted, and only they');
}

function checkStayingOpen({ resumes }) {
  assert.deepEqual(resumes, {
    withoutQuit: [],
    quitCancelled: [{ reason: 'quit-cancelled', quitting: false }],
  }, 'waiting transcriptions go on once after a quit that was canceled');
}

function checkBackgroundWork({ background }) {
  assert.deepEqual(background, {
    may: { idle: true, besideRecorder: false, besideSummaryModel: false, besideChatModel: false },
    endedByIdle: false,
    endedByRecording: true,
  }, 'work that nobody asked for runs beside no recording and no model, and a recording ends it');
}

function checkSystemInfo({ systemInfo, errors }) {
  assert.deepEqual(errors, []);
  assert.equal(systemInfo.python, 'unavailable', 'a Python that could not start gives an answer');
  assert.equal(systemInfo.app, '0.0.0');
}

test('main.js starts, registers every channel, opens the window and waits for AI work before it quits', async (t) => {
  const report = await startMain(t);
  checkStartup(report);
  checkStartTasks(report);
  checkQuit(report);
  checkStayingOpen(report);
  checkBackgroundWork(report);
  checkSystemInfo(report);
});

// The rule for network sessions is set before both locks and only waits for a session.
const NOTHING_DONE = { listeners: ['session-created'], commands: [], network: [], quitCalls: 0, services: [], left: 3 };

/** Another process that has the library open, as a later version of AvaNevis would. Gives what ends it. */
async function openLibraryElsewhere(t, userData) {
  const other = spawn(process.execPath, [path.join(ROOT, 'tests/fixtures/app-lock/open-app.js'), userData], { stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true });
  const ended = new Promise((resolve) => { other.once('close', resolve); });
  const end = async () => { other.kill('SIGKILL'); await ended; };
  t.after(end);
  other.stdin.write('take\n');
  let said = '';
  for await (const part of other.stdout) {
    said += part;
    if (/open|refused/.test(said)) break;
  }
  assert.match(said, /open/);
  return end;
}

test('while another program has the library open, main.js says so, ends and touches nothing', async (t) => {
  const report = await startMain(t, null, 'src/main.js', { prepare: (userData) => openLibraryElsewhere(t, userData) });
  assert.deepEqual(report.errors, []);
  assert.equal(report.messages.length, 1);
  assert.match(report.messages[0].text, /AvaNevis is already open/);
  assert.equal(report.messages[0].exitsBefore, 0, 'the message comes before the end');
  assert.equal(report.messages[0].releasedBefore, 1, 'a start after this one must not be held back by the message');
  assert.deepEqual(report.exits, [0]);
  assert.deepEqual(report.windows, []);
  assert.deepEqual(report.afterRefusal, { ...NOTHING_DONE, userData: ['ai-addons', 'app-open.lock'] });
});

test('a second start of this app ends without a word and does not ask for the lock', async (t) => {
  const report = await startMain(t, null, 'src/main.js', { args: ['second'] });
  assert.deepEqual([report.errors, report.exits, report.messages, report.windows], [[], [0], [], []]);
  assert.deepEqual(report.afterRefusal, { ...NOTHING_DONE, userData: ['ai-addons'] });
});

test('a lock that cannot be made does not stop main.js', async (t) => {
  const report = await startMain(t, null, 'src/main.js', {
    prepare: (userData) => { fs.mkdirSync(path.join(userData, 'app-open.lock'), { recursive: true }); },
  });
  checkStartup(report);
  checkStartTasks(report);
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
  ['a recorder without drainAiWorkBeforeQuit', checkStartup, 'drainAiWorkBeforeQuit', '', 'appState.recorderService = createRecorderService({'],
];

const START_TASK = '    scheduleRetiredWhisperCleanup();\n';
const SET_UP = "platform: 'darwin', arch: 'arm64', allowModelDownload: true";
const START_CHANGES = [
  ['a model that is set up at the start', START_TASK, `    void require('../ai-addon-setup').setupSummaryModel({
      userDataDir: app.getPath('userData'), modelId: 'qwen3.5-9b-q4-k-m', ${SET_UP},
    }).catch(() => {});\n`],
  ['a Python module that is started at the start', START_TASK, "    spawn(pythonConfig.pythonExe, buildPythonProcessArgs(['-m', 'transcription.setup'])).on('error', () => {});\n"],
  ['an old token that stays', "void cleanupLegacyDiarizationArtifacts({ userDataDir: app.getPath('userData') })", 'void Promise.resolve()'],
];

// Each run has its own copy and home folder, so they can run side by side.
describe('the start-up test notices a broken start', { concurrency: 4 }, () => {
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

  for (const [what, from, to] of START_CHANGES) {
    test(`the start-up test fails on ${what}`, async (t) => {
      const report = await startMain(t, (source) => source.replace(from, to), 'src/main/startup-diagnostics.js');
      assert.throws(() => checkStartTasks(report), assert.AssertionError);
    });
  }
});
