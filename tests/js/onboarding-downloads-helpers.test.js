'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  countDownloads, describeButtons, describePause, describeSetupFailure, describeSetupShortage, describeShortage, listRemaining, listSetupModels, neededBytes, sumDownload,
} = require('../../src/renderer/onboarding-downloads-helpers');

const row = (state, extra = {}) => ({ state, name: 'TinyASR Persian', ready: state === 'installed', ...extra });
const model = (state, extra) => ({ row: row(state, extra) });
const PART = { savedBytes: 5, actions: [{ id: 'download', label: 'Resume' }] };

test('the list has what the languages need and what was ticked, without what is ready and was not just downloaded', () => {
  const rows = new Map([['a', row('installed')], ['b', row('not-installed')], ['c', row('installed')], ['d', row('not-installed')]]);
  const used = [{ modelId: 'a', languages: ['en'] }, { modelId: 'b', languages: ['fa'] }, { modelId: 'c', languages: ['ja'] }];
  const list = listSetupModels({ used, extras: ['d'], rows, finished: new Set(['c']) });
  assert.deepEqual(list.map((item) => [item.modelId, item.languages]), [['b', ['fa']], ['c', ['ja']], ['d', []]]);
});

test('the space needed is all downloads together and the most room one of them takes on top', () => {
  const list = [model('not-installed', { sizeBytes: 100, requiredFreeBytes: 150 }), model('not-installed', { sizeBytes: 40, requiredFreeBytes: 140 }),
    model('installed', { sizeBytes: 999 })];
  assert.equal(sumDownload(list), 140);
  assert.equal(neededBytes(list), 240);
  assert.equal(describeShortage(240e6, 8e6), 'Not enough free space on this computer. 240 MB needed · 8 MB free.');
  assert.equal(describeShortage(240, 241), '');
  assert.equal(describeShortage(240, -1), '', 'a free space that cannot be read stops nothing');
});

test('the buttons offer the next step, and always a way on while nothing runs', () => {
  const buttons = (models, extra = {}) => describeButtons({ models, shortage: '', isPaused: false, ...extra });
  const off = { download: '', pause: false, onward: false, without: false };
  assert.deepEqual(buttons([model('downloading'), model('waiting')]), { ...off, pause: true, onward: true });
  // While it stops, nothing new is offered: the press that starts again comes when it has ended.
  const stopping = { row: { ...model('downloading').row, isStopping: true } };
  assert.deepEqual(buttons([stopping, model('not-installed')], { isPaused: true }), { ...off, pause: 'stopping', onward: true });
  // Beside a running download, a model that is not queued still has its button.
  for (const [models, extra, label] of [
    [[model('downloading'), model('not-installed')], { isPaused: true }, 'Download'],
    [[model('downloading'), model('failed')], {}, 'Try again'],
    [[model('downloading'), model('not-installed')], { shortage: 'Not enough' }, 'Check again'],
  ]) {
    assert.deepEqual(buttons(models, extra), { ...off, download: label, pause: true, onward: true }, label);
  }
  assert.deepEqual(buttons([model('installed'), model('unavailable')]), { ...off, onward: true });
  for (const [models, extra, label] of [
    [[model('not-installed')], {}, 'Download'],
    [[model('not-installed'), model('not-installed')], {}, 'Download all'],
    [[model('not-installed')], { isPaused: true }, 'Resume'],
    [[model('not-installed', PART), model('not-installed')], {}, 'Resume'],
    [[model('not-installed', { savedBytes: 5, actions: [{ id: 'download', label: 'Download' }] })], {}, 'Download'],
    [[model('no-space', PART)], {}, 'Check again'],
    [[model('not-installed', PART)], { shortage: 'Not enough' }, 'Check again'],
    [[model('failed'), model('not-installed')], {}, 'Try again'],
    [[model('failed'), model('failed')], {}, 'Try again'],
    [[model('no-space')], {}, 'Check again'],
    [[model('not-installed')], { shortage: 'Not enough' }, 'Check again'],
    [[model('checking')], {}, 'Checking…'],
  ]) {
    assert.deepEqual(buttons(models, extra), { ...off, download: label, without: true }, label);
  }
});

