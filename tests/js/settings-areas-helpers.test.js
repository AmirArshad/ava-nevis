'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { describeLinkSigns, getDownloadArea } = require('../../src/renderer/settings-areas-helpers');

test('a link shows a repair and a download beside each other, and says both', () => {
  const nothing = { warning: '', progress: '', spoken: '' };
  for (const [facts, expected] of [
    [undefined, nothing],
    [{ percent: 42 }, nothing],
    [{ needsRepair: true, hasFailure: true }, { warning: 'Needs repair', progress: '', spoken: 'Needs repair' }],
    [{ hasFailure: true }, { warning: 'Needs attention', progress: '', spoken: 'Needs attention' }],
    [{ isLoading: true, percent: 0 }, { warning: '', progress: '↓0%', spoken: 'Downloading 0%' }],
    [{ isLoading: true, percent: null }, { warning: '', progress: '↓', spoken: 'Downloading' }],
    [{ needsRepair: true, isLoading: true, percent: 41.6 }, { warning: 'Needs repair', progress: '↓42%', spoken: 'Needs repair, Downloading 42%' }],
  ]) assert.deepEqual(describeLinkSigns(facts), expected);
});

test('each download belongs to the area that the downloads list leads to', () => {
  assert.equal(getDownloadArea('transcription'), 'transcription-settings');
  for (const target of ['summary', 'diarization', 'ai-addons', undefined]) assert.equal(getDownloadArea(target), 'ai-addons-settings');
});
