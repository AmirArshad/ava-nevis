'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const vm = require('node:vm');

const {
  ROOT,
  extractTopLevelFunctionSource,
  readUtf8,
} = require('./source-scan-helpers');
const { isHelperModule, listRendererScripts, readAppSource, readRendererFile, readStyles } = require('./renderer-source-helpers');

const {
  getRecordButtonAction,
} = require('../../src/renderer/recording-state-helpers');

const {
  formatAiAddonProgressText,
} = require('../../src/renderer/formatters');

test('every element that a page script asks for by its id exists', () => {
  const sources = Object.fromEntries(listRendererScripts().filter((name) => !name.includes('node_modules')).map((name) => [name, readRendererFile(name)]));
  const known = new Set([...readRendererFile('index.html').matchAll(/\bid="([^"]+)"/g)].map(([, id]) => id));
  for (const source of Object.values(sources)) {
    for (const [, made, markup] of source.matchAll(/\.id = ['"]([^'"]+)|id="([\w-]+)"/g)) known.add(made || markup);
  }
  const unknown = Object.entries(sources).flatMap(([name, source]) => (
    // The import window has its own byId, which adds the start of its ids.
    [...source.matchAll(/(getElementById|byId)\(\s*'([^']+)'/g)]
      .map(([, ask, id]) => (ask === 'byId' && name === 'audio-import.js' ? `import-audio-${id}` : id))
      .filter((id) => !known.has(id)).map((id) => `${name}: ${id}`)
  ));
  assert.ok(known.size > 300 && Object.keys(sources).length > 50, 'the page was read');
  assert.deepEqual(unknown, []);
});

test('the renderer helper modules each attach a global of their own', () => {
  const globals = [];
  for (const fileName of listRendererScripts().filter(isHelperModule)) {
    const match = readRendererFile(fileName).match(/root\.([A-Za-z0-9_]+)\s*=/);
    assert.ok(match, `${fileName} must attach a root.<global>`);
    globals.push(match[1]);
  }

  assert.equal(new Set(globals).size, globals.length);
});

test('renderer visual foundation includes responsive History and reduced-motion behavior', () => {
  const css = readStyles();

  assert.match(css, /@media\s*\(max-width:\s*900px\)[\s\S]*?\.history-layout\s*\{[\s\S]*?grid-template-columns:\s*minmax\(0,\s*1fr\)/);
  assert.match(css, /@media\s*\(prefers-reduced-motion:\s*reduce\)/);
});

test('responsive recording controls stay grouped in a narrow window', () => {
  const css = readStyles();

  assert.match(
    css,
    /@media\s*\(max-width:\s*640px\)[\s\S]*?\.controls-group\s*\{[\s\S]*?justify-content:\s*flex-start;/,
  );
});

test('activateTab synchronizes active navigation styling and accessibility state', () => {
  const appSource = readAppSource();
  const activateTabSource = extractTopLevelFunctionSource(appSource, 'activateTab');
  assert.ok(activateTabSource);

  const makeClassList = () => {
    const values = new Set();
    return {
      contains: (value) => values.has(value),
      toggle: (value, force) => (force ? values.add(value) : values.delete(value)),
    };
  };
  const makeButton = (tab, rail = false) => ({
    dataset: { tab },
    classList: makeClassList(),
    attributes: {},
    matches: (selector) => rail && selector === '.rail-btn[data-tab]',
    setAttribute(name, value) { this.attributes[name] = String(value); },
    removeAttribute(name) { delete this.attributes[name]; },
  });
  const recordTab = makeButton('record');
  const historyTab = makeButton('history');
  const recordRail = makeButton('record', true);
  const historyRail = makeButton('history', true);
  const panes = ['record', 'history', 'chat', 'settings'].map((tab) => ({ id: `${tab}-tab`, classList: makeClassList() }));
  const setupSection = { hidden: false };
  let stoppedMicPreflight = 0;
  const document = {
    querySelector(selector) {
      if (selector === '.setup-section.compact') return setupSection;
      return null;
    },
    querySelectorAll(selector) {
      if (selector === '.tab-btn') return [recordTab, historyTab];
      if (selector === '.rail-btn[data-tab]') return [recordRail, historyRail];
      if (selector === '.tab-pane') return panes;
      return [];
    },
  };

  let closedTagPopover = false;
  const placed = [];
  const activateTab = vm.runInNewContext(`(${activateTabSource})`, {
    document,
    closeActiveTagPopover: () => { closedTagPopover = true; },
    stopMicPreflight: () => { stoppedMicPreflight += 1; },
    noteReading: () => placed.push('noted'),
    placeRecordingView: (tab) => placed.push([tab, panes.find((pane) => pane.classList.contains('active')).id]),
    initSettingsTab: async () => {},
    console,
  });
  activateTab('history');

  assert.equal(closedTagPopover, true);
  assert.deepEqual(placed, ['noted', ['history', 'history-tab']]);
  assert.equal(setupSection.hidden, true);
  assert.equal(stoppedMicPreflight, 1);
  assert.equal(historyTab.classList.contains('active'), true);
  assert.equal(historyTab.attributes['aria-selected'], 'true');
  assert.equal(recordTab.attributes['aria-selected'], 'false');
  assert.equal(historyRail.attributes['aria-current'], 'page');
  assert.equal(recordRail.attributes['aria-current'], undefined);
  assert.equal(panes[1].classList.contains('active'), true);

  activateTab('settings');
  assert.equal(setupSection.hidden, true);
  assert.equal(stoppedMicPreflight, 2);

  activateTab('chat');
  assert.equal(setupSection.hidden, true);
  assert.equal(stoppedMicPreflight, 3);

  activateTab('record');
  assert.equal(setupSection.hidden, false);
  assert.equal(stoppedMicPreflight, 3);
});

test('Record UI hides the split cap during an active recording and the speaker toggle when hidden', () => {
  const css = readStyles();

  // Split cap hidden during recording/processing while primary button regains full radius.
  assert.match(
    css,
    /\.record-split-control:has\(#record-btn:is\(\.recording,\s*\.processing\)\)\s*#record-mode-toggle\s*\{\s*display:\s*none;/,
  );
  assert.match(
    css,
    /\.record-split-control\s+#record-btn:is\(\.recording,\s*\.processing\)\s*\{\s*border-radius:\s*var\(--r-xs\);/,
  );

  assert.match(css, /#history-speaker-toggle\[hidden\]/);
});

test('Settings navigation disables explicit smooth scrolling for reduced motion', () => {
  const appSource = readAppSource();
  const functionSource = extractTopLevelFunctionSource(appSource, 'getPreferredScrollBehavior');
  assert.ok(functionSource);

  const reduceMotion = vm.runInNewContext(`(${functionSource})`, {
    window: { matchMedia: () => ({ matches: true }) },
  });
  const allowMotion = vm.runInNewContext(`(${functionSource})`, {
    window: { matchMedia: () => ({ matches: false }) },
  });
  assert.equal(reduceMotion(), 'auto');
  assert.equal(allowMotion(), 'smooth');
});

test('the keyboard shortcut listener is registered on the document', () => {
  const appSource = readAppSource();
  assert.match(appSource, /function setupKeyboardShortcuts\(\)/);
  assert.match(appSource, /document\.addEventListener\('keydown', handleKeyboardShortcut\)/);
});

test('meeting rename saves on click-away without changing the submit path', () => {
  const appSource = readAppSource();
  assert.match(appSource, /function wireInlineTitleEditor\(/);
  assert.match(appSource, /form\.addEventListener\('focusout'/);
  assert.match(appSource, /form\.contains\(e\.relatedTarget\)/);
  assert.match(appSource, /suppressClickAwaySave/);
  assert.match(appSource, /commitTitleEdit/);
  assert.match(appSource, /form\.addEventListener\('submit'/);
});

test('recording shortcut dispatcher admits only hydrated idle/record states and never after quit', () => {
  const appSource = readAppSource();
  const {
    resolveKeyboardShortcutAction,
    shouldSuppressKeyboardShortcut,
  } = require('../../src/renderer/keyboard-shortcut-helpers');
  const slice = (startMarker, endMarker) => {
    const start = appSource.indexOf(startMarker);
    assert.notEqual(start, -1, startMarker);
    const end = appSource.indexOf(endMarker, start);
    assert.notEqual(end, -1, endMarker);
    return appSource.slice(start, end + 2);
  };
  const guardSrc = slice('function canRunKeyboardRecordingCommand(action) {', '\n}\n\nfunction applyKeyboardShortcutDiscovery()');
  const clickSrc = slice('function handleRecordButtonClick() {', '\n}\n\n// Set recording state and update UI');

  const context = {
    recordingState: 'idle',
    recordBtn: { disabled: false },
    recoveryPromptOpen: false,
    recordingHydrated: false,
    rendererQuitCommitted: false,
    closeSummaryLanguageConfirmation: null,
    isInitializing: false,
    recordModeMenu: { hidden: true },
    getRecordButtonAction,
    resolveKeyboardShortcutAction,
    shouldSuppressKeyboardShortcut,
    getRendererPlatform: () => 'win32',
    isHistoryTitleEditorOpen: () => false,
    document: { querySelectorAll: () => [] },
    activateCalls: [],
    startCalls: 0,
    stopCalls: 0,
    console,
  };
  context.activateTabAndFocusHeading = (tab) => context.activateCalls.push(tab);
  context.startRecording = () => { context.startCalls += 1; };
  context.stopRecording = () => { context.stopCalls += 1; };
  vm.createContext(context);
  vm.runInContext(`${guardSrc}\n${clickSrc}`, context);
  const keyEvent = ({ code }) => ({
    code, key: code === 'KeyR' ? 'r' : code === 'KeyS' ? 's' : code,
    ctrlKey: true, metaKey: false, shiftKey: true, altKey: false,
    repeat: false, isComposing: false, keyCode: 0, defaultPrevented: false,
    getModifierState: () => false, target: { tagName: 'BODY' },
    preventDefault() {},
  });

  // Deferred hydration: idle renderer blocks Start via keyboard AND mouse.
  context.keyEvent = keyEvent;
  vm.runInContext('handleKeyboardShortcut(keyEvent({ code: "KeyR" }))', context);
  assert.equal(context.startCalls, 0);
  vm.runInContext('handleRecordButtonClick()', context);
  assert.equal(context.startCalls, 0);

  // Hydrated idle admits exactly one Start; rapid duplicate sees starting.
  context.recordingHydrated = true;
  vm.runInContext('handleKeyboardShortcut(keyEvent({ code: "KeyR" }))', context);
  assert.equal(context.startCalls, 1);
  context.recordingState = 'starting';
  vm.runInContext('handleKeyboardShortcut(keyEvent({ code: "KeyR" }))', context);
  vm.runInContext('handleKeyboardShortcut(keyEvent({ code: "KeyS" }))', context);
  assert.equal(context.startCalls, 1);
  assert.equal(context.stopCalls, 0);

  // Every non-capture state rejects both commands.
  for (const state of ['starting', 'countdown', 'stopping', 'cancelling', 'initializing']) {
    context.recordingState = state;
    const before = context.startCalls + context.stopCalls;
    vm.runInContext('handleKeyboardShortcut(keyEvent({ code: "KeyR" }))', context);
    vm.runInContext('handleKeyboardShortcut(keyEvent({ code: "KeyS" }))', context);
    assert.equal(context.startCalls + context.stopCalls, before, `blocked in ${state}`);
  }

  // Recording admits Stop only, never Start; mouse agrees.
  context.recordingState = 'recording';
  vm.runInContext('handleKeyboardShortcut(keyEvent({ code: "KeyR" }))', context);
  assert.equal(context.startCalls, 1);
  vm.runInContext('handleKeyboardShortcut(keyEvent({ code: "KeyS" }))', context);
  assert.equal(context.stopCalls, 1);
  vm.runInContext('handleRecordButtonClick()', context);
  assert.equal(context.stopCalls, 2);

  // Quit commitment closes both, keyboard and mouse.
  context.recordingState = 'idle';
  context.rendererQuitCommitted = true;
  vm.runInContext('handleKeyboardShortcut(keyEvent({ code: "KeyR" }))', context);
  context.recordingState = 'recording';
  vm.runInContext('handleKeyboardShortcut(keyEvent({ code: "KeyS" }))', context);
  vm.runInContext('handleRecordButtonClick()', context);
  assert.equal(context.startCalls, 1);
  assert.equal(context.stopCalls, 2);

  // Navigation still works while recording commands are blocked.
  context.activateCalls.length = 0;
  vm.runInContext('handleKeyboardShortcut(keyEvent({ code: "Digit1" }))', context);
  assert.deepEqual(context.activateCalls, ['record']);
});

// Round-two harness: execute the shipped hydration/quit composition (real
// ensureRecordingHydration + hydrateRecordingStateFromMain + admission
// predicate + UI updates) against deferred/rejected IPC and emitted quit
// events, instead of hand-flipping lifecycle flags.
const extractBalancedSource = (appSource, startMarker) => {
  const start = appSource.indexOf(startMarker);
  assert.notEqual(start, -1, startMarker);
  const open = appSource.indexOf('{', start);
  assert.notEqual(open, -1, startMarker);
  let depth = 0;
  for (let i = open; i < appSource.length; i += 1) {
    if (appSource[i] === '{') {
      depth += 1;
    } else if (appSource[i] === '}') {
      depth -= 1;
      if (depth === 0) {
        return appSource.slice(start, i + 1);
      }
    }
  }
  assert.fail(`unbalanced braces after ${startMarker}`);
  return '';
};

const {
  canHydratedRendererStopRecording: realCanHydratedRendererStopRecording,
  normalizeCaptureMode: realNormalizeCaptureMode,
  normalizeMutedSources: realNormalizeMutedSources,
  isAllActiveRecordingSourcesMuted: realIsAllActiveRecordingSourcesMuted,
  getRecordingSourceStatusText: realGetRecordingSourceStatusText,
} = require('../../src/renderer/recording-state-helpers');
const {
  getIdleStatusPillText: realGetIdleStatusPillText,
  getRecordButtonLabel: realGetRecordButtonLabel,
} = require('../../src/renderer/transcription-activity-helpers');

function createHydrationCompositionContext({ mainProbe, recoveryProbe } = {}) {
  const appSource = readAppSource();
  const context = {
    console,
    hydratedCaptureState: false,
    recordingHydrated: false,
    recordingHydrationFailed: false,
    rendererQuitCommitted: false,
    closeSummaryLanguageConfirmation: null,
    closeDiscardQuestion() {},
    isInitializing: false,
    recoveryPromptOpen: false,
    recordingState: 'idle',
    activeRecordingSessionId: null,
    recordingStartTime: null,
    activeCaptureMode: 'mic-and-desktop',
    activeRecordingMutedSources: { mic: false, desktop: false },
    activeDesktopDegraded: false,
    frozenPresenceElapsedText: null,
    lastStopProgressMessage: '',
    countdownValue: 0,
    transcriptionQueueState: {},
    audioVisualizer: null,
    logged: [],
    recordBtn: {
      disabled: true,
      className: '',
      classList: { add() {}, remove() {} },
      querySelector: () => ({ textContent: '' }),
    },
    statusText: { textContent: 'Initializing…' },
    statusIndicator: { classList: { add() {}, remove() {} } },
    document: { getElementById: () => null },
    micSelect: { disabled: true },
    desktopSelect: { disabled: true },
    languageSelect: { disabled: true },
    modelSelect: { disabled: true },
    refreshBtn: { disabled: true },
    recordModeToggle: null,
    quitCallbacks: [],
    AudioVisualizer: function AudioVisualizer() {
      this.start = () => {};
      this.stop = () => {};
    },
    setupEventListeners: () => {},
    setupRecordingRecoveryUi: () => {},
    updateDiscardRecordingButtonVisibility: () => {},
    setRecordingState: (state) => { context.recordingState = state; },
    startTimer: () => {},
    startRecordingPresencePoll: () => {},
    formatElapsedDuration: () => '00:00',
    canHydratedRendererStopRecording: realCanHydratedRendererStopRecording,
    normalizeCaptureMode: realNormalizeCaptureMode,
    normalizeMutedSources: realNormalizeMutedSources,
    isAllActiveRecordingSourcesMuted: realIsAllActiveRecordingSourcesMuted,
    getRecordingSourceStatusText: realGetRecordingSourceStatusText,
    syncSourceMuteControlsUI: () => {},
    endUsedRecordLanguage: () => {},
    getIdleStatusPillText: realGetIdleStatusPillText,
    getRecordButtonLabel: realGetRecordButtonLabel,
    getRecordButtonAction,
    addLog: (message) => { context.logged.push(String(message)); },
    registerCleanup: (cleanup) => { context.cleanups.push(cleanup); },
    cleanups: [],
  };
  context.window = {
    electronAPI: {
      getRecordingState: mainProbe || (async () => ({ state: 'idle' })),
      getRecordingRecoveryState: recoveryProbe || (async () => ({ status: 'idle' })),
      onAppQuitProgress: (callback) => { context.quitCallbacks.push(callback); },
    },
  };
  vm.createContext(context);
  const sources = [
    extractBalancedSource(appSource, 'async function ensureRecordingHydration() {'),
    extractBalancedSource(appSource, 'async function hydrateRecordingStateFromMain() {'),
    extractBalancedSource(appSource, 'function isRecordingCommandAdmitted(action) {'),
    extractBalancedSource(appSource, 'function updateButtonUI() {'),
    extractBalancedSource(appSource, 'function updateControlsState() {'),
    `${extractBalancedSource(appSource, 'registerCleanup(window.electronAPI.onAppQuitProgress((payload) => {')}));`,
  ];
  vm.runInContext(sources.join('\n'), context);
  vm.runInContext('this.__ensure = ensureRecordingHydration; this.__admitted = isRecordingCommandAdmitted;', context);
  return context;
}

test('shipped hydration composition keeps Start blocked after a rejected capture probe', async () => {
  const context = createHydrationCompositionContext({
    mainProbe: async () => { throw new Error('probe down'); },
    recoveryProbe: async () => { throw new Error('recovery down'); },
  });
  const ensure = vm.runInContext('__ensure', context);
  const admitted = vm.runInContext('__admitted', context);

  // Deferred probe: admission closed while the authoritative query is in flight.
  let releaseProbe;
  const gated = createHydrationCompositionContext({
    mainProbe: () => new Promise((resolve) => { releaseProbe = () => resolve({ state: 'idle' }); }),
  });
  const gatedEnsure = vm.runInContext('__ensure', gated);
  const gatedAdmitted = vm.runInContext('__admitted', gated);
  const flight = gatedEnsure.call(gated);
  assert.equal(gatedAdmitted.call(gated, 'start'), false);
  assert.equal(gatedAdmitted.call(gated, 'stop'), false);
  releaseProbe();
  await flight;
  assert.equal(gated.recordingHydrated, true);
  // Real UI transition: the shipped updateButtonUI enables the Start control.
  assert.equal(gated.recordBtn.disabled, false);
  assert.equal(gated.micSelect.disabled, false);
  assert.equal(gatedAdmitted.call(gated, 'start'), true);

  // Rejected probe: gate stays closed, failure is surfaced, controls frozen.
  await ensure.call(context);
  assert.equal(context.recordingHydrated, false);
  assert.equal(admitted.call(context, 'start'), false);
  assert.equal(admitted.call(context, 'stop'), false);
  assert.equal(context.recordBtn.disabled, true);
  assert.ok(context.logged.some((line) => line.includes('Could not confirm whether a recording is in progress')));
});

test('shipped hydration composition admits capture despite recovery failures, then recovers', async () => {
  let recoveryCalls = 0;
  const context = createHydrationCompositionContext({
    mainProbe: async () => ({ state: 'idle' }),
    recoveryProbe: async () => {
      recoveryCalls += 1;
      if (recoveryCalls <= 2) {
        throw new Error(`recovery down (${recoveryCalls})`);
      }
      return { status: 'idle' };
    },
  });
  const ensure = vm.runInContext('__ensure', context);
  const admitted = vm.runInContext('__admitted', context);

  // Recovery fails but capture succeeds: admission opens (P1-B decoupling).
  await ensure.call(context);
  assert.equal(context.recordingHydrated, true);
  assert.equal(context.recordBtn.disabled, false);
  assert.equal(admitted.call(context, 'start'), true);
  assert.ok(context.logged.some((line) => line.includes('Could not check for interrupted recordings')));

  // Two failures then success across attempts: a later retry still recovers.
  let attempt = 0;
  const retryCtx = createHydrationCompositionContext({
    mainProbe: async () => {
      attempt += 1;
      if (attempt === 1) {
        throw new Error('capture down');
      }
      return { state: 'idle' };
    },
    recoveryProbe: async () => { throw new Error('recovery down'); },
  });
  const retryEnsure = vm.runInContext('__ensure', retryCtx);
  const retryAdmitted = vm.runInContext('__admitted', retryCtx);
  await retryEnsure.call(retryCtx);
  assert.equal(retryCtx.recordingHydrated, false);
  assert.equal(retryAdmitted.call(retryCtx, 'start'), false);
  // Hydration failure resets the one-shot guard so the init finally can retry.
  assert.equal(retryCtx.hydratedCaptureState, false);
  await retryEnsure.call(retryCtx);
  assert.equal(retryCtx.recordingHydrated, true);
  assert.equal(retryAdmitted.call(retryCtx, 'start'), true);
  assert.ok(retryCtx.logged.some((line) => line.includes('Recording state confirmed')));
});

test('real quit-progress wiring closes and reopens admission with UI transitions', () => {
  const context = createHydrationCompositionContext({
    mainProbe: async () => ({ state: 'idle' }),
  });
  const admitted = vm.runInContext('__admitted', context);
  assert.equal(context.quitCallbacks.length, 1);
  const onQuitProgress = context.quitCallbacks[0];

  // Hydrated idle admits Start with an enabled control (mirrors init's
  // pre-hydration setRecordingState('idle') before the gate opens).
  context.recordingHydrated = true;
  context.recordingState = 'idle';
  vm.runInContext('updateButtonUI(); updateControlsState();', context);
  assert.equal(context.recordBtn.disabled, false);
  assert.equal(admitted.call(context, 'start'), true);

  let closedConfirmation = false;
  context.closeSummaryLanguageConfirmation = (value) => { closedConfirmation = value === null; };
  // QUIT_RECORDING (emitted by the async recording-quit path) closes admission.
  onQuitProgress({ message: 'Stopping and saving the current recording before quitting…', code: 'QUIT_RECORDING' });
  assert.equal(context.rendererQuitCommitted, true);
  assert.equal(closedConfirmation, true);
  assert.equal(context.recordBtn.disabled, true);
  assert.equal(context.micSelect.disabled, true);
  assert.equal(admitted.call(context, 'start'), false);
  assert.equal(admitted.call(context, 'stop'), false);

  // QUIT_CANCELLED reopens admission without logging.
  const logsBefore = context.logged.length;
  onQuitProgress({ code: 'QUIT_CANCELLED', message: '' });
  assert.equal(context.rendererQuitCommitted, false);
  assert.equal(context.recordBtn.disabled, false);
  assert.equal(admitted.call(context, 'start'), true);
  assert.equal(context.logged.length, logsBefore);
});

test('AI status failure renders a single-flight inline retry', async () => {
  const appSource = readAppSource();
  const start = appSource.indexOf('async function refreshAiAddonSettings() {');
  assert.notEqual(start, -1);
  const end = appSource.indexOf('\n}\n\nasync function refreshHomeAiAddonPrompt()', start);
  assert.notEqual(end, -1);
  const refreshSrc = appSource.slice(start, end + 2);
  const context = {
    aiAddonStatusRefreshPromise: null,
    aiAddonStatusSnapshot: null,
    summaryDeviceCheckGeneration: 0,
    getAiAddonStatusCalls: 0,
    failNext: true,
    logged: [],
    badges: [],
    retryHidden: [],
    console,
  };
  context.window = {
    electronAPI: {
      getAiAddonStatus: async () => {
        context.getAiAddonStatusCalls += 1;
        if (context.failNext) {
          throw new Error('status probe failed');
        }
        return { features: {} };
      },
    },
  };
  context.document = {
    getElementById: (id) => {
      if (id === 'ai-addons-status-badge') {
        return { id };
      }
      if (id === 'ai-addon-retry-row') {
        return {
          set hidden(value) { context.retryHidden.push(value); },
          get hidden() { return context.retryHidden[context.retryHidden.length - 1]; },
        };
      }
      return { id };
    },
  };
  context.addLog = (message) => context.logged.push(message);
  context.setStatusBadge = (badge, status) => context.badges.push(status);
  context.updateAiAddonSettings = () => {};
  context.updateHomeAiAddonCTA = () => {};
  context.showAiAddonCheckFailure = (error) => context.retryHidden.push(!error);
  vm.createContext(context);
  vm.runInContext(`${refreshSrc}\nthis.__refresh = refreshAiAddonSettings;`, context);
  const refresh = vm.runInContext('__refresh', context);

  // First read fails: error badge, visible retry.
  const first = await refresh.call(context);
  assert.equal(first, null);
  assert.ok(context.badges.includes('error'));
  assert.equal(context.retryHidden[context.retryHidden.length - 1], false);

  // Single-flight: two concurrent retries share one probe.
  context.failNext = false;
  context.getAiAddonStatusCalls = 0;
  const [a, b] = await Promise.all([refresh.call(context), refresh.call(context)]);
  assert.ok(a && b);
  assert.equal(context.getAiAddonStatusCalls, 1);
  assert.equal(context.retryHidden[context.retryHidden.length - 1], true);
});

test('settings listener setup binds the status retry button exactly once across repeated opens', () => {
  const appSource = readAppSource();
  const listenersById = new Map();
  const context = {
    aiAddonSettingsListenersBound: false,
    console,
    window: { electronAPI: {} },
    document: {
      getElementById: (id) => {
        if (!listenersById.has(id)) {
          listenersById.set(id, []);
        }
        return {
          id,
          addEventListener: (type) => { listenersById.get(id).push(type); },
        };
      },
      querySelectorAll: () => [],
    },
    registerCleanup: () => {},
  };
  vm.createContext(context);
  vm.runInContext(extractBalancedSource(appSource, 'function setupAiAddonSettingsListeners() {'), context);

  // Repeated Settings opens (first paint + every revisit) re-invoke setup.
  vm.runInContext('setupAiAddonSettingsListeners()', context);
  const afterFirst = new Map([...listenersById].map(([id, types]) => [id, [...types]]));
  vm.runInContext('setupAiAddonSettingsListeners(); setupAiAddonSettingsListeners()', context);

  // No listener growth on any control, and the retry button has exactly one click.
  assert.deepEqual(
    [...listenersById].map(([id, types]) => [id, [...types]]),
    [...afterFirst],
  );
  assert.deepEqual(listenersById.get('retry-ai-addon-status-btn'), ['click']);
});

test('Download Log keeps exactly 250 entries across single and multiline appends', () => {
  const appSource = readAppSource();
  const start = appSource.indexOf('function appendAiAddonLog(text) {');
  assert.notEqual(start, -1);
  const end = appSource.indexOf('\n}\n\nfunction shouldLogAiAddonProgress(', start);
  assert.notEqual(end, -1);
  const appendSrc = appSource.slice(start, end + 2);
  const context = {
    MAX_PROGRESS_LOG_ENTRIES: 250,
    toLogText: String,
    logDiv: { style: {} },
    logOutput: { textContent: '', scrollTop: 0, scrollHeight: 0 },
    document: null,
    console,
  };
  context.document = {
    getElementById: (id) => {
      if (id === 'ai-addon-log') {
        return context.logDiv;
      }
      if (id === 'ai-addon-log-output') {
        return context.logOutput;
      }
      return null;
    },
  };
  vm.createContext(context);
  vm.runInContext(`${appendSrc}\nthis.__append = appendAiAddonLog;`, context);
  const append = vm.runInContext('__append', context);
  const physicalLines = () => {
    const parts = context.logOutput.textContent.split('\n');
    if (parts.length > 0 && parts[parts.length - 1] === '') {
      parts.pop();
    }
    return parts;
  };
  for (let index = 0; index < 251; index += 1) {
    vm.runInContext(`__append(${JSON.stringify(`entry-${index}`)})`, context);
  }
  assert.equal(physicalLines().length, 250);
  assert.match(physicalLines()[0], /entry-1/);
  assert.match(physicalLines()[249], /entry-250/);
  vm.runInContext('__append("line-a\\nline-b\\nline-c")', context);
  const afterMultiline = physicalLines();
  assert.equal(afterMultiline.length, 250);
  assert.match(afterMultiline[247], /line-a/);
  assert.match(afterMultiline[248], /line-b/);
  assert.match(afterMultiline[249], /line-c/);
  const timestamped = afterMultiline[249].match(/^\[(.+?)\] line-c$/);
  assert.ok(timestamped);
  assert.match(afterMultiline[247], new RegExp(`^\\[${timestamped[1].replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\] line-a$`));
});

test('removal confirmations and surfaced reasons use disable/enable wording', () => {
  const appSource = readAppSource();
  assert.match(appSource, /Disable and remove the Summaries & Chat model from this computer\?/);
  assert.doesNotMatch(appSource, /confirm\('Remove the local summary model/);
  const manifestSource = [
    'manifest-store.js',
    'manifest-paths.js',
    'summary-runtime-cache.js',
    'summary-runtime-env.js',
    'speakrs-runtime.js',
  ].map((name) => readUtf8(path.join(ROOT, 'src', 'ai-addon', name))).join('\n');
  assert.doesNotMatch(manifestSource, /Remove and reinstall Speaker Identification setup/);
  assert.doesNotMatch(manifestSource, /Your saved token will be kept/);
});

test('clearing Chat scope blocks competing updates and preserves a draft until the scope is saved', async () => {
  const source = readAppSource();
  const chatState = { activeThread: { id: 't1', scope: { type: 'all' } }, navigation: 0 };
  const input = { value: 'A general question' };
  const submissions = [];
  const updates = [];
  const update = Promise.withResolvers();
  const context = vm.createContext({
    chatState,
    chatThreadDetailPending: () => false,
    MAX_QUESTION_CHARS: 2000,
    toggleChatScopePopover() {},
    renderChatOnboardingAndComposer() {},
    renderChatStream() {},
    refreshChatThreadList: async () => {},
    document: { getElementById: () => input },
    autoResizeChatInput() {},
    sendChatQuestionText: async (question) => submissions.push([question, chatState.activeThread.scope]),
    window: {
      electronAPI: {
        updateChatThreadScope: (id, scope) => {
          updates.push([id, scope]);
          return update.promise;
        },
      },
    },
  });
  chatState.drafts = new Map();
  for (const name of ['applyChatScope', 'sendCurrentChatQuestion']) {
    const start = source.indexOf(`async function ${name}(`);
    const end = source.indexOf('\n}\n', start) + 2;
    vm.runInContext(source.slice(start, end), context);
  }

  const scope = { type: 'none', meetingIds: [], tags: [], dateFrom: null, dateTo: null };
  const clearing = context.applyChatScope(scope);
  assert.equal(chatState.scopeUpdatePending, true);
  assert.equal(await context.applyChatScope({ type: 'all' }), false);
  await context.sendCurrentChatQuestion();
  assert.equal(input.value, 'A general question');
  assert.equal(submissions.length, 0);

  update.resolve({ thread: { id: 't1', scope } });
  assert.equal(await clearing, true);
  assert.equal(chatState.scopeUpdatePending, false);
  await context.sendCurrentChatQuestion();
  assert.deepEqual(updates, [['t1', scope]]);
  assert.deepEqual(submissions, [['A general question', scope]]);
});

