'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { readAppSource } = require('./renderer-source-helpers');
const {
  isCanonicalSpeakerKey,
  extractSpeakerSamples,
  applySpeakerNameMapToSegments,
  hasUnnamedSpeakers,
  normalizeSpeakerName,
  diffSpeakerNames,
} = require('../../src/renderer/speaker-label-helpers');
const { applySpeakerNamesToMarkdown, serializeCuesToSrt } = require('../../src/renderer/subtitle-export-helpers');
const { computeSpeakerNamesHash } = require('../../src/main/transcript-hashes');

test('samples preserve speaker appearance and use the first nonempty utterance and its timing', () => {
  const segments = [
    { speaker: 'Speaker 2', text: ' ', start: '00:01', end: '00:02' },
    { speaker: 'Speaker 1', text: 'First\n words', start: '01:02', end: '01:04' },
    { speaker: 'Speaker 2', text: '  Other  words ', startMs: 3000, endMs: 4500 },
    { speaker: 'Speaker 2', text: 'later', start: '00:09' },
    { speaker: 'Unknown', text: 'ignored' },
    { speaker: 'SPEAKER_00', text: '', start: 9 },
  ];
  const samples = extractSpeakerSamples(segments);
  assert.deepEqual(samples, [
    { speaker: 'Speaker 2', excerpt: 'Other words', startSec: 3, endSec: 4.5 },
    { speaker: 'Speaker 1', excerpt: 'First words', startSec: 62, endSec: 64 },
    { speaker: 'SPEAKER_00', excerpt: '', startSec: null, endSec: null },
  ]);
  assert.equal(hasUnnamedSpeakers({ ai: { diarization: { speakerNames: { 'Speaker 1': 'Alice', 'Speaker 2': 'Bob' } } } }, samples), true);
  assert.equal(hasUnnamedSpeakers({}, []), false);
  assert.equal(isCanonicalSpeakerKey('Speaker 99'), true);
  assert.equal(isCanonicalSpeakerKey('Speaker 100'), false);
  assert.equal(isCanonicalSpeakerKey('Unknown'), false);
});

test('names normalize, overlay without mutation, and diff as per-key patches', () => {
  const segments = [{ speaker: 'Speaker 1', text: 'Hello' }, { speaker: 'Unknown', text: 'Hi' }];
  assert.deepEqual(applySpeakerNameMapToSegments(segments, { 'Speaker 1': ' Alice*\n--> ', Unknown: 'Bad' }), [{ speaker: 'Alice', text: 'Hello' }, segments[1]]);
  assert.equal(segments[0].speaker, 'Speaker 1');
  assert.equal(normalizeSpeakerName(' A*\n--> B '), 'A B');
  assert.deepEqual(diffSpeakerNames({ 'Speaker 1': 'Alice', 'Speaker 2': 'Bob' }, { 'Speaker 1': 'Alice', 'Speaker 2': '', 'Speaker 3': ' Carol ' }), { 'Speaker 2': '', 'Speaker 3': 'Carol' });
});

test('normalization removes controls before arrows and limits Unicode code points', () => {
  assert.equal(normalizeSpeakerName('A-\u0000->B\u2028C\u200bD'), 'ABCD');
  assert.equal(normalizeSpeakerName('😀'.repeat(65)), '😀'.repeat(64));
});

test('names and their hash are the same as in Python', () => {
  // tests/python/test_meeting_manager.py reads the same list. A stored hash says whether a summary is out of date.
  for (const { typed, saved, hash } of require('../fixtures/speaker-names.json')) {
    const names = { 'Speaker 1': normalizeSpeakerName(typed) };
    assert.deepEqual([names['Speaker 1'], computeSpeakerNamesHash({ 'Speaker 1': typed })], [saved, hash], JSON.stringify(typed));
    assert.equal(normalizeSpeakerName(saved), saved);
  }
});

test('an exported transcript and subtitle hold the name as it is saved', () => {
  const name = 'علی\u200cرضا';
  assert.equal(applySpeakerNamesToMarkdown('**Speaker 1:** Hi', { 'Speaker 1': name }), `**${name}:** Hi`);
  assert.match(serializeCuesToSrt([{ startMs: 0, endMs: 900, speaker: 'Speaker 1', text: 'Hi' }], { speakerNames: { 'Speaker 1': name } }), new RegExp(`^${name}: Hi$`, 'm'));
});

test('nested timestamp arrows are fully removed from names', () => {
  assert.equal(normalizeSpeakerName('A--->->B'), 'AB');
});

