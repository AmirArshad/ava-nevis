'use strict';

// The switch for the messages of the system, and what a click on a message opens.

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadRendererPage, plain, settle } = require('./renderer-page-helpers');

function open({ settings } = {}) {
  const told = [];
  let click;
  const loaded = loadRendererPage({ electronAPI: {
    setWorkNotices: async (enabled) => { told.push(enabled); },
    onWorkNoticeOpened: (callback) => { click = callback; return () => {}; },
  } });
  const opened = [];
  Object.assign(loaded.page, {
    openMeetingAtTimestamp: async (...args) => { opened.push(plain(args)); return true; },
    revealMeetingDetails: () => {},
    navigateToDownloadSettings: (place) => opened.push(place),
    activateTab: (tab) => opened.push(tab),
    isKeyboardShortcutDialogOpen: () => false,
  });
  if (settings) loaded.page.saveSettings(settings);
  const { document, byId } = loaded;
  const nextLink = document.querySelector('.settings-subnav a[href="#keyboard-shortcuts-settings"]');
  document.body.append(nextLink);
  document.body.append(byId('keyboard-shortcuts-settings'));
  loaded.page.setupWorkNotices();
  const toggle = document.body.querySelector('#work-notices-toggle');
  return { ...loaded, told, opened, toggle, click: (place) => click(place) };
}

test('the switch is on until it is turned off, and main is told at the start and at each change', async () => {
  const { page, toggle, told } = open();
  assert.deepEqual([toggle.checked, told], [true, [true]]);
  toggle.checked = false;
  toggle.fire('change');
  await settle();
  assert.deepEqual([told, page.loadSettings().workNotices], [[true, false], false]);
  const again = open({ settings: { workNotices: false } });
  assert.deepEqual([again.toggle.checked, again.told], [false, [false]]);
});

test('a click opens the recording, the Library or the place of the download', async () => {
  const { click, opened } = open();
  for (const place of [
    { kind: 'transcript', id: '7' }, { kind: 'summary', id: '7' }, { kind: 'transcript', id: null },
    { kind: 'download', id: 'summary' }, { kind: 'download', id: 'tinyasr:tinyasr-fa' }, { kind: 'download', id: null },
  ]) await click(place);
  assert.deepEqual(opened, [['7', null, 'transcript'], ['7', null, 'summary'], 'history', 'summary', 'transcription', 'transcription']);
});

test('a click leaves an open dialog alone', async () => {
  const { page, click, opened } = open();
  page.isKeyboardShortcutDialogOpen = () => true;
  await click({ kind: 'transcript', id: '7' });
  assert.deepEqual(opened, []);
});
