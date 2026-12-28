'use strict';

/**
 * The faces of the app. What was said, what the person picked and what was measured is set in the typed
 * face: Cascadia Mono, with Vazirmatn for text in Arabic script. What the app says is set in the system
 * face. One list in styles/10-visual-foundation.css decides which is which.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const { getStyle } = require('./style-cascade-helpers');
const { loadRendererPage } = require('./renderer-page-helpers');
const { listStyleSheets, readRendererFile, readStyles } = require('./renderer-source-helpers');

const root = getStyle({ tag: 'html', classes: [], states: [':root'] });
const resolve = (value) => value?.replace(/var\((--[\w-]+)\)/g, (_, name) => resolve(root[name]));
const families = (element) => resolve(getStyle(element)['font-family'])?.split(',').map((name) => name.trim().replace(/^"(.*)"$/, '$1'));
const pixels = (value) => Number(/^([\d.]+)px$/.exec(value)?.[1] ?? assert.fail(`${value} is a size in px`));
/** The size and weight of an element, from the longhands or from the `font` shorthand. */
function type(element) {
  const style = getStyle(element);
  const short = /^(\d{3})? *([\d.]+px)/.exec(style.font || '');
  return [style['font-size'] || short?.[2], style['font-weight'] || short?.[1]];
}

const el = (tag, { id, classes = [], states = [], parent } = {}) => ({ tag, id, classes, states, parent });
const inDirection = (element, direction) => ({ ...element, states: [...element.states, `:dir(${direction})`] });

const pane = el('div', { id: 'meeting-transcript', classes: ['meeting-transcript'] });
const segment = el('div', { classes: ['history-transcript-segment'], parent: pane });
const line = el('div', { classes: ['history-transcript-text'], parent: segment });
const meta = el('div', { classes: ['history-transcript-meta'], parent: segment });
const markdownPane = el('div', { id: 'meeting-transcript', classes: ['meeting-transcript', 'markdown-body'] });
const paragraph = el('p', { parent: markdownPane });
const item = el('li', { parent: el('ul', { parent: markdownPane }) });
// The app's own message about speaker labels stands in the same pane, as a block with paragraphs in it.
const banner = el('div', { classes: ['recording-speaker-banner', 'is-hint'], parent: markdownPane });
const bannerMessage = el('p', { classes: ['recording-speaker-banner-message'], parent: el('div', { classes: ['recording-speaker-banner-copy'], parent: banner }) });
const summary = el('div', { id: 'meeting-summary', classes: ['meeting-summary', 'markdown-body'] });
const summaryHeading = el('h2', { parent: summary });
const summaryText = el('p', { parent: summary });

const titleRow = el('div', { classes: ['meeting-title-row'], parent: el('header', { classes: ['meeting-header', 'meeting-detail-header'] }) });
const detailTitle = el('h2', { id: 'meeting-title', parent: titleRow });
const titleInput = el('input', { id: 'meeting-title-input', classes: ['title-edit-input'], parent: el('form', { classes: ['title-edit-form'] }) });
const chatTitles = el('div', { classes: ['chat-header-titles'], parent: el('div', { classes: ['chat-header-left'] }) });
const chatTitle = el('h2', { id: 'chat-thread-title', classes: ['is-thread'], parent: chatTitles });
const chatPageName = el('h2', { id: 'chat-thread-title', parent: chatTitles });
const settingsTitle = el('h2', { parent: el('section', { classes: ['card', 'settings-section'] }) });
const row = el('div', { classes: ['recording-row'] });
const activityTitle = el('div', { classes: ['recording-row-title', 'activity-row-title'], parent: el('button', { parent: row }) });
const listTitle = el('div', { classes: ['recording-row-title', 'meeting-item-title'], parent: el('button', { parent: row }) });
const select = (id, classes = ['device-select']) => el('select', { id, classes });
const gpuInfo = el('div', { id: 'gpu-info', classes: ['gpu-info'] });
const gpuValue = (id, classes = []) => el('span', { id, classes: ['info-value', ...classes], parent: el('div', { classes: ['info-row'], parent: gpuInfo }) });
const facts = el('div', { classes: ['recording-model-facts', 'recording-engine-facts'] });
const engineFacts = el('dl', { classes: ['transcription-engine-facts'] });

