'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  countDownloads, describeButtons, describePause, describeShortage, listRemaining, listSetupModels, neededBytes, sumDownload,
} = require('../../src/renderer/onboarding-downloads-helpers');

const row = (state, extra = {}) => ({ state, name: 'TinyASR Persian', ready: state === 'installed', ...extra });
const model = (state, extra) => ({ row: row(state, extra) });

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
  assert.equal(describeShortage(240e6, 8e6), 'Not enough free space on this device. 240 MB needed · 8 MB free.');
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
    [[model('downloading'), model('failed')], {}, 'Retry TinyASR Persian'],
    [[model('downloading'), model('not-installed')], { shortage: 'Not enough' }, 'Try again'],
  ]) {
    assert.deepEqual(buttons(models, extra), { ...off, download: label, pause: true, onward: true }, label);
  }
  assert.deepEqual(buttons([model('installed'), model('unavailable')]), { ...off, onward: true });
  for (const [models, extra, label] of [
    [[model('not-installed')], {}, 'Download'],
    [[model('not-installed'), model('not-installed')], {}, 'Download all'],
    [[model('not-installed')], { isPaused: true }, 'Resume download'],
    [[model('failed'), model('not-installed')], {}, 'Retry TinyASR Persian'],
    [[model('failed'), model('failed')], {}, 'Retry downloads'],
    [[model('no-space')], {}, 'Try again'],
    [[model('not-installed')], { shortage: 'Not enough' }, 'Try again'],
    [[model('checking')], {}, 'Checking…'],
  ]) {
    assert.deepEqual(buttons(models, extra), { ...off, download: label, without: true }, label);
  }
});

test('wherever "Pause" or "Resume download" stands, a line says that an unfinished model starts again', () => {
  const buttons = (extra) => ({ download: '', pause: false, onward: false, without: false, ...extra });
  const running = 'If you pause, the current model starts again from the beginning.';
  assert.equal(describePause(buttons({ pause: true })), running);
  assert.equal(describePause(buttons({ pause: true, download: 'Download' })), running);
  assert.equal(describePause(buttons({ pause: 'stopping' })), running, 'the line stays until the download has ended');
  assert.equal(describePause(buttons({ download: 'Resume download' })), 'Download paused. Finished models and your choices are saved. An unfinished model starts again from the beginning.');
  for (const label of ['', 'Download all', 'Try again', 'Checking…']) assert.equal(describePause(buttons({ download: label })), '', label);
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
