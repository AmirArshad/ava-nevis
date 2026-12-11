'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  SPELLCHECK_DICTIONARY_DOWNLOAD_URL,
  buildMainWindowWebPreferences,
  applySessionSpellcheckPolicy,
  installSessionNetworkPrivacy,
} = require('../../src/main-process/network-privacy');

const ROOT = path.join(__dirname, '..', '..');
const SRC_ROOT = path.join(ROOT, 'src');

function readSource(relativePath) {
  return fs.readFileSync(path.join(ROOT, relativePath), 'utf8').replace(/\r\n/g, '\n');
}

function listJsFiles(dir) {
  const files = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...listJsFiles(fullPath));
    } else if (entry.isFile() && entry.name.endsWith('.js')) {
      files.push(fullPath);
    }
  }
  return files;
}

function createFakeSession(overrides = {}) {
  const calls = [];
  return {
    calls,
    setSpellCheckerLanguages(languages) {
      calls.push(['setSpellCheckerLanguages', languages]);
    },
    setSpellCheckerEnabled(enabled) {
      calls.push(['setSpellCheckerEnabled', enabled]);
    },
    setSpellCheckerDictionaryDownloadURL(url) {
      calls.push(['setSpellCheckerDictionaryDownloadURL', url]);
    },
    ...overrides,
  };
}

test('a session has its dictionary list cleared first, then spellcheck off and the download URL neutralized', () => {
  const session = createFakeSession();
  const result = applySessionSpellcheckPolicy(session, { platform: 'linux' });

  // Order matters: clearing the list is what cancels the pending dictionary
  // load, so it must not sit behind a call that can throw.
  assert.deepEqual(session.calls, [
    ['setSpellCheckerLanguages', []],
    ['setSpellCheckerEnabled', false],
    ['setSpellCheckerDictionaryDownloadURL', SPELLCHECK_DICTIONARY_DOWNLOAD_URL],
  ]);
  assert.deepEqual(result, {
    languagesCleared: true,
    spellcheckDisabled: true,
    downloadUrlNeutralized: true,
  });
});

test('the fallback dictionary URL is a local file: URL that names no network host', () => {
  const url = new URL(SPELLCHECK_DICTIONARY_DOWNLOAD_URL);
  assert.equal(url.protocol, 'file:');
  assert.equal(url.host, '');
  assert.ok(url.pathname.endsWith('/'), 'Electron appends the dictionary file name to this base URL');
  assert.doesNotMatch(SPELLCHECK_DICTIONARY_DOWNLOAD_URL, /gvt1|google|https?:/i);
});

test('one failing spellcheck call does not skip the remaining ones and is reported once', () => {
  const warnings = [];
  const session = createFakeSession({
    setSpellCheckerLanguages() {
      throw new Error('languages rejected');
    },
  });
  const result = applySessionSpellcheckPolicy(session, {
    logger: { warn: (...args) => warnings.push(args.join(' ')) },
    platform: 'win32',
  });

  assert.deepEqual(session.calls, [
    ['setSpellCheckerEnabled', false],
    ['setSpellCheckerDictionaryDownloadURL', SPELLCHECK_DICTIONARY_DOWNLOAD_URL],
  ]);
  assert.deepEqual(result, {
    languagesCleared: false,
    spellcheckDisabled: true,
    downloadUrlNeutralized: true,
  });
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /setSpellCheckerLanguages: languages rejected/);
});

test('macOS keeps the system spellchecker on and still clears the list and download URL', () => {
  const session = createFakeSession();
  const result = applySessionSpellcheckPolicy(session, { platform: 'darwin' });

  assert.deepEqual(session.calls, [
    ['setSpellCheckerLanguages', []],
    ['setSpellCheckerDictionaryDownloadURL', SPELLCHECK_DICTIONARY_DOWNLOAD_URL],
  ]);
  assert.deepEqual(result, {
    languagesCleared: true,
    spellcheckDisabled: false,
    downloadUrlNeutralized: true,
  });
});

test('sessions without the spellcheck API are tolerated without warnings', () => {
  const warnings = [];
  const logger = { warn: (...args) => warnings.push(args) };
  for (const session of [null, undefined, {}]) {
    assert.deepEqual(applySessionSpellcheckPolicy(session, { logger, platform: 'linux' }), {
      languagesCleared: false,
      spellcheckDisabled: false,
      downloadUrlNeutralized: false,
    });
  }
  assert.deepEqual(warnings, []);
});

