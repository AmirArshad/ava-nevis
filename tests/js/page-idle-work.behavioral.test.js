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