const TYPED = {
  'a transcript line': line,
  'a paragraph of a transcript without times': paragraph,
  'a list item of such a transcript': item,
  'a quoted paragraph of such a transcript': el('p', { parent: el('blockquote', { parent: markdownPane }) }),
  'the text of an item that runs the other way than its list': el('div', { parent: item }),
  'a heading of such a transcript': el('h2', { parent: markdownPane }),
  'the title of the open recording': detailTitle,
  'the title of the open recording while it is renamed': titleInput,
  'the title of an open chat': chatTitle,
  'the chosen microphone': select('mic-select'),
  'the chosen playback speed': select('cap-speed', ['device-select', 'cap-speed']),
  'the model that transcribed': el('span', { classes: ['recording-engine-name'], parent: el('button', { classes: ['recording-model-btn'] }) }),
  'the model that wrote the summary': el('span', { classes: ['recording-summary-name'], parent: el('button', { classes: ['recording-model-btn'] }) }),
  'a fact behind a model button': el('dd', { parent: el('div', { parent: el('dl', { parent: facts }) }) }),
  'the custom vocabulary as it was typed': el('textarea', { id: 'qwen-custom-vocabulary', classes: ['transcription-vocabulary'] }),
  'a value of the engine in Settings': el('dd', { parent: el('div', { classes: ['transcription-engine-fact'], parent: engineFacts }) }),
  'the name of the GPU': gpuValue('gpu-value-1', ['success']),
  'a storage size': el('span', { classes: ['info-value'], states: ['[data-storage-category]'] }),
  'the size of Recently Deleted': el('span', { classes: ['info-value'], parent: el('div', { classes: ['info-row', 'recently-deleted-storage'] }) }),
  'the total storage': el('span', { id: 'storage-usage-total', classes: ['info-value'] }),
  'the app version': el('span', { id: 'app-version', classes: ['info-value'] }),
  'the size or model of an installed add-on': el('span', { classes: ['footprint-value', 'is-value'] }),
};

test('content, what was picked and values are in Cascadia Mono, with Vazirmatn for the Arabic script', () => {
  for (const [what, element] of Object.entries(TYPED)) {
    for (const [direction, script] of [['ltr', 'Vazirmatn Arabic'], ['rtl', 'Vazirmatn']]) {
      const list = families(inDirection(element, direction)) || [];
      assert.ok(list[0] === script || list[0] === 'Vazirmatn Arabic', `${what}, ${direction}: ${list[0]}`);
      assert.equal(list[1], 'Cascadia Mono', `${what}, ${direction}`);
      assert.equal(list.at(-1), 'monospace', what);
    }
    // Space between letters breaks the joins of the Arabic script, and a monospaced face needs none taken away.
    assert.equal(getStyle(element)['letter-spacing'], 'normal', what);
  }
});

test('what can run from right to left gets the whole of Vazirmatn there', () => {
  for (const element of [line, paragraph, item, detailTitle, titleInput, chatTitle]) {
    assert.equal(families(inDirection(element, 'rtl'))[0], 'Vazirmatn', element.id || element.classes.join(' ') || element.tag);
  }
});

