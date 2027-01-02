'use strict';

/** userData/settings-from-electron.json: the copy of the page's settings that a later version reads. */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const acorn = require('acorn');
const { createSettingsCopy, SETTING_NAMES, MAX_COPY_BYTES } = require('../../src/main/settings-copy');
const { loadRendererPage } = require('./renderer-page-helpers');
const { listRendererScripts, readRendererFile } = require('./renderer-source-helpers');

const NOTHING_KEPT = { settings: {}, devConsoleOpen: false, diarizationSetupPromptDismissed: false, summarySetupPromptsDismissed: false };
const settle = () => new Promise((resolve) => { setImmediate(resolve); });

/** The handler of main over a real folder. `fileSystem` replaces functions of fs. */
function openMain(t, fileSystem = {}) {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'settings-copy-'));
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  const log = [];
  t.mock.method(console, 'warn', (...parts) => log.push(parts.join(' ')));
  const handlers = {};
  createSettingsCopy({
    userDataPath: folder,
    fs: { ...fs, ...fileSystem },
    assertTrustedRendererSender: (event) => { if (event !== 'page') throw new Error('untrusted'); },
  }).registerIpc({ handle: (channel, handler) => { handlers[channel] = handler; } });
  const file = path.join(folder, 'settings-from-electron.json');
  return {
    folder, log, file,
    save: (copy, event = 'page') => handlers['save-settings-copy'](event, copy),
    read: () => JSON.parse(fs.readFileSync(file, 'utf8')),
  };
}

/** The real scripts of the page, joined to the handler. What Electron sends is a copy, as here. */
function openPage(main, stored = {}) {
  const sent = [];
  const opened = loadRendererPage({
    electronAPI: {
      saveSettingsCopy: async (copy) => { sent.push(structuredClone(copy)); return main.save(structuredClone(copy)); },
    },
  });
  for (const [key, value] of Object.entries(stored)) opened.page.localStorage.setItem(key, value);
  return { ...opened, sent };
}

test('a settled profile that changes nothing is written at every start', async (t) => {
  const main = openMain(t);
  const { page, run, sent } = openPage(main, {
    'avanevis-settings': JSON.stringify({ summaryLanguage: 'de', micId: 'alsa:0' }),
    'avanevis-diarization-setup-prompt-dismissed': '1',
  });
  const app = readRendererFile('app.js');
  const start = app.slice(app.indexOf('\nsetupChatWorkspace();\n'));
  const calls = [...start.matchAll(/^(?:void )?(\w+)\(\);$/gm)].map(([, name]) => name);
  assert.ok(calls.includes('init') && calls.includes('copySettingsToMain'), 'the start of app.js hands the settings to main');
  for (const name of calls) if (name !== 'copySettingsToMain') page[name] = () => {};
  run(start);
  await settle();
  assert.equal(sent.length, 1);
  assert.deepEqual(main.read(), {
    version: 1, ...NOTHING_KEPT, settings: { summaryLanguage: 'de', micId: 'alsa:0' }, diarizationSetupPromptDismissed: true,
  });
});

test('each thing that the page keeps reaches the file after its change', async (t) => {
  const main = openMain(t);
  const { run, byId } = openPage(main);
  run("saveSettings({ defaultCaptureMode: 'mic-only', language: undefined })");
  await settle();
  assert.deepEqual(main.read(), { version: 1, ...NOTHING_KEPT, settings: { defaultCaptureMode: 'mic-only' } });
  run('dismissDiarizationSetupPrompt()');
  await settle();
  assert.equal(main.read().diarizationSetupPromptDismissed, true);
  run('dismissSummarySetupPrompts()');
  await settle();
  assert.equal(main.read().summarySetupPromptsDismissed, true);
  run('setupDevConsole()');
  byId('dev-console-toggle').click();
  await settle();
  assert.equal(main.read().devConsoleOpen, true);
  byId('dev-console-toggle').click();
  await settle();
  assert.equal(main.read().devConsoleOpen, false);
  assert.equal(main.read().settings.defaultCaptureMode, 'mic-only', 'the other values stay');
});