test('beside "Resume" stands that it goes on, unless the space is too small', () => {
  const buttons = (extra) => ({ download: '', pause: false, onward: false, without: false, ...extra });
  assert.equal(describePause(buttons({ download: 'Resume', wasPaused: true })), 'Paused. Resume where you left off.');
  assert.equal(describePause(buttons({ download: 'Resume' })), 'Your progress was saved. Resume where you left off.');
  assert.equal(describePause(buttons({ download: 'Resume', shortage: 'Not enough space.' })), '');
  for (const label of ['', 'Download all', 'Try again', 'Checking…']) assert.equal(describePause(buttons({ download: label, pause: true })), '', label);
});

test('of a saved part neither the download nor its room is counted again', () => {
  const list = [model('not-installed', { sizeBytes: 100, savedBytes: 40, requiredFreeBytes: 110 }),
    model('downloading', { sizeBytes: 100, savedBytes: 40, requiredFreeBytes: 110, percent: 60 })];
  assert.equal(neededBytes(listRemaining(list.slice(0, 1))), 110);
  assert.equal(neededBytes(listRemaining(list.slice(1))), 90);
});

test('a file that two models share is counted once, and a model that is not downloaded here not at all', () => {
  const vad = { kind: 'vad', bytes: 2, sources: [{ repository: 'maker/shared' }] };
  const facts = { parts: [{ kind: 'model', bytes: 36, sources: [] }, vad] };
  const list = ['not-installed', 'failed', 'unknown', 'unavailable'].map((state) => ({ row: row(state, { sizeBytes: 38 }), facts }));
  assert.deepEqual(countDownloads(list), [38, 36, 0, 0]);
  assert.equal(sumDownload(list), 74);
});

test('the space check counts all that is still to arrive, and of the running download only what is missing', () => {
  const list = [model('downloading', { sizeBytes: 100, requiredFreeBytes: 150, percent: 40 }), model('waiting', { sizeBytes: 40, requiredFreeBytes: 40 }),
    model('not-installed', { sizeBytes: 10, requiredFreeBytes: 10 }), model('installed', { sizeBytes: 999 })];
  assert.equal(neededBytes(listRemaining(list)), 60 + 40 + 10 + 50);
});

test('a failure names the languages and the reason, and too little space what to free', () => {
  const say = (text, extra) => describeSetupFailure('English and French', row('failed', { text, ...extra }));
  assert.equal(say('Download failed. Check your connection and try again.'), 'Couldn’t download English and French. Check your connection and try again.');
  assert.equal(say(''), 'Couldn’t download English and French. Check your connection and try again.');
  assert.equal(say('Parakeet v3 was not set up. Can’t reach the download server. Check your internet connection and try again.'),
    'Couldn’t download English and French. Check your connection and try again.', 'the rest is in Details');
  assert.equal(say('The downloaded files failed a check and weren’t used. Try again.'), 'Couldn’t download English and French. The downloaded files failed a check and weren’t used. Try again.');
  assert.equal(say('TinyASR was not set up. Its test stopped early. Try again.'), 'Couldn’t set up English and French. Its test stopped early. Try again.');
  assert.equal(say('TinyASR was not repaired. Its test stopped early. Try again.', { actions: [{ id: 'repair' }] }), 'Couldn’t repair English and French. Its test stopped early. Try again.');
  assert.equal(describeSetupShortage(673e6, 210e6), 'Only 210 MB free. Free up 463 MB, then check again.');
  for (const free of [null, undefined, -1, 673e6]) assert.equal(describeSetupShortage(673e6, free), '', String(free));
});
