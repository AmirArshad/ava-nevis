'use strict';

/**
 * Page titles, the names of recordings and the transcript are set in the app's own faces:
 * Cascadia Mono, with Vazirmatn for text in Arabic script. Everything else keeps the system face,
 * and what was monospaced before stays in Cascadia Mono.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const { getStyle } = require('./style-cascade-helpers');
const { loadRendererPage } = require('./renderer-page-helpers');
const { readRendererFile, readStyles } = require('./renderer-source-helpers');

const root = getStyle({ tag: 'html', classes: [], states: [':root'] });
const resolve = (value) => value?.replace(/var\((--[\w-]+)(?:,[^()]*)?\)/g, (_, name) => resolve(root[name]));
const families = (element) => resolve(getStyle(element)['font-family'])?.split(',').map((name) => name.trim().replace(/^"(.*)"$/, '$1'));
const pixels = (value) => Number(/^([\d.]+)px$/.exec(value)?.[1] ?? assert.fail(`${value} is a size in px`));

const el = (tag, { id, classes = [], states = [], parent } = {}) => ({ tag, id, classes, states, parent });
const inDirection = (element, direction) => ({ ...element, states: [...element.states, `:dir(${direction})`] });

const pane = el('div', { id: 'meeting-transcript', classes: ['meeting-transcript'] });
const segment = el('div', { classes: ['history-transcript-segment'], parent: pane });
const line = el('div', { classes: ['history-transcript-text'], parent: segment });
const markdownPane = el('div', { id: 'meeting-transcript', classes: ['meeting-transcript', 'markdown-body'] });
const paragraph = el('p', { parent: markdownPane });
const item = el('li', { parent: el('ul', { parent: markdownPane }) });
// The app's own message about speaker labels stands in the same pane, as a block with paragraphs in it.
const banner = el('div', { classes: ['recording-speaker-banner', 'is-hint'], parent: markdownPane });
const bannerMessage = el('p', { classes: ['recording-speaker-banner-message'], parent: el('div', { classes: ['recording-speaker-banner-copy'], parent: banner }) });

const detailTitle = el('h2', { id: 'meeting-title', parent: el('div', { classes: ['meeting-title-row'], parent: el('header', { classes: ['meeting-header', 'meeting-detail-header'] }) }) });
const settingsTitle = el('h2', { parent: el('section', { classes: ['settings-section'] }) });
const chatTitle = el('h2', { id: 'chat-thread-title', parent: el('div', { classes: ['chat-header-titles'] }) });
const activityTitle = el('div', { classes: ['recording-row-title', 'activity-row-title'], parent: el('button', { parent: el('div', { classes: ['recording-row'] }) }) });
const listTitle = el('div', { classes: ['recording-row-title', 'meeting-item-title'], parent: el('button', { parent: el('div', { classes: ['recording-row'] }) }) });

const READING = {
  'the name of a recording in the History list': listTitle,
  'a transcript line': line,
  'a paragraph of a transcript without times': paragraph,
  'a list item of such a transcript': item,
  'a quoted paragraph of such a transcript': el('p', { parent: el('blockquote', { parent: markdownPane }) }),
  'the text of an item that runs the other way than its list': el('div', { parent: item }),
  'a heading of such a transcript': el('h2', { parent: markdownPane }),
  'the title of the open recording': detailTitle,
  'the name of a recording in Activity': activityTitle,
  'the title of Settings': settingsTitle,
  'the title of Chat': chatTitle,
};

test('titles, names and the transcript are in Cascadia Mono, with Vazirmatn for the Arabic script', () => {
  for (const [what, element] of Object.entries(READING)) {
    for (const [direction, first] of [['ltr', 'Vazirmatn Arabic'], ['rtl', 'Vazirmatn']]) {
      const list = families(inDirection(element, direction));
      assert.deepEqual(list?.slice(0, 2), [first, 'Cascadia Mono'], `${what}, ${direction}`);
      assert.equal(list.at(-1), 'monospace', what);
    }
    const style = getStyle(element);
    // The body turns on "ss01" for the system face. In Vazirmatn that is another shape for every digit.
    assert.equal(style['font-feature-settings'], 'normal', what);
    // Space between letters breaks the joins of the Arabic script, and a monospaced face needs none taken away.
    assert.equal(style['letter-spacing'], 'normal', what);
  }
});

test('everything else keeps the system face', () => {
  const others = {
    'the transcript pane': pane,
    'a sentence about the transcription above the transcript': el('p', { classes: ['placeholder'], parent: markdownPane }),
    'the message about speaker labels': bannerMessage,
    'a speaker name':el('button', { classes: ['history-transcript-speaker'], parent: el('div', { classes: ['history-transcript-meta'], parent: segment }) }),
    'the summary': el('p', { parent: el('div', { id: 'meeting-summary', classes: ['meeting-summary', 'markdown-body'] }) }),
  };
  for (const [what, element] of Object.entries(others)) {
    assert.ok([undefined, 'inherit'].includes(getStyle(element)['font-family']), what);
    assert.notEqual(getStyle(element)['font-size'], getStyle(line)['font-size'], what);
  }
  assert.equal(getStyle(el('body'))['font-family'], 'var(--font-sans)');
  for (const name of ['--font-sans', '--font-display']) assert.doesNotMatch(root[name], /Vazirmatn|Cascadia/, name);
});

test('times, logs and code stay in Cascadia Mono', () => {
  const mono = {
    'the time of a segment': el('button', { classes: ['history-transcript-timestamp'], parent: el('div', { classes: ['history-transcript-meta'], parent: segment }) }),
    'the time line of a transcript without times': el('strong', { states: [':only-child'], parent: paragraph }),
    'code in a transcript': el('code', { parent: paragraph }),
    'the log': el('div', { id: 'progress-log', classes: ['progress-log'] }),
    'the text of an error': el('pre', { classes: ['error-details-text'] }),
    'the time of the player': el('span', { classes: ['cap-time'] }),
  };
  for (const [what, element] of Object.entries(mono)) {
    for (const direction of ['ltr', 'rtl']) assert.equal(families(inDirection(element, direction))?.[0], 'Cascadia Mono', what);
  }
});

test('the transcript is 0.92 of the reading size in Cascadia Mono and the whole of it in Vazirmatn', () => {
  const size = pixels(getStyle(pane)['font-size']);
  const faces = [...readStyles().matchAll(/@font-face\s*\{[^}]*font-family:\s*"Vazirmatn[^"]*";[^}]*\}/g)];
  assert.equal(faces.length, 2);
  for (const element of [line, paragraph, item]) {
    const own = pixels(getStyle(element)['font-size']);
    assert.ok(Math.abs(own - size * 0.92) < 0.05, `${own}px of ${size}px`);
    for (const [face] of faces) {
      const scale = Number(/size-adjust:\s*([\d.]+)%/.exec(face)?.[1]) / 100;
      assert.ok(Math.abs(own * scale - size) < 0.05, `Vazirmatn at ${own * scale}px`);
    }
  }
});

test('a long name stays inside its row or wraps in the detail title', () => {
  for (const row of [getStyle(activityTitle), getStyle(listTitle)]) {
    assert.deepEqual([row['white-space'], row.overflow, row['text-overflow']], ['nowrap', 'hidden', 'ellipsis']);
  }
  assert.equal(getStyle(detailTitle)['overflow-wrap'], 'anywhere');
  assert.equal(getStyle(chatTitle)['text-overflow'], 'ellipsis');
});

test('recording titles set dir="auto" for RTL faces and stay left-aligned in their row', async () => {
  const { page, byId, set } = loadRendererPage();
  const meeting = { id: '1', title: 'گزارش جلسه Q4', date: '2026-12-01', transcriptionStatus: 'completed' };
  const historyTitle = page.createMeetingListItem(meeting).querySelector('.meeting-item-title');
  const activityRowTitle = page.createActivityRow({
    meetingId: '1', title: meeting.title, chip: 'Ready', status: 'ready', actions: ['open'],
  }).querySelector('.activity-row-title');
  set({ meetings: [meeting] });
  page.setMeetingAudioSource = () => {};
  page.refreshMeetingDetails = async () => {};
  await page.selectMeeting('1');

  assert.equal(historyTitle.getAttribute('dir'), 'auto');
  assert.equal(activityRowTitle.getAttribute('dir'), 'auto');
  assert.equal(byId('meeting-title').getAttribute('dir'), 'auto');
  assert.match(readRendererFile('index.html'), /<h2 id="meeting-title"[^>]*\bdir="auto"/);

  for (const element of [listTitle, activityTitle, detailTitle]) {
    assert.equal(getStyle(element)['text-align'], 'left');
  }
});