test('page names, headings, labels, buttons, the lists and summaries keep the system face', () => {
  const plain = {
    'the name of a recording in the History list': listTitle,
    'the name of a recording on Home': activityTitle,
    'the name of a recording in Recently Deleted': el('h3', { classes: ['recently-deleted-title'] }),
    'the heading of Recently Deleted': el('h2', { id: 'recently-deleted-heading', classes: ['recently-deleted-heading'] }),
    'the page name of Settings': settingsTitle,
    'the page name of Chat, with no chat open': chatPageName,
    'a label in Settings': el('label', { parent: el('div', { classes: ['ai-addon-field'] }) }),
    'the label of a value in Settings': el('dt', { parent: el('div', { classes: ['transcription-engine-fact'], parent: engineFacts }) }),
    'the label of a model button': el('span', { classes: ['recording-model-kind'], parent: el('button', { classes: ['recording-model-btn'] }) }),
    'a button': el('button', { classes: ['btn', 'btn-small'] }),
    'a speaker name': el('button', { classes: ['history-transcript-speaker'], parent: meta }),
    'the number of the set-up step': el('div', { classes: ['onboarding-progress-row'] }),
    'the chip of a new release': el('span', { classes: ['update-status-chip'] }),
    'the length in the line about a saved recording': el('time', { parent: el('span', { classes: ['record-result-text'] }) }),
    'a sentence about the GPU': gpuValue('gpu-value-4'),
    'a warning about the GPU': gpuValue('gpu-value-2', ['warning']),
    'words about an add-on': el('span', { classes: ['footprint-value'] }),
    'a sentence with sizes in it': el('p', { classes: ['setting-description', 'summary-library-model-storage'] }),
    'a shortcut key': el('span', { classes: ['info-value'] }),
    'the message about speaker labels': bannerMessage,
    'a heading of a summary': summaryHeading,
    'the text of a summary': summaryText,
    'a chip that names a source': el('button', { classes: ['chat-citation-pill'] }),
  };
  for (const [what, element] of Object.entries(plain)) {
    for (const direction of ['ltr', 'rtl']) {
      const list = families(inDirection(element, direction));
      assert.ok(!list || list[0] === 'inherit' || !list.join().includes('Cascadia'), `${what}: ${list}`);
    }
  }
  assert.equal(getStyle(el('body'))['font-family'], 'var(--font-sans)');
  assert.equal(getStyle(el('body'))['font-feature-settings'], undefined, 'the system face is drawn as it comes');
  assert.doesNotMatch(root['--font-sans'], /Vazirmatn|Cascadia/);
  // Windows, macOS and Linux each find their own face in the list.
  for (const name of ['"Segoe UI"', '-apple-system', 'BlinkMacSystemFont', 'system-ui', 'sans-serif']) {
    assert.ok(root['--font-sans'].includes(name), name);
  }
});

test('times, logs and code stay in Cascadia Mono', () => {
  const mono = {
    'the time of a segment': el('button', { classes: ['history-transcript-timestamp'], parent: meta }),
    'the time line of a transcript without times': el('strong', { states: [':only-child'], parent: paragraph }),
    'the time of a search hit': el('button', { classes: ['meeting-item-jump-pill'] }),
    'the time of a source in Chat': el('span', { classes: ['chat-citation-time'], parent: el('button', { classes: ['chat-citation-pill'] }) }),
    'the recording clock': el('div', { id: 'timer', classes: ['timer'] }),
    'the time of the player': el('span', { classes: ['cap-time'] }),
    'code in a transcript': el('code', { parent: paragraph }),
    'code in a summary': el('code', { parent: summaryText }),
    'the log': el('div', { id: 'progress-log', classes: ['progress-log'] }),
    'the text of an error': el('pre', { classes: ['error-details-text'] }),
  };
  for (const [what, element] of Object.entries(mono)) {
    for (const direction of ['ltr', 'rtl']) {
      assert.ok(families(inDirection(element, direction))?.includes('Cascadia Mono'), `${what}: ${families(element)}`);
    }
  }
});

test('one place picks the faces: no other rule of the page names one or asks for the typed one', () => {
  for (const sheet of listStyleSheets()) {
    const css = readRendererFile(sheet).replace(/\/\*[\s\S]*?\*\/|@font-face\s*\{[^}]*\}/g, '');
    for (const [declaration, value] of css.matchAll(/(?<![\w-])(?:font-family|font):\s*([^;}]+)/g)) {
      assert.match(value.trim(), /^(inherit|.*var\(--font-[\w-]+\))$/, `${sheet}: ${declaration}`);
      if (sheet !== 'styles/10-visual-foundation.css') {
        assert.doesNotMatch(value, /--font-(reading|mono)/, `${sheet}: ${declaration}`);
      }
    }
  }
});

test('sizes and weights are the drawn ones', () => {
  for (const [what, element] of [['Settings', settingsTitle], ['Recently Deleted', el('h2', { id: 'recently-deleted-heading', classes: ['recently-deleted-heading'] })]]) {
    assert.deepEqual(type(element), ['19px', '600'], what);
  }
  // A title looks the same while it is edited as when it is shown.
  for (const element of [detailTitle, titleInput, chatTitle]) assert.deepEqual(type(element), ['17px', '500'], element.id);
  assert.deepEqual(type(el('div', { id: 'timer', classes: ['timer'] })), ['22px', '400']);
  for (const time of [el('button', { classes: ['history-transcript-timestamp'], parent: meta }), el('span', { classes: ['cap-time'] })]) {
    assert.deepEqual(type(time), ['12px', '400']);
  }
  assert.deepEqual([getStyle(summary)['font-size'], getStyle(summary)['line-height']], ['14px', '1.62']);
  assert.deepEqual(type(summaryHeading), ['14.5px', '600']);
  assert.equal(getStyle(summaryHeading)['text-transform'], undefined);
  assert.match(getStyle(summary)['padding-inline-end'] || getStyle(summary).padding, /70ch/, 'a line of a summary is 70 characters at most');
});

