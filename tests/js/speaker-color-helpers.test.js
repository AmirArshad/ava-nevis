'use strict';

/** The colour of each speaker: which one, that it stays, and that it can be read. */

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadRendererPage, settle } = require('./renderer-page-helpers');
const { listStyleSheets, readRendererFile } = require('./renderer-source-helpers');
const { assignSpeakerTones } = require('../../src/renderer/speaker-color-helpers');

const says = (speaker, start = null) => ({ speaker, start, end: start, text: 'Words.' });
const tones = (segments) => [...assignSpeakerTones(segments)].map(([speaker, tone]) => `${speaker} ${tone.match(/\d$/)[0]}`);

test('speakers take the six colours in the order of their first timed speech, and the seventh starts again', () => {
  assert.deepEqual(
    tones([says('Speaker 3', '0:01'), says('SPEAKER_00', '0:06'), says('Speaker 3', '0:09'), says('Speaker 1', '59:59'), says('Speaker 2', '1:00:00'),
      says('Speaker 4', '1:00:01'), says('Speaker 5', '1:00:02'), says('Speaker 6', '1:00:03')]),
    ['Speaker 3 1', 'SPEAKER_00 2', 'Speaker 1 3', 'Speaker 2 4', 'Speaker 4 5', 'Speaker 5 6', 'Speaker 6 1'],
  );
});

test('the time decides and not the place in the list, and a speaker without a time comes last', () => {
  const segments = [says('Speaker 4'), says('Speaker 5'), says('Speaker 1'), says('Speaker 2', '0:30'), says('Speaker 1', '0:10')];
  const expected = ['Speaker 1 1', 'Speaker 2 2', 'Speaker 4 3', 'Speaker 5 4'];
  assert.deepEqual(tones(segments), expected);
  assert.deepEqual(tones(segments), expected, 'the same list gives the same colours');
});

test('a typed name takes no colour and uses none up', () => {
  assert.deepEqual(tones([says('Mina', '0:00'), says('', '0:01'), null, says('Speaker 100', '0:02'), says('Speaker 2', '0:03')]), ['Speaker 2 1']);
  assert.deepEqual([tones([]), tones(undefined)], [[], []]);
});

const HEADER = '# Audio Transcript\n\n**File:** a.opus\n**Date:** 2026-12-14 15:15:02\n**Duration:** 1:02\n**Language:** English\n\n---\n\n## Transcript\n\n';
const line = (start, end, speaker) => `**[${start} - ${end}]** **${speaker}:**\nWords.\n\n`;
const TRANSCRIPT = HEADER + line('00:00', '00:06', 'Speaker 2') + line('00:06', '00:09', 'Speaker 1') + line('00:09', '00:12', 'Alex')
  + line('00:12', '00:20', 'Speaker 3') + line('00:20', '00:26', 'Speaker 2') + line('00:26', '00:30', 'Speaker 4');

async function open(speakerNames, transcript = TRANSCRIPT) {
  const meeting = {
    id: 'm1', title: 'Budget review', date: '2026-12-14T12:00:00.000Z', duration: '1:02', transcriptionStatus: 'completed', transcript,
    transcriptionResult: { attemptId: 'a1' }, ai: { diarization: { status: 'ready', speakerNames } },
  };
  const view = loadRendererPage({
    electronAPI: {
      getMeeting: async () => meeting, buildFileUrl: String,
      updateMeeting: async (_, update) => {
        Object.assign(speakerNames, update.speakerNames);
        return { ...meeting, ai: { diarization: { status: 'ready', speakerNames: { ...speakerNames } } } };
      },
    },
    globals: { Event: class { constructor(type) { this.type = type; } }, AbortController },
  });
  const pane = view.byId('meeting-transcript');
  view.document.dispatchEvent = () => true;
  view.document.querySelectorAll = () => pane.querySelectorAll('.history-transcript-speaker').filter((pill) => pill.dataset.speakerKey);
  view.page.hashSummaryTranscript = async () => 'hash';
  Object.assign(view.byId('audio-player'), { load() {}, pause() {} });
  view.set({ meetings: [meeting] });
  await view.page.selectMeeting('m1');
  await settle();
  const shown = (element) => `${element.textContent} ${element.className.match(/speaker-tone-(\d)/)?.[1] || '-'}`;
  return {
    ...view, pane,
    pills: () => pane.querySelectorAll('.history-transcript-speaker'),
    shown: () => pane.querySelectorAll('.history-transcript-speaker').map(shown),
    chips: () => view.byId('history-speaker-chips').querySelectorAll('.history-speaker-chip').map(shown),
    labels: () => view.byId('history-speaker-rows').querySelectorAll('label').map(shown),
  };
}

