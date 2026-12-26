'use strict';

/** What the page must not do again and again, or twice, when nothing asks for it. */

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadRendererPage, settle } = require('./renderer-page-helpers');

test('each visit to Settings reads the storage once, also the first', async () => {
  const reads = [];
  const answers = { getStorageUsage: async () => { reads.push('disk'); return { totalBytes: 5000 + reads.length }; } };
  const electronAPI = new Proxy(answers, { get: (known, name) => known[name] || (String(name).startsWith('on') ? () => () => {} : async () => ({})) });
  const { page, byId, run } = loadRendererPage({ electronAPI });
  page.placeRecordingView = () => {};
  page.refreshRecentlyDeletedStorage = async () => { reads.push('deleted'); return 0; };
  for (let visit = 1; visit <= 3; visit += 1) {
    reads.length = 0;
    page.activateTab('settings');
    assert.deepEqual(reads, ['deleted', 'disk'], `visit ${visit} asks at once`);
    await run('initSettingsTab.promise'); // eslint-disable-line no-await-in-loop
    await settle(); // eslint-disable-line no-await-in-loop
    assert.deepEqual(reads, ['deleted', 'disk'], `visit ${visit}`);
    assert.equal(byId('storage-usage-total').textContent, run('formatStorageBytes')(5002));
    page.activateTab('record');
  }
});

test('a closed recording menu looks at nothing when the page scrolls, is resized or is clicked', () => {
  const { page, document, byId, run } = loadRendererPage({ globals: { MutationObserver: class { observe() {} } } });
  page.setupRecordingMenu();
  let looks = 0;
  for (const element of [byId('recording-menu'), byId('recording-menu-btn')]) {
    const { contains } = element;
    element.contains = (...args) => { looks += 1; return contains.apply(element, args); };
  }
  const pane = document.createElement('div');
  pane.contains = () => { looks += 1; return true; };
  const events = [['scroll', page], ['resize', page], ['pointerdown', document], ['focusin', document]];
  for (const [name, target] of events) target.fire(name, { target: pane });
  assert.equal(looks, 0);
  // An open one still closes with each of them.
  byId('recording-menu').hidePopover = () => {};
  for (const [name, target] of events) {
    run('recordingMenu').open = true;
    target.fire(name, { target: pane });
    assert.equal(run('recordingMenu').open, false, name);
  }
});