test('of many changes at once the last state is in the file, whole', async (t) => {
  const main = openMain(t);
  const { run, sent } = openPage(main);
  run("for (let i = 0; i < 200; i += 1) saveSettings({ summaryLanguage: `l${i}` })");
  await settle();
  assert.equal(sent.length, 1, 'the changes of one moment are one message');
  assert.equal(main.read().settings.summaryLanguage, 'l199');
  for (let i = 0; i < 50; i += 1) {
    run(`saveSettings({ summaryLanguage: 'm${i}' })`);
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(main.read().settings.summaryLanguage, `m${i}`, 'it is on the disk when main has taken the message');
  }
  assert.deepEqual(fs.readdirSync(main.folder), ['settings-from-electron.json'], 'no temporary file stays');
});

test('a failed write leaves the page and the older file alone, is logged and is tried again at the next change', async (t) => {
  let isFull = false;
  const main = openMain(t, {
    writeFileSync: (...args) => { if (isFull) throw Object.assign(new Error('ENOSPC: /Users/someone'), { code: 'ENOSPC' }); return fs.writeFileSync(...args); },
  });
  const { run } = openPage(main);
  run("saveSettings({ summaryLanguage: 'fa' })");
  await settle();
  isFull = true;
  run("saveSettings({ summaryLanguage: 'de' })");
  await settle();
  assert.equal(run('loadSettings().summaryLanguage'), 'de');
  assert.equal(main.read().settings.summaryLanguage, 'fa');
  assert.deepEqual(main.save(NOTHING_KEPT), { ok: false });
  assert.equal(main.log.length, 2);
  assert.match(main.log[0], /ENOSPC/);
  assert.doesNotMatch(main.log[0], /someone/);
  isFull = false;
  run('saveSettings({ workNotices: false })');
  await settle();
  assert.deepEqual(main.read().settings, { summaryLanguage: 'de', workNotices: false });
});

test('a storage that cannot be read does not replace the file with an empty one', async (t) => {
  const main = openMain(t);
  const { page, run, sent } = openPage(main);
  page.localStorage.getItem = () => { throw new Error('blocked'); };
  run('copySettingsToMain()');
  await settle();
  assert.deepEqual(sent, []);
});

test('only the page of the app may write, and only what belongs there', (t) => {
  const main = openMain(t);
  assert.throws(() => main.save(NOTHING_KEPT, 'another page'), /untrusted/);
  const loop = {};
  loop.parakeet = loop;
  for (const wrong of [
    undefined, null, [], 'text', {}, { settings: {} }, { ...NOTHING_KEPT, title: 'Interview' }, { ...NOTHING_KEPT, devConsoleOpen: '1' },
    { ...NOTHING_KEPT, settings: [] }, { ...NOTHING_KEPT, settings: null }, { ...NOTHING_KEPT, settings: loop },
    { ...NOTHING_KEPT, settings: { qwen3Asr: { contextTerms: 'ä'.repeat(MAX_COPY_BYTES / 2) } } },
  ]) {
    assert.throws(() => main.save(wrong), TypeError);
  }
  assert.equal(fs.existsSync(main.file), false);
  main.save({ ...NOTHING_KEPT, settings: { workNotices: true, title: 'Interview', transcript: 'What was said' } });
  assert.deepEqual(main.read().settings, { workNotices: true }, 'a name that is no setting is left out');
});