test('each name in the transcript and in the speaker bar has the colour of its speaker, and the header takes none', async () => {
  const view = await open({ 'Speaker 1': 'Mina', 'Speaker 3': 'Ali' });
  assert.deepEqual(view.shown(), ['Speaker 2 1', 'Mina 2', 'Alex -', 'Ali 3', 'Speaker 2 1', 'Speaker 4 4']);
  assert.deepEqual(view.chips(), ['Speaker 2 1', 'Mina 2', 'Ali 3', 'Speaker 4 4']);
  assert.deepEqual(view.labels(), ['Speaker 2 1', 'Speaker 1 2', 'Speaker 3 3', 'Speaker 4 4']);
});

test('the speaker bar has a chip for every speaker, and says how many have no name', async () => {
  const SPEAKERS = Array.from({ length: 9 }, (_, index) => `Speaker ${index + 1}`);
  const long = 'Wilhelmina Oberhofer from the regional planning office';
  const view = await open({ 'Speaker 5': long }, HEADER + SPEAKERS.map((speaker, index) => line(`00:0${index}`, `00:0${index}`, speaker)).join(''));
  const chips = view.byId('history-speaker-chips').querySelectorAll('.history-speaker-chip');
  const names = SPEAKERS.map((speaker) => (speaker === 'Speaker 5' ? long : speaker));
  assert.deepEqual(chips.map((chip) => chip.textContent), names);
  assert.deepEqual(chips.map((chip) => chip.title), names, 'a name that is cut can be read whole');
  assert.deepEqual(chips.map((chip) => chip.getAttribute('aria-label')), names.map((name) => `Edit name for ${name}`));
  assert.equal(view.byId('history-speaker-chips').children.length, 9, 'and nothing else');
  assert.equal(view.byId('history-speaker-unnamed').textContent, '8 unnamed');
  chips[7].click();
  assert.equal(view.document.activeElement, view.run('historySpeakers').fields.get('Speaker 8'));
  assert.equal(view.byId('history-speaker-chips').hidden, true);
});

test('a linked name opens its editor and a typed name is plain text', async () => {
  const view = await open({ 'Speaker 1': 'Mina' });
  const [, mina, alex] = view.pills();
  assert.deepEqual([mina.tagName, mina.getAttribute('aria-label')], ['BUTTON', 'Edit name for Mina']);
  assert.deepEqual([alex.tagName, alex.getAttribute('aria-label'), alex.listeners.length], ['SPAN', null, 0]);
  mina.click();
  assert.equal(view.document.activeElement, view.run('historySpeakers').fields.get('Speaker 1'));
});

test('a new name keeps the colour, also when two speakers get the same name', async () => {
  const view = await open({ 'Speaker 1': 'Mina' });
  const field = view.run('historySpeakers').fields.get('Speaker 2');
  field.value = 'Mina';
  field.fire('keydown', { key: 'Enter' });
  await settle();
  assert.deepEqual(view.shown(), ['Mina 1', 'Mina 2', 'Alex -', 'Speaker 3 3', 'Mina 1', 'Speaker 4 4']);
  view.page.setHistorySpeakersExpanded(false);
  assert.deepEqual(view.chips(), ['Mina 1', 'Mina 2', 'Speaker 3 3', 'Speaker 4 4']);
  await view.page.refreshMeetingDetails('m1');
  await settle();
  assert.deepEqual(view.shown(), ['Mina 1', 'Mina 2', 'Alex -', 'Speaker 3 3', 'Mina 1', 'Speaker 4 4'], 'drawn again');
});

