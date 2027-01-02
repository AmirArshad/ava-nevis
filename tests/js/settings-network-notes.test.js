'use strict';

/** The three lines about the network and the files, under the first sentence of Storage & Data. */

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadRendererPage, outline, plain, settle } = require('./renderer-page-helpers');
const { buildNetworkNotes } = require('../../src/renderer/settings-network-notes-helpers');

const DIRECT = 'AvaNevis uses the network for downloads you start, update checks and any automatic update downloads you enable.';
const STORE = 'AvaNevis uses the network for downloads you start. The store manages updates.';
const ACCOUNT = 'Anyone signed in to this computer with your account can open the recording files.';
const BACKUPS = "Backup or sync tools may copy your recordings. Permanently deleting a recording here doesn't remove those copies.";

const DIRECT_MODE = { distributionMode: 'direct', isStoreBuild: false };
const STORE_MODE = { distributionMode: 'store', isStoreBuild: true, storeChannel: 'microsoft-store' };

test('a Store build says that the store manages updates, anything else names the update checks', () => {
  for (const mode of [DIRECT_MODE, undefined, null, {}, { distributionMode: 'unknown', isStoreBuild: false }]) {
    assert.deepEqual(buildNetworkNotes(mode), [DIRECT, ACCOUNT, BACKUPS], JSON.stringify(mode));
  }
  assert.deepEqual(buildNetworkNotes(STORE_MODE), [STORE, ACCOUNT, BACKUPS]);
  assert.deepEqual(buildNetworkNotes({ distributionMode: 'store' }), [STORE, ACCOUNT, BACKUPS]);
});

/** The group as index.html has it, filled into the fake page before the set-up runs again. */
async function storageGroup(getDistributionMode) {
  const loaded = loadRendererPage({ electronAPI: getDistributionMode ? { getDistributionMode } : {} });
  const { document, byId, page } = loaded;
  const group = byId('storage-data-settings');
  const make = (tag, className) => Object.assign(document.createElement(tag), { className });
  const header = make('div', 'setting-header');
  const sentence = make('p', 'setting-description');
  sentence.textContent = 'All recordings are stored on this computer.';
  const usage = make('div', 'gpu-info storage-usage-list');
  group.append(header, sentence, usage);
  const setUp = async () => {
    page.setupSettingsNetworkNotes();
    await settle();
  };
  await setUp();
  const lines = () => plain(group.children[2].children.map((item) => [item.tagName, item.textContent]));
  return { ...loaded, group, header, sentence, usage, setUp, lines };
}

test('the list goes directly under the first sentence, and nothing else moves', async () => {
  const { group, header, sentence, usage, lines } = await storageGroup(async () => DIRECT_MODE);
  const [first, second, list, last] = group.children;
  assert.deepEqual([first === header, second === sentence, last === usage, group.children.length], [true, true, true, 4]);
  assert.deepEqual([list.tagName, list.className], ['UL', 'setting-description settings-network-notes']);
  assert.deepEqual(lines(), [['LI', DIRECT], ['LI', ACCOUNT], ['LI', BACKUPS]]);
  assert.equal(sentence.textContent, 'All recordings are stored on this computer.');
});

test('the list is there once, however often it is set up', async () => {
  const { group, setUp } = await storageGroup(async () => DIRECT_MODE);
  const before = outline(group);
  await setUp();
  await setUp();
  assert.equal(outline(group), before);
});

test('a Store build changes the first line, and a failed or missing answer leaves the direct one', async () => {
  assert.equal((await storageGroup(async () => STORE_MODE)).lines()[0][1], STORE);
  assert.equal((await storageGroup(async () => { throw new Error('no answer'); })).lines()[0][1], DIRECT);
  assert.equal((await storageGroup()).lines()[0][1], DIRECT);
});

test('the lines are there before the distribution mode is known', async () => {
  const { lines } = await storageGroup(() => new Promise(() => {}));
  assert.deepEqual(lines(), [['LI', DIRECT], ['LI', ACCOUNT], ['LI', BACKUPS]]);
});

test('the script sets the list up when the page loads it', () => {
  const calls = [];
  const loaded = loadRendererPage({ scripts: [] });
  const group = loaded.byId('storage-data-settings');
  const sentence = loaded.document.createElement('p');
  sentence.className = 'setting-description';
  group.append(sentence);
  loaded.page.settingsNetworkNotesHelpers = { buildNetworkNotes };
  loaded.page.getCachedDistributionMode = () => { calls.push('mode'); return new Promise(() => {}); };
  loaded.run(require('./renderer-source-helpers').readRendererFile('settings-network-notes.js'));
  assert.deepEqual([group.children.length, calls], [2, ['mode']]);
});

test('a page without the group is left alone', () => {
  const loaded = loadRendererPage({ missing: ['storage-data-settings'] });
  assert.doesNotThrow(() => loaded.page.setupSettingsNetworkNotes());
});