/** A profile in which every setting was made, each with a value as the page stores it. */
const FULL_PROFILE = {
  schemaVersion: 1, activeEngine: 'qwen3-asr', transcriptionLanguage: 'fa', engineLanguages: { 'qwen3-asr': 'fa' },
  whisper: { language: 'en', modelSize: 'small' }, parakeet: { adapterId: 'windows-cuda', device: 'cuda' },
  qwen3Asr: { modelId: 'qwen3-asr-1.7b', contextTerms: 'AvaNevis, آوانویس', device: 'cuda' },
  recordingLanguages: ['fa', 'sr-Latn'], usualLanguage: 'fa', languageModels: { fa: 'qwen3-asr-1.7b' },
  declinedLanguageModels: { de: 'parakeet-tdt-0.6b-v3' }, declinedLanguageCheck: true, keptAuto: 'parakeet',
  defaultCaptureMode: 'mic-only', micId: '0', micDevice: { id: '0', name: 'Mikrofon', hostApi: 'WASAPI' }, desktopId: '', desktopDevice: null,
  summaryLanguage: 'de', summaryProfile: 'balanced', defaultExportFormat: 'srt', exportIncludeTimestamps: false, exportIncludeSpeakers: true, workNotices: false,
  onboardingCompleted: true, onboardingVersion: 1, onboardingOpenStep: '', onboardingDownloadStarted: false, startedDownloads: ['diarization'],
  lastAppVersion: '0.5.7', modelUpdateReview: 'later', modelUpdateRemovals: ['qwen3-asr-0.6b'], hasRecordedBefore: true, recordingReminderSeen: true,
  backgroundTranscriptionTipSeen: true, libraryCopyNoteSeen: true, savedFileGoneTold: ['2027-01-02_10-00-00.capture'],
};

test('a profile with every setting reaches the file whole', async (t) => {
  assert.deepEqual(Object.keys(FULL_PROFILE).sort(), [...SETTING_NAMES].sort(), 'a new setting gets a value here too');
  const main = openMain(t);
  const { run } = openPage(main, {
    'avanevis-settings': JSON.stringify(FULL_PROFILE), 'avanevis-devconsole-open': '1',
    'avanevis-diarization-setup-prompt-dismissed': '1', 'avanevis-summary-setup-prompts-dismissed': '1',
  });
  run('copySettingsToMain()');
  await settle();
  assert.deepEqual(main.read(), {
    version: 1, settings: FULL_PROFILE, devConsoleOpen: true, diarizationSetupPromptDismissed: true, summarySetupPromptsDismissed: true,
  });
});

test('damaged settings count as none for the page, and so in the copy', async (t) => {
  const main = openMain(t);
  const { run } = openPage(main, { 'avanevis-settings': '{"summaryLanguage":', 'avanevis-devconsole-open': '1' });
  run('copySettingsToMain()');
  await settle();
  assert.deepEqual(main.read(), { version: 1, ...NOTHING_KEPT, devConsoleOpen: true });
});

/**
 * The names written out in a `{ … }` that is handed to one of these functions, or read from `loadSettings()`. Not found
 * are names that a helper returns (such as `usualLanguage`) and computed ones (`micId`).
 */
function findSavedNames(source) {
  const names = new Set();
  const addObject = (node) => {
    if (node?.type === 'ConditionalExpression') { addObject(node.consequent); addObject(node.alternate); return; }
    if (node?.type === 'LogicalExpression') { addObject(node.left); addObject(node.right); return; }
    if (node?.type !== 'ObjectExpression') return;
    for (const property of node.properties) {
      if (property.type === 'SpreadElement') addObject(property.argument);
      else if (!property.computed) names.add(property.key.name || property.key.value);
    }
  };
  const visit = (node) => {
    if (!node || typeof node.type !== 'string') return;
    if (node.type === 'CallExpression' && /^(saveSettings|saveLanguageChange|persistTranscriptionEnginePreferences)$/.test(node.callee.name)) addObject(node.arguments[0]);
    if (node.type === 'MemberExpression' && !node.computed && node.object.type === 'CallExpression' && node.object.callee.name === 'loadSettings') names.add(node.property.name);
    for (const value of Object.values(node)) (Array.isArray(value) ? value : [value]).forEach((child) => { if (child && typeof child === 'object') visit(child); });
  };
  visit(acorn.parse(source, { ecmaVersion: 'latest' }));
  return names;
}

test('a setting whose name stands where the page saves or reads it is one that main accepts', () => {
  const names = new Set(listRendererScripts().flatMap((script) => [...findSavedNames(readRendererFile(script))]));
  // Retired with Whisper: saveTranscriptionEnginePreferences removes both.
  for (const retired of ['language', 'modelSize']) names.delete(retired);
  assert.ok(names.size > 15, 'the settings were not found');
  assert.deepEqual([...names].filter((name) => !SETTING_NAMES.includes(name)), [], 'add a new setting to SETTING_NAMES in src/main/settings-copy.js');
});