test('the speaker question before a summary has no colours', async () => {
  const view = await open({});
  const { row } = view.page.buildSpeakerRow('summary-speaker', { speaker: 'Speaker 2', excerpt: 'Words.', startSec: 0 }, {}, null, null);
  assert.equal(row.querySelector('label').className, '');
});

/** WCAG 2 contrast of two opaque hex colours. */
function contrast(...colors) {
  const [light, dark] = colors.map((color) => {
    const [r, g, b] = color.match(/^#(..)(..)(..)$/).slice(1).map((hex) => parseInt(hex, 16) / 255)
      .map((c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  }).sort((a, b) => b - a);
  return (light + 0.05) / (dark + 0.05);
}

const SHEETS = listStyleSheets().map(readRendererFile).join('\n').replace(/\/\*[\s\S]*?\*\//g, '');
const token = (value) => new RegExp(`${value.match(/^var\((--[\w-]+)\)$/)[1]}:\\s*(#[0-9a-f]{6});`).exec(SHEETS)[1];
/** Every value that any rule for such an element sets, whatever its state or the width of the window. */
const values = (selector, property) => new Set([...SHEETS.matchAll(/([^{};]+)\{([^{}]*)\}/g)]
  .filter(([, selectors]) => selector.test(selectors))
  .flatMap(([, , body]) => [...body.matchAll(new RegExp(`(?:^|;)\\s*(?:${property}):\\s*([^;]+)`, 'g'))].map((match) => match[1].trim())));

test('every colour of a name is readable where it stands, also in a cited part, and no state makes it paler', () => {
  const NAME = /\.(?:history-transcript-speaker|history-speaker-chip|linked-speaker|speaker-tone-\d)(?![\w-])(?!::)/;
  assert.deepEqual([...values(NAME, 'background|background-color')], ['transparent']);
  assert.deepEqual([...values(NAME, 'opacity|filter')], []);
  const colors = values(NAME, 'color');
  assert.deepEqual([...colors].sort(), [...[1, 2, 3, 4, 5, 6].map((tone) => `var(--speaker-${tone})`), 'var(--text-secondary)']);
  // A name has no fill of its own: it stands on the pane, or on the tint that a cited part lays over it.
  const [cited] = values(/\.history-transcript-segment\.is-citation-highlight\s*$/, 'background');
  const share = Number(/^rgba\(var\(--accent-rgb\), ([\d.]+)\)$/.exec(cited)[1]);
  const parts = (hex) => hex.match(/^#(..)(..)(..)$/).slice(1).map((part) => parseInt(part, 16));
  const pane = token('var(--surface-1)');
  const accent = parts(token('var(--accent)'));
  const tinted = `#${parts(pane).map((part, at) => Math.round(part + (accent[at] - part) * share).toString(16).padStart(2, '0')).join('')}`;
  for (const color of colors) {
    assert.ok(!color.startsWith('var(--speaker-') || contrast(token(color), pane) >= 7, `${color} on the card`);
    for (const fill of [pane, tinted]) assert.ok(contrast(token(color), fill) >= 4.5, `${color} on ${fill}`);
  }
});

test('a dot of 6 px in the colour of the name stands before every linked name, and nothing reads it out', () => {
  const DOT = /\.linked-speaker::before/;
  const dot = (property) => [...values(DOT, property)];
  assert.deepEqual([dot('width'), dot('height'), dot('background'), dot('content')], [['6px'], ['6px'], ['currentColor'], ["''"]]);
});
