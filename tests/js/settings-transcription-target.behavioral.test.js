'use strict';

/** Where Settings > Transcription opens, and what gets the focus there. */

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadRendererPage, settle } = require('./renderer-page-helpers');

const SECTION = 'transcription-settings';
const SMALL = 'qwen3-asr-0.6b';

/** A page whose Settings are still loading. `finish` ends that, after the change it is given. */
function open({ missing } = {}) {
  const loaded = loadRendererPage({ missing });
  const { page, document, byId, set } = loaded;
  const panes = ['record', 'history', 'chat', 'settings'].map((name) => byId(`${name}-tab`));
  document.querySelectorAll = (selector) => (selector === '.tab-pane' ? panes : []);
  byId('record-tab').classList.add('active');
  set({ transcriptionEnginePreferences: { activeEngine: 'qwen3-asr', transcriptionLanguage: 'auto', qwen3Asr: { modelId: SMALL } } });
  const scrolls = [];
  if (byId(SECTION)) byId(SECTION).scrollIntoView = (options) => { scrolls.push([options.block, options.behavior]); };
  const tabs = [];
  page.setSettingsTranscriptionTab = (engine) => { tabs.push(engine); };
  // As in index.html: Repair is not shown until the status asks for it.
  byId('parakeet-repair-btn').hidden = true;
  const drawQwenRepair = (modelId = SMALL, action = 'repair') => {
    const button = document.createElement('button');
    Object.assign(button.dataset, { qwenAction: action, modelId });
    byId('qwen-model-list').append(button);
    return button;
  };
  let end;
  const promise = new Promise((resolve, reject) => { end = { resolve, reject }; });
  page.initSettingsTab = () => { page.initSettingsTab.promise = promise; return promise; };
  page.refreshStorageUsage = async () => {};
  const finish = async (change = () => {}, how = 'resolve') => {
    change();
    end[how](how === 'reject' ? new Error('no status') : undefined);
    await settle();
  };
  return { ...loaded, scrolls, tabs, finish, drawQwenRepair, focused: () => document.activeElement };
}

test('the first opening jumps to the section and later ones scroll smoothly', async () => {
  const view = open();
  view.page.openSettingsAtTranscription();
  assert.equal(view.byId('settings-tab').classList.contains('active'), true);
  // The cards above are drawn during a smooth scroll, which then stops short.
  assert.deepEqual(view.scrolls, [['start', 'auto']]);
  await view.finish();
  assert.deepEqual(view.scrolls, [['start', 'auto']], 'the end of loading does not scroll again');
  view.page.activateTab('history');
  view.page.openSettingsAtTranscription();
  assert.deepEqual(view.scrolls, [['start', 'auto'], ['start', 'smooth']]);
});

test('without a named engine neither a tab nor a set-up button of one engine is picked', async () => {
  const view = open();
  view.page.openSettingsAtTranscription();
  assert.deepEqual([view.focused().id, view.focused().focusOptions.preventScroll], [SECTION, true]);
  await view.finish();
  assert.equal(view.focused().id, SECTION);
  assert.deepEqual(view.tabs, []);
});

test('a named engine shows its tab, and its Repair button gets the focus once it is drawn', async () => {
  const parakeet = open();
  parakeet.page.openSettingsAtTranscription({ focusRepair: true, engine: 'parakeet' });
  assert.equal(parakeet.focused().id, SECTION);
  await parakeet.finish(() => { parakeet.byId('parakeet-repair-btn').hidden = false; });
  assert.equal(parakeet.focused().id, 'parakeet-repair-btn');
  assert.deepEqual([...new Set(parakeet.tabs)], ['parakeet']);

  const qwen = open();
  let repair;
  qwen.page.openSettingsAtTranscription({ focusRepair: true, engine: 'qwen3-asr' });
  await qwen.finish(() => {
    qwen.byId('parakeet-repair-btn').hidden = false;
    qwen.drawQwenRepair('qwen3-asr-1.7b');
    qwen.drawQwenRepair(SMALL, 'remove');
    repair = qwen.drawQwenRepair();
  });
  assert.equal(qwen.focused(), repair, 'the button of the chosen model');
  assert.deepEqual([...new Set(qwen.tabs)], ['qwen3-asr']);

  // A named engine that needs no repair, and a Repair button that cannot be used.
  for (const [options, disabled] of [[{ engine: 'parakeet' }, false], [{ engine: 'parakeet', focusRepair: true }, true]]) {
    const view = open();
    view.page.openSettingsAtTranscription(options);
    await view.finish(() => { Object.assign(view.byId('parakeet-repair-btn'), { hidden: false, disabled }); });
    assert.equal(view.focused().id, SECTION);
  }
});

test('the second focus leaves a user alone who has moved on', async () => {
  const start = () => { const view = open(); view.page.openSettingsAtTranscription({ focusRepair: true, engine: 'parakeet' }); return view; };
  const showRepair = (view) => () => { view.byId('parakeet-repair-btn').hidden = false; };

  const moved = start();
  moved.byId('storage-refresh-btn').focus();
  await moved.finish(showRepair(moved));
  assert.equal(moved.focused().id, 'storage-refresh-btn');
  assert.equal(moved.tabs.length, 1, 'the tab stays as the user left it');

  const left = start();
  left.page.activateTab('history');
  left.document.activeElement = left.document.body;
  await left.finish(showRepair(left));
  assert.equal(left.focused(), left.document.body);

  // The element that had the focus was drawn again, so the page has none.
  const redrawn = start();
  await redrawn.finish(() => { showRepair(redrawn)(); redrawn.document.activeElement = redrawn.document.body; });
  assert.equal(redrawn.focused().id, 'parakeet-repair-btn');

  const failed = start();
  await failed.finish(showRepair(failed), 'reject');
  assert.equal(failed.focused().id, SECTION);
});

test('a page without the section still opens Settings', () => {
  const view = open({ missing: [SECTION] });
  assert.doesNotThrow(() => view.page.openSettingsAtTranscription({ engine: 'parakeet' }));
  assert.equal(view.byId('settings-tab').classList.contains('active'), true);
});