test('extractSpeakerSamples prefers the first >=5s timed segment and preserves speaker order', () => {
  const segments = [
    { speaker: 'Speaker 2', text: 'Short intro', startSec: 0, endSec: 2 },
    { speaker: 'Speaker 1', text: 'Untimed first' },
    { speaker: 'Speaker 2', text: 'Exact five seconds', startSec: 10, endSec: 15 },
    { speaker: 'Speaker 2', text: 'Even longer later', startSec: 20, endSec: 32 },
    { speaker: 'Speaker 1', text: 'Start only', startSec: 4 },
    { speaker: 'Speaker 1', text: 'Short timed', startSec: 6, endSec: 9 },
    { speaker: 'Speaker 1', text: 'Full six second clip', startSec: 12, endSec: 18 },
  ];
  assert.deepEqual(extractSpeakerSamples(segments), [
    { speaker: 'Speaker 2', excerpt: 'Exact five seconds', startSec: 10, endSec: 15 },
    { speaker: 'Speaker 1', excerpt: 'Full six second clip', startSec: 12, endSec: 18 },
  ]);
});

test('extractSpeakerSamples falls back to longest timed (earliest tie-break), start-only, then untimed', () => {
  const segments = [
    { speaker: 'Speaker 1', text: 'Two sec', startSec: 0, endSec: 2 },
    { speaker: 'Speaker 1', text: 'Four sec first', startSec: 5, endSec: 9 },
    { speaker: 'Speaker 1', text: 'Four sec tie', startSec: 10, endSec: 14 },
    { speaker: 'Speaker 2', text: 'Untimed first' },
    { speaker: 'Speaker 2', text: 'Start only valid', startSec: 7, endSec: 7 },
    { speaker: 'Speaker 2', text: 'Later start only', startSec: 12 },
    { speaker: 'Speaker 3', text: 'Untimed only', endSec: 5 },
    { speaker: 'Speaker 3', text: 'Second untimed' },
  ];
  assert.deepEqual(extractSpeakerSamples(segments), [
    { speaker: 'Speaker 1', excerpt: 'Four sec first', startSec: 5, endSec: 9 },
    { speaker: 'Speaker 2', excerpt: 'Start only valid', startSec: 7, endSec: 7 },
    { speaker: 'Speaker 3', excerpt: 'Untimed only', startSec: null, endSec: null },
  ]);
});

test('renderHistorySpeakers resets saved drawer choice when attemptId or speaker count changes and auto-collapse does not record userInitiated', () => {
  const vm = require('node:vm');
  const appSource = readAppSource();
  const start = appSource.indexOf('function setHistorySpeakerLabel(');
  const end = appSource.indexOf('function updateHistorySpeakerLabels(', start);
  assert.notEqual(start, -1);
  assert.notEqual(end, -1);

  const makeEl = () => ({
    hidden: false,
    textContent: '',
    value: '',
    title: '',
    attrs: {},
    children: [],
    classList: { add() {}, remove() {} },
    setAttribute(k, v) { this.attrs[k] = String(v); },
    replaceChildren(...items) { this.children = [...items]; },
    appendChild(child) { this.children.push(child); return child; },
    addEventListener() {},
    querySelector: () => null,
    contains: () => false,
  });
  const nodes = {
    'history-speaker-bar': makeEl(),
    'history-speaker-rows': makeEl(),
    'history-speaker-status': makeEl(),
    'history-speaker-heading': makeEl(),
    'history-speaker-toggle': makeEl(),
    'history-speaker-chips': makeEl(),
    'history-speaker-unnamed': makeEl(),
    'audio-player': makeEl(),
  };

  const ctx = vm.createContext({
    document: {
      activeElement: null,
      getElementById: (id) => nodes[id] || null,
      createElement: () => makeEl(),
    },
    window: {},
    AbortController,
    historySpeakers: null,
    stopSpeakerPreview: null,
    extractSpeakerSamples: (segs) => segs,
    normalizeSpeakerName,
    hasUnnamedSpeakers,
    buildSpeakerRow: (_prefix, sample) => ({ row: makeEl(), field: { value: '', addEventListener() {} } }),
    console,
  });
  vm.runInContext(appSource.slice(start, end), ctx);

  const twoUnnamed = [{ speaker: 'Speaker 1' }, { speaker: 'Speaker 2' }];
  const m1Attempt1 = { id: 'm1', transcriptionResult: { attemptId: 'att-1' }, ai: { diarization: { speakerNames: {} } } };
  ctx.renderHistorySpeakers(m1Attempt1, twoUnnamed);
  assert.equal(ctx.historySpeakers.expanded, false, 'the names are closed until they are asked for');

  // The person opens them on attempt 1.
  ctx.setHistorySpeakersExpanded(true, { userInitiated: true });
  assert.equal(ctx.historySpeakers.expanded, true);

  // Re-rendering the same attempt keeps them open.
  ctx.renderHistorySpeakers(m1Attempt1, twoUnnamed);
  assert.equal(ctx.historySpeakers.expanded, true);

  // Re-transcribing produces a new attemptId: the saved choice is dropped and they are closed again.
  const m1Attempt2 = { id: 'm1', transcriptionResult: { attemptId: 'att-2' }, ai: { diarization: { speakerNames: {} } } };
  ctx.renderHistorySpeakers(m1Attempt2, twoUnnamed);
  assert.equal(ctx.historySpeakers.expanded, false);
  assert.equal(ctx.renderHistorySpeakers._lastChoice, null);
});