test('the policy is applied to every created session, including later partitions', () => {
  const listeners = [];
  const app = {
    on(eventName, listener) {
      listeners.push([eventName, listener]);
    },
  };
  assert.equal(installSessionNetworkPrivacy(app, { platform: 'linux' }), true);
  assert.equal(listeners.length, 1);
  assert.equal(listeners[0][0], 'session-created');

  const defaultSession = createFakeSession();
  const updaterSession = createFakeSession();
  listeners[0][1](defaultSession);
  listeners[0][1](updaterSession);
  for (const session of [defaultSession, updaterSession]) {
    assert.deepEqual(session.calls[0], ['setSpellCheckerLanguages', []]);
    assert.equal(session.calls.length, 3);
  }

  assert.equal(installSessionNetworkPrivacy(null), false);
  assert.equal(installSessionNetworkPrivacy({}), false);
});

test('main window webPreferences pin the sandbox, isolation and spellcheck off except on macOS', () => {
  for (const [platform, spellcheck] of [['linux', false], ['win32', false], ['darwin', true]]) {
    assert.deepEqual(buildMainWindowWebPreferences({ preloadPath: '/app/src/preload.js', platform }), {
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      spellcheck,
      preload: '/app/src/preload.js',
    }, platform);
  }
  assert.throws(() => buildMainWindowWebPreferences(), TypeError);
  assert.throws(() => buildMainWindowWebPreferences({ preloadPath: '' }), TypeError);
});

test('main.js installs the session policy before readiness and before the single-instance lock', () => {
  const mainSource = readSource('src/main.js');
  // A top-level statement on its own line: not commented out, not behind a
  // platform check and not deferred into a callback.
  const installMatches = [...mainSource.matchAll(/^installSessionNetworkPrivacy\(app\);$/gm)];
  assert.equal(installMatches.length, 1, 'src/main.js must call installSessionNetworkPrivacy(app) once, unconditionally, at module top level');
  assert.equal((mainSource.match(/installSessionNetworkPrivacy\(/g) || []).length, 1);
  const installIndex = installMatches[0].index;
  const lockIndex = mainSource.indexOf('app.requestSingleInstanceLock()');
  const readyIndex = mainSource.indexOf('app.whenReady()');

  assert.notEqual(lockIndex, -1);
  assert.notEqual(readyIndex, -1);
  assert.ok(installIndex < lockIndex, 'the session policy must be registered before any other app.* work');
  assert.ok(installIndex < readyIndex, 'the session policy must be registered before app.whenReady()');
  assert.equal(
    mainSource.slice(0, installIndex).includes('.defaultSession'),
    false,
    'nothing may create the default session before the policy is registered',
  );
});

test('every BrowserWindow in the main process takes its webPreferences from the pinned builder', () => {
  const offenders = [];
  let windowCount = 0;
  for (const file of listJsFiles(SRC_ROOT)) {
    const relativePath = path.relative(ROOT, file).split(path.sep).join('/');
    if (relativePath.startsWith('src/renderer/')) continue;
    const source = fs.readFileSync(file, 'utf8');
    const constructions = source.match(/new\s+BrowserWindow\s*\(/g) || [];
    windowCount += constructions.length;
    if (relativePath === 'src/main-process/network-privacy.js') continue;
    const literalPreferences = source.match(/webPreferences\s*:\s*\{/g) || [];
    if (literalPreferences.length > 0) offenders.push(relativePath);
    if (constructions.length > 0 && !/webPreferences:\s*buildMainWindowWebPreferences\(/.test(source)) {
      offenders.push(relativePath);
    }
  }
  assert.equal(windowCount, 1, 'a new BrowserWindow needs a reviewed webPreferences builder');
  assert.deepEqual(offenders, []);
});

test('only the network privacy module configures the spellchecker, and nothing re-enables it', () => {
  const offenders = [];
  for (const file of listJsFiles(SRC_ROOT)) {
    const relativePath = path.relative(ROOT, file).split(path.sep).join('/');
    if (relativePath === 'src/main-process/network-privacy.js') continue;
    const source = fs.readFileSync(file, 'utf8');
    if (/setSpellChecker|spellcheck\s*:\s*true/.test(source)) offenders.push(relativePath);
  }
  assert.deepEqual(offenders, []);

  const rendererHtml = readSource('src/renderer/index.html');
  assert.doesNotMatch(rendererHtml, /spellcheck\s*=\s*["']?true/i);
});

test('the renderer page cannot open network connections of its own', () => {
  const rendererHtml = readSource('src/renderer/index.html');
  const csp = /http-equiv="Content-Security-Policy"\s+content="([^"]+)"/.exec(rendererHtml);
  assert.ok(csp, 'src/renderer/index.html must declare a Content-Security-Policy');
  const directives = new Map(
    csp[1].split(';').map((part) => part.trim()).filter(Boolean).map((part) => {
      const [name, ...values] = part.split(/\s+/);
      return [name, values];
    }),
  );
  assert.deepEqual(directives.get('connect-src'), ["'none'"]);
  assert.deepEqual(directives.get('default-src'), ["'self'"]);
  for (const [name, values] of directives) {
    for (const value of values) {
      assert.doesNotMatch(value, /^(https?|wss?):|^\*$/i, `${name} must not allow a network origin`);
    }
  }
});
