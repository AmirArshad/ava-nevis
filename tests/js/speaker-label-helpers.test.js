'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  isCanonicalSpeakerKey,
  extractSpeakerSamples,
  applySpeakerNameMapToSegments,
  hasUnnamedSpeakers,
  normalizeSpeakerName,
  diffSpeakerNames,
  getDefaultHistorySpeakersExpanded,
  summarizeSpeakerChips,
} = require('../../src/renderer/speaker-label-helpers');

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
  assert.equal(normalizeSpeakerName('A-\u0000->B\u2028C\u200dD'), 'ABCD');
  assert.equal(normalizeSpeakerName('😀'.repeat(65)), '😀'.repeat(64));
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

test('getDefaultHistorySpeakersExpanded opens only for 1-2 speakers with at least one unnamed', () => {
  const twoSamples = [{ speaker: 'Speaker 1' }, { speaker: 'Speaker 2' }];
  const threeSamples = [{ speaker: 'Speaker 1' }, { speaker: 'Speaker 2' }, { speaker: 'Speaker 3' }];
  assert.equal(getDefaultHistorySpeakersExpanded({ ai: { diarization: { speakerNames: { 'Speaker 1': 'Maya' } } } }, twoSamples), true);
  assert.equal(getDefaultHistorySpeakersExpanded({ ai: { diarization: { speakerNames: { 'Speaker 1': 'Maya', 'Speaker 2': 'Devon' } } } }, twoSamples), false);
  assert.equal(getDefaultHistorySpeakersExpanded({ ai: { diarization: { speakerNames: { 'Speaker 1': 'Maya' } } } }, threeSamples), false);
  assert.equal(getDefaultHistorySpeakersExpanded({}, [{ speaker: 'Speaker 1' }]), true);
  assert.equal(getDefaultHistorySpeakersExpanded({}, []), false);
});

test('summarizeSpeakerChips caps visible named chips, reports +N overflow, and counts unnamed speakers', () => {
  const samples = [
    { speaker: 'Speaker 1' },
    { speaker: 'Speaker 2' },
    { speaker: 'Speaker 3' },
    { speaker: 'Speaker 4' },
    { speaker: 'Speaker 5' },
  ];
  const names = {
    'Speaker 1': 'Maya Lin',
    'Speaker 2': 'Devon Park',
    'Speaker 3': 'Elena Ross',
    'Speaker 4': 'Noah Kim',
  };
  assert.deepEqual(summarizeSpeakerChips(samples, names, { maxVisibleNamed: 3 }), {
    visibleNamed: [
      { speaker: 'Speaker 1', name: 'Maya Lin' },
      { speaker: 'Speaker 2', name: 'Devon Park' },
      { speaker: 'Speaker 3', name: 'Elena Ross' },
    ],
    overflowNamedCount: 1,
    unnamedCount: 1,
  });
  assert.deepEqual(summarizeSpeakerChips(samples, names, { maxVisibleNamed: 2 }), {
    visibleNamed: [
      { speaker: 'Speaker 1', name: 'Maya Lin' },
      { speaker: 'Speaker 2', name: 'Devon Park' },
    ],
    overflowNamedCount: 2,
    unnamedCount: 1,
  });
});

test('renderHistorySpeakers resets saved drawer choice when attemptId or speaker count changes and auto-collapse does not record userInitiated', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const vm = require('node:vm');
  const appSource = fs.readFileSync(path.join(__dirname, '../../src/renderer/app.js'), 'utf8');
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
    getDefaultHistorySpeakersExpanded,
    summarizeSpeakerChips,
    buildSpeakerRow: (_prefix, sample) => ({ row: makeEl(), field: { value: '', addEventListener() {} } }),
    console,
  });
  vm.runInContext(appSource.slice(start, end), ctx);

  const twoUnnamed = [{ speaker: 'Speaker 1' }, { speaker: 'Speaker 2' }];
  const m1Attempt1 = { id: 'm1', transcriptionResult: { attemptId: 'att-1' }, ai: { diarization: { speakerNames: {} } } };
  ctx.renderHistorySpeakers(m1Attempt1, twoUnnamed);
  assert.equal(ctx.historySpeakers.expanded, true);

  // User manually collapses on attempt 1.
  ctx.setHistorySpeakersExpanded(false, { userInitiated: true });
  assert.equal(ctx.historySpeakers.expanded, false);

  // Re-rendering the same attempt preserves the user's manual collapse.
  ctx.renderHistorySpeakers(m1Attempt1, twoUnnamed);
  assert.equal(ctx.historySpeakers.expanded, false);

  // Re-transcribing produces a new attemptId -> saved choice is invalidated and smart default re-expands for 2 unnamed speakers.
  const m1Attempt2 = { id: 'm1', transcriptionResult: { attemptId: 'att-2' }, ai: { diarization: { speakerNames: {} } } };
  ctx.renderHistorySpeakers(m1Attempt2, twoUnnamed);
  assert.equal(ctx.historySpeakers.expanded, true);
  assert.equal(ctx.renderHistorySpeakers._lastChoice, null);
});