test('buttons are regular and the main one semibold, and no words are smaller than 11px', () => {
  const button = (classes) => getStyle(el('button', { classes }))['font-weight'];
  assert.equal(button(['btn', 'btn-secondary']), '400');
  assert.equal(button(['btn', 'btn-primary']), '600');
  assert.equal(getStyle(el('button', { id: 'mic-preflight-btn', classes: ['btn', 'btn-secondary'] }))['font-weight'], '400');
  assert.deepEqual(type(el('button', { classes: ['dev-console-toggle'] })), ['12.5px', '400']);
  const words = readStyles().replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/([^{}]+)\{[^{}]*?font(?:-size)?:\s*(?:\d{3} )?(\d+(?:\.\d+)?)px/g);
  // The arrow of the tag button is a sign, not a word.
  const small = [...words].filter(([, selector, size]) => Number(size) < 11 && !selector.includes('.recording-tag-caret'));
  assert.deepEqual(small.map(([, selector, size]) => `${selector.trim()} ${size}px`), []);
});

test('the transcript is 13px in Cascadia Mono and 14px in Vazirmatn', () => {
  const faces = [...readStyles().matchAll(/@font-face\s*\{[^}]*font-family:\s*"Vazirmatn[^"]*";[^}]*\}/g)];
  assert.equal(faces.length, 2);
  for (const element of [line, paragraph, item]) {
    assert.deepEqual(type(element), ['13px', '400']);
    for (const [face] of faces) {
      const scale = Number(/size-adjust:\s*([\d.]+)%/.exec(face)?.[1]) / 100;
      assert.ok(Math.abs(pixels(type(element)[0]) * scale - 14) < 0.2, `Vazirmatn at ${13 * scale}px`);
    }
  }
});

test('the speed field has no box and the volume no handle, until the keyboard is on it', () => {
  const speed = getStyle(el('select', { id: 'cap-speed', classes: ['device-select', 'cap-speed'], parent: el('div', { classes: ['custom-audio-player'] }) }));
  assert.equal(speed['border-color'], 'transparent');
  assert.equal(speed['background-color'], 'transparent');
  const thumb = (states) => getStyle({ ...el('input', { classes: ['cap-volume-slider'], states }), pseudo: '-webkit-slider-thumb' });
  assert.equal(thumb([]).opacity, '0');
  assert.equal(thumb([':focus-visible']).opacity, '1');
});

test('a long name stays inside its row or wraps in the detail title', () => {
  for (const title of [getStyle(activityTitle), getStyle(listTitle)]) {
    assert.deepEqual([title['white-space'], title.overflow, title['text-overflow']], ['nowrap', 'hidden', 'ellipsis']);
  }
  assert.equal(getStyle(detailTitle)['overflow-wrap'], 'anywhere');
  assert.equal(getStyle(chatTitle)['text-overflow'], 'ellipsis');
});

test('the sizes and the model of an add-on are marked as values, words about the add-on are not', () => {
  const { page, byId, document } = loadRendererPage();
  const marked = (rows) => rows.querySelectorAll('.footprint-value').map((value) => [value.textContent, value.classList.contains('is-value')]);
  const rows = document.createElement('div');
  page.renderFootprintRows(rows, [
    page.describeInstalledSize(2 * 1024 ** 3),
    page.describeInstalledSize(0, 2 * 1024 ** 3),
    page.describeInstalledSize(0, 0),
  ]);
  assert.deepEqual(marked(rows).map(([, isValue]) => isValue), [true, true, false]);

  page.updateSummaryFootprint({ artifact: { label: 'Gemma 4 E4B', acceleration: 'cuda' }, storage: { estimatedModelBytes: 1024 ** 3 } });
  const summary = marked(byId('summary-footprint'));
  assert.deepEqual(summary[0], ['Gemma 4 E4B', true]);
  assert.deepEqual(summary.map(([, isValue]) => isValue), [true, true, false, false]);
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
