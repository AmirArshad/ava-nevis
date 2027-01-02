'use strict';

/**
 * The main screens of the real page with "increase contrast" of the system, in the dark and the light look. Started by
 * tests/js/more-contrast-renderer.test.js. `--look=dark|light` is measured; `--contrast=no-preference` measures the normal
 * look, `--forced` is a contrast theme of Windows, and `--pictures=<dir>` also saves each screen.
 */

const { app } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const { DOWNLOAD, MODELS, openSettingsPage } = require('./settings-page');

const readOption = (name) => process.argv.find((arg) => arg.startsWith(`--${name}=`))?.slice(name.length + 3);
const DATE = '2026-01-15T10:00:00.000Z';
const TAGS = ['meeting', 'appointment', 'call', 'interview', 'lecture', 'podcast', 'video', 'voice-note', 'brainstorm', 'music', 'other'];
const TITLES = ['Garden plan for the spring', 'Dentist', 'Call with the nursery', 'Interview about the old orchard', 'Lecture on soil', 'Podcast pilot', 'Video about pruning', 'Note on the walk home', 'Ideas for the greenhouse', 'Choir rehearsal', 'Neighbors’ evening'];

const LINES = [
  ['00:00', '00:12', 1, 'Good morning. Today we go through the plan for the garden before spring.'],
  ['00:12', '00:31', 2, 'The hedge on the north side has to be planted in March, before it gets warm.'],
  ['00:31', '00:48', 3, 'I can order forty plants this week if we agree on the kind.'],
  ['00:48', '01:05', 4, 'Hornbeam grows fast and keeps its leaves for most of the winter.'],
  ['01:05', '01:20', 5, 'Then we need about two cubic metres of compost as well.'],
  ['01:20', '01:42', 6, 'The supplier delivers on Thursdays. I will call them.'],
  ['01:42', '02:03', 1, 'Good. Let us write that down and meet again in two weeks.'],
];
const TRANSCRIPT = `# Transcript\n\n${LINES.map(([start, end, speaker, text]) => `**[${start} - ${end}]** **Speaker ${speaker}:**\n${text}\n`).join('\n')}`;
const SUMMARY = `# Summary

The group agreed on a hornbeam hedge for the north side of the garden and on who orders plants and compost.

## Topics

- Hedge on the north side: planted in March, before it gets warm (Timestamps: 00:12, 00:48)
- Compost: two cubic metres, delivered on a Thursday (Timestamps: 01:05, 01:20)

## Decisions

- Plant hornbeam, forty plants (Owner: Speaker 3; Timestamp: 00:31)

## Action items

- Call the supplier about the delivery (Owner: Speaker 6; Due: this week; Timestamp: 01:20)
- Meet again in two weeks (Owner: Unknown; Timestamp: 01:42)
`;
const meetings = TITLES.map((title, index) => ({
  id: `meeting-${index + 1}`, title, date: new Date(Date.parse(DATE) - index * 90000000).toISOString(), duration: `${index * 7 + 2}:0${index % 10}`, language: 'en', tag: TAGS[index],
  audioPath: `/userData/recordings/${index}.opus`, transcriptPath: `/userData/recordings/${index}.md`, transcriptionStatus: index === 2 ? 'failed' : 'completed',
  ...(index === 2 ? { transcriptionError: 'PARAKEET_FAILED' } : { transcriptionResult: { attemptId: `a${index}`, engine: 'parakeet', device: 'cpu' } }),
  ai: {
    diarization: { status: 'completed', speakerCount: 6, speakerNames: { 'Speaker 1': 'Alex', 'Speaker 2': 'Mina' } },
    summary: { status: 'completed', modelId: MODELS.broken, modelName: 'Qwen3.5 9B', profile: 'balanced', template: 'meeting', language: 'en' },
  },
}));
const SCOPE = { type: 'all', meetingIds: [], dateFrom: null, dateTo: null, tags: [] };
const THREAD = {
  id: 'thread-1', title: 'Who orders the plants?', createdAt: DATE, updatedAt: DATE, scope: SCOPE, modelId: null,
  messages: [
    { id: 'q1', role: 'user', content: 'Who orders the plants, and when?', createdAt: DATE },
    {
      id: 'a1', role: 'assistant', createdAt: DATE, status: 'answered', searchedMeetingCount: 11, evidenceCount: 2, modelId: MODELS.broken, modelName: 'Qwen3.5 9B',
      content: 'Speaker 3 offered to order **forty plants** this week [E1]. The compost comes separately:\n\n- Two cubic metres [E2]\n- Delivery on a Thursday\n\n> The supplier delivers on Thursdays.\n\n```\nhornbeam: 40\n```',
      citations: [
        { evidenceId: 'E1', meetingId: 'meeting-1', meetingTitle: TITLES[0], meetingDate: DATE, startSec: 31, kind: 'transcript', snippet: LINES[2][3] },
        { evidenceId: 'E2', meetingId: 'meeting-1', meetingTitle: TITLES[0], meetingDate: DATE, startSec: 65, kind: 'transcript', snippet: LINES[4][3] },
      ],
    },
    { id: 'q2', role: 'user', content: 'And what does it cost?', createdAt: DATE },
    { id: 'a2', role: 'assistant', createdAt: DATE, status: 'no_evidence', content: 'I could not find that in your recordings.', citations: [], searchedMeetingCount: 11, evidenceCount: 0, modelId: MODELS.broken, modelName: 'Qwen3.5 9B' },
  ],
};
const answers = {
  'list-meetings': () => meetings,
  'get-meeting': (id) => {
    const meeting = meetings.find((item) => item.id === id);
    return { ...meeting, transcript: meeting.transcriptionStatus === 'completed' ? TRANSCRIPT : '', summary: SUMMARY, summaryStale: id === 'meeting-2' };
  },
  'get-history-qa-eligibility': () => ({ eligible: true, reason: null, setupTarget: null, modelId: MODELS.broken, modelName: 'Qwen3.5 9B', artifactId: 'artifact' }),
  'list-chat-threads': () => ({ threads: [1, 2, 3].map((id) => ({ id: `thread-${id}`, title: ['Who orders the plants?', 'Soil for the beds', 'Dates in March'][id - 1], createdAt: DATE, updatedAt: DATE, scope: SCOPE, modelId: null, messageCount: 4 })) }),
  'get-chat-thread': () => ({ thread: THREAD }),
  'search-history': () => ({ meetings: [{ meetingId: 'meeting-1', score: 1, matches: [], bestPassage: { startSec: 12, snippetParts: [{ text: 'The ', match: false }, { text: 'hedge', match: true }, { text: ' on the north side', match: false }] } }] }),
};

const wait = (check) => `for (let i = 0; i < 300 && !(${check}); i += 1) await new Promise((resolve) => setTimeout(resolve, 10)); if (!(${check})) throw new Error(${JSON.stringify(`never true: ${check}`)});`;
const openRecording = (id, tab) => `activateTab('history'); await openMeetingAtTimestamp('${id}', null, '${tab}'); ${wait(`document.querySelector('#meeting-summary h2')`)}`;
const settingsArea = (id) => `activateTab('settings'); await initSettingsTab.promise; showSettingsArea(document.getElementById('${id}'));
  for (const fold of document.querySelectorAll('#${id} details')) fold.open = true;`;
const toast = (kind) => `showAppToast('The recording could not be saved. Try again.', '${kind}', 60000, { details: 'EACCES: permission denied' });`;
const modal = (id) => `document.getElementById('${id}').classList.remove('hidden');`;
const step = (id) => `openOnboardingWizard({ openStep: '${id}' }); if (onboardingWizardSteps[onboardingWizardStepIndex].id !== '${id}') throw new Error('another step');`;

/** `open` shows a screen, `close` takes away what would stand over the next one. A name in `PICTURES` is a main screen. */
const SCREENS = [
  { name: 'record', open: "activateTab('record');" },
  { name: 'record-recording', open: `setRecordingState('recording'); const meters = (audioVisualizer ||= new AudioVisualizer()); meters.start('mic-and-desktop');
      const now = performance.now(); for (const [id, phase] of [['mic', 0], ['desktop', 2]]) { const trace = meters._tracks[id]; trace.history.forEach((_, i) => { trace.history[i] = 0.2 + 0.6 * Math.abs(Math.sin(i / 3 + phase)); }); trace.coveredUntil = now + 60000; trace.target = 0.6; }
      meters._drawIncludedTracks(now);` },
  { name: 'record-muted', open: "document.querySelectorAll('.track-mute-btn').forEach((button) => button.classList.add('is-muted'));", close: "document.querySelectorAll('.track-mute-btn').forEach((button) => button.classList.remove('is-muted'));" },
  { name: 'record-stopping', open: "setRecordingState('stopping');" },
  { name: 'record-tags', open: "setRecordingState('idle'); audioVisualizer?.stop?.(); document.getElementById('recording-tag-btn').click(); document.querySelector('.recording-tag-option').classList.add('is-selected');", close: 'closeActiveTagPopover();' },
  { name: 'record-recording-open', open: "document.querySelector('.activity-row-open').click(); await new Promise((resolve) => setTimeout(resolve, 150));" },
  { name: 'library-transcript', open: `${openRecording('meeting-1', 'transcript')}
      const lines = document.querySelectorAll('.history-transcript-segment'); lines[0].classList.add('is-played'); lines[1].setAttribute('aria-current', 'true'); lines[3].classList.add('is-citation-highlight');` },
  { name: 'library-speakers', open: "document.getElementById('history-speaker-toggle').click();", close: 'historySpeakerPanel?.close();' },
  { name: 'library-summary', open: openRecording('meeting-1', 'summary') },
  { name: 'library-old-summary', open: openRecording('meeting-2', 'summary') },
  { name: 'library-failed', open: `activateTab('history'); await openMeetingAtTimestamp('meeting-3', null, 'transcript');` },
  { name: 'library-menu', open: "document.getElementById('recording-menu-btn').click();", close: 'closeRecordingMenu();' },
  { name: 'library-search', open: `const input = document.getElementById('meeting-search'); input.value = 'hedge'; input.dispatchEvent(new Event('input', { bubbles: true })); ${wait("document.querySelector('.meeting-item-snippet')")}`, close: "const input = document.getElementById('meeting-search'); input.value = ''; input.dispatchEvent(new Event('input', { bubbles: true }));" },
  { name: 'library-export', open: `await openMeetingAtTimestamp('meeting-1', null, 'transcript'); ${modal('transcript-export-modal')}`, close: "document.getElementById('transcript-export-modal').classList.add('hidden');" },
  { name: 'library-import', open: modal('import-audio-modal'), close: "document.getElementById('import-audio-modal').classList.add('hidden');" },
  { name: 'library-delete', open: "void showQuestionDialog({ title: 'Delete this recording?', subject: 'Garden plan', message: 'It stays in Recently Deleted for 30 days.', actions: [{ id: 'cancel', label: 'Cancel' }, { id: 'delete', label: 'Delete', kind: 'danger', danger: true }], cancelId: 'cancel' });", close: "document.querySelector('.question-dialog button').click();" },
  { name: 'chat', open: `activateTab('chat'); ${wait("document.querySelector('#chat-thread-list button')")} document.querySelector('#chat-thread-list button').click(); ${wait("document.querySelector('.chat-citation-pill')")}` },
  { name: 'chat-scope', open: "document.getElementById('chat-scope-btn').click();", close: "document.getElementById('chat-scope-btn').click();" },
  ...['general', 'transcription', 'recording-export', 'gpu', 'ai-addons', 'storage-data', 'keyboard-shortcuts', 'updates', 'about'].map((name) => ({ name: `settings-${name}`, open: settingsArea(`${name}-settings`) })),
  { name: 'settings-export', open: modal('data-export-zip-modal'), close: "document.getElementById('data-export-zip-modal').classList.add('hidden');" },
  ...['languages', 'downloads', 'settings', 'addons', 'finish'].map((name) => ({ name: `setup-${name}`, open: step(name), close: 'closeOnboardingWizard();' })),
  ...['success', 'error', 'warning', 'info'].map((kind) => ({ name: `toast-${kind}`, open: toast(kind) })),
  { name: 'downloads', open: "document.getElementById('downloads-indicator-trigger').click();", close: "document.getElementById('downloads-indicator-trigger').click();" },
];
const PICTURES = new Set(['record', 'record-recording', 'library-transcript', 'library-speakers', 'library-summary', 'library-failed', 'chat', 'settings-general', 'settings-transcription', 'settings-ai-addons', 'setup-languages', 'setup-downloads', 'setup-finish', 'toast-error', 'library-delete']);

const ROWS = '.activity-row, .meeting-item, .chat-thread-item';
const CONTROLS = 'button, input, select, textarea, summary, a[href], [tabindex], [role="slider"]';

/** Everything in sight with less contrast than it should have, as [kind, element, words, ratio, wanted]. Runs in the page. */
function readContrast({ isRing }) {
  const canvas = document.createElement('canvas').getContext('2d', { willReadFrequently: true });
  const known = new Map();
  const read = (color) => {
    if (!known.has(color)) {
      canvas.clearRect(0, 0, 1, 1); canvas.fillStyle = color; canvas.fillRect(0, 0, 1, 1);
      const [r, g, b, a] = canvas.getImageData(0, 0, 1, 1).data;
      known.set(color, [r, g, b, a / 255]);
    }
    return known.get(color);
  };
  const over = (top, under, alpha = top[3]) => [0, 1, 2].map((i) => top[i] * alpha + under[i] * (1 - alpha)).concat(1);
  const light = (c) => [0.2126, 0.7152, 0.0722].reduce((sum, share, i) => { const v = c[i] / 255; return sum + share * (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4); }, 0);
  const contrast = (one, other) => { const [low, high] = [light(one), light(other)].sort((a, b) => a - b); return (high + 0.05) / (low + 0.05); };
  /** The grounds that the element paints over `under`: one, or one for each colour of its gradient. */
  const paint = (style, under) => {
    const isArrow = style.backgroundRepeat.startsWith('no-repeat') && style.backgroundSize !== 'auto'; // That of a select.
    const fill = over(read(style.backgroundColor), under);
    const stops = style.backgroundImage.includes('gradient') && !isArrow ? style.backgroundImage.match(/rgba?\([^)]*\)|color\([^)]*\)/g) || [] : [];
    return stops.length ? stops.map((stop) => over(read(stop), fill)) : [fill];
  };
  /** What stands behind an element, and the strengths that it and its parents fade it with. */
  const placeOf = (element) => {
    const chain = [];
    for (let node = element; node; node = node.parentElement) chain.unshift(node);
    let grounds = [read('rgb(0, 0, 0)')];
    const fades = [];
    let outside = grounds;
    for (const node of chain) {
      const style = getComputedStyle(node);
      outside = grounds;
      if (Number(style.opacity) < 1) fades.push({ strength: Number(style.opacity), under: grounds[0] });
      grounds = grounds.flatMap((ground) => paint(style, ground));
      if (grounds.length > 6) grounds = grounds.slice(0, 6);
    }
    return { grounds, outside, fades };
  };
  const fade = (color, fades) => fades.toReversed().reduce((top, { strength, under }) => over(top, under, strength), color);
  const against = (color, grounds, fades) => Math.min(...grounds.map((ground) => contrast(fade(over(color, ground), fades), fade(ground, fades))));
  const nameOf = (element) => { let name = element.tagName.toLowerCase(); if (element.id) name += `#${element.id}`; if (typeof element.className === 'string') name += element.className.trim().split(/\s+/).filter(Boolean).map((part) => `.${part}`).join(''); else if (element.parentElement) name = `${nameOf(element.parentElement)} ${name}`; return name; };
  const isFadedAway = (element) => { for (let node = element; node; node = node.parentElement) if (Number(getComputedStyle(node).opacity) === 0) return true; return false; };
  const isShown = (element) => element.checkVisibility({ visibilityProperty: true }) && element.getClientRects().length && !isFadedAway(element) && !element.closest('.sr-only, [aria-hidden="true"][hidden]');
  const found = [];
  const add = (kind, element, words, ratio, wanted) => found.push([kind, nameOf(element), String(words).trim().slice(0, 40), Math.floor(ratio * 100) / 100, wanted]);

  if (!isRing) {
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
      const element = walker.currentNode.parentElement;
      if (!/[\p{L}\p{N}]/u.test(walker.currentNode.data) || element.closest('option, script, style, svg') || !isShown(element)) continue;
      const style = getComputedStyle(element);
      const size = parseFloat(style.fontSize);
      const { grounds, fades } = placeOf(element);
      add('text', element, walker.currentNode.data, against(read(style.color), grounds, fades), size >= 24 || (size >= 18.66 && Number(style.fontWeight) >= 700) ? 4.5 : 7);
    }
    for (const field of document.querySelectorAll('input:not([type="checkbox"], [type="radio"], [type="range"]), textarea, select')) {
      if (!isShown(field)) continue;
      const { grounds, fades } = placeOf(field);
      const part = field.tagName === 'SELECT' || field.value ? undefined : '::placeholder';
      add('text', field, part || 'value', against(read(getComputedStyle(field, part).color), grounds, fades), 7);
    }
    for (const shape of document.querySelectorAll('svg :is(path, line, circle, rect, polyline, polygon)')) {
      if (!isShown(shape) || shape.closest('defs, mask, clipPath')) continue;
      const style = getComputedStyle(shape);
      const { grounds, fades } = placeOf(shape);
      const inks = [style.stroke, style.fill].filter((ink) => ink !== 'none' && read(ink)[3] > 0);
      if (inks.length) add('icon', shape, '', Math.max(...inks.map((ink) => against(read(ink), grounds, fades))), 4.5);
    }
  }
  for (const control of document.querySelectorAll(isRing ? '[data-focus-forced]' : 'button, input, select, textarea')) {
    // A script gives a heading the focus for screen readers; it shows none on purpose.
    if (!isShown(control) || (isRing && control.matches('h2'))) continue;
    const style = getComputedStyle(control);
    const { grounds, outside, fades } = placeOf(control);
    if (isRing) {
      // What changes with the focus: an outline, a ring without blur, or the colour of the line.
      const rings = [];
      if (style.outlineStyle !== 'none' && parseFloat(style.outlineWidth) >= 1) rings.push(style.outlineColor);
      const after = getComputedStyle(control, '::after'); // A row draws its ring there.
      if (after.content !== 'none' && after.outlineStyle !== 'none' && parseFloat(after.outlineWidth) >= 1) rings.push(after.outlineColor);
      if (style.boxShadow !== control.dataset.restShadow) rings.push(...[...style.boxShadow.matchAll(/(rgba?\([^)]*\)) 0px 0px 0px \d/g)].map((match) => match[1]));
      if (style.borderTopColor !== control.dataset.restLine && parseFloat(style.borderTopWidth)) rings.push(style.borderTopColor);
      add('ring', control, '', Math.max(0, ...rings.map((ring) => against(read(ring), outside, fades.filter(({ under }) => under !== outside[0])))), 4.5);
      continue;
    }
    if (['checkbox', 'radio', 'range'].includes(control.type) && style.appearance !== 'none') continue;
    for (const side of ['Top', 'Right', 'Bottom', 'Left']) {
      const ink = read(style[`border${side}Color`]);
      if (parseFloat(style[`border${side}Width`]) === 0 || style[`border${side}Style`] === 'none' || ink[3] === 0) continue;
      // A line shows when it differs from one of its two sides, and so does a fill that has the colour of its line.
      const lines = outside.map((ground) => contrast(over(ink, grounds[0]), ground));
      const fill = Math.min(...outside.map((ground) => contrast(grounds[0], ground)));
      add('border', control, side, Math.max(Math.min(...lines), fill), 4.5);
      break;
    }
  }
  return found;
}

async function measure(page, name, results) {
  const { root } = await page.send('DOM.getDocument', { depth: 0 });
  const { nodeIds } = await page.send('DOM.querySelectorAll', { nodeId: root.nodeId, selector: `${ROWS}, ${CONTROLS}` });
  const force = async (states) => { await Promise.all(nodeIds.map((nodeId) => page.send('CSS.forcePseudoState', { nodeId, forcedPseudoClasses: states }))); };
  const look = async (state, options = {}) => {
    for (const item of await page.run(`return (${readContrast})(${JSON.stringify(options)});`)) results.push([name, state, ...item]);
  };
  await look('rest');
  await page.run(`for (const control of document.querySelectorAll('${CONTROLS}')) { const style = getComputedStyle(control); control.dataset.restLine = style.borderTopColor; control.dataset.restShadow = style.boxShadow; }`);
  await force(['hover']);
  await look('hover');
  await force(['hover', 'active']);
  await look('pressed');
  await page.run(`for (const control of document.querySelectorAll('${CONTROLS}')) control.setAttribute('data-focus-forced', '');`);
  await force(['focus', 'focus-visible']);
  await look('focus');
  await look('focus', { isRing: true });
  await force([]);
  await page.run(`for (const control of document.querySelectorAll('[data-focus-forced]')) control.removeAttribute('data-focus-forced');
    for (const control of document.querySelectorAll('button, input, select, textarea')) if (!control.disabled) { control.disabled = true; control.dataset.wasFree = ''; }`);
  await look('disabled');
  await page.run("for (const control of document.querySelectorAll('[data-was-free]')) { control.disabled = false; delete control.dataset.wasFree; }");
}

/** The colours of the traces and the least strength they are drawn with, as the contrast of the system changes and comes back. */
async function readTraces(page, look, contrast) {
  const read = () => page.run('return [audioVisualizer.micColor, audioVisualizer.desktopColor, audioVisualizer.lostColor, audioVisualizer.leastStrength].join("; ");');
  const seen = [await read()];
  for (const next of [contrast === 'more' ? 'no-preference' : 'more', contrast]) {
    await page.look(look, next);
    await page.until(`the traces with contrast ${next}`, `[audioVisualizer.micColor, audioVisualizer.desktopColor, audioVisualizer.lostColor, audioVisualizer.leastStrength].join("; ") !== ${JSON.stringify(seen.at(-1))}`);
    seen.push(await read());
  }
  return seen;
}

/** What is chosen or filled in a contrast theme: the element, and whether it has the colours of the system for that. */
const CHOSEN = {
  ground: ['.rail-btn.active', '.settings-subnav a[aria-current]', '#appearance-settings [aria-pressed="true"]', '.history-detail-tab-btn.active', '.history-tag-filter-chip.is-active', '.chat-scope-mode-row .btn.is-selected', '.recording-tag-option.is-selected'],
  fill: ['.transcription-engine-toggle input:checked + .transcription-engine-toggle-track', '.downloads-indicator-bar-fill', '.downloads-item-bar-fill', '.progress-bar'],
  frame: ['.recording-row.selected', '.chat-thread-item.is-active', '.history-transcript-segment.is-citation-highlight'],
};

async function readChosen(page, results) {
  const { root } = await page.send('DOM.getDocument', { depth: 0 });
  const { nodeIds } = await page.send('DOM.querySelectorAll', { nodeId: root.nodeId, selector: Object.values(CHOSEN).flat().join(', ') });
  for (const states of [[], ['hover'], ['hover', 'active']]) {
    await Promise.all(nodeIds.map((nodeId) => page.send('CSS.forcePseudoState', { nodeId, forcedPseudoClasses: states })));
    results.push(...await page.run(`
      const probe = document.createElement('i'); document.body.append(probe);
      const system = (name) => { probe.style.color = name; return getComputedStyle(probe).color; };
      const [ground, ink] = [system('Highlight'), system('HighlightText')];
      const chosen = ${JSON.stringify(CHOSEN)}; const found = [];
      for (const [kind, selectors] of Object.entries(chosen)) for (const selector of selectors) for (const element of document.querySelectorAll(selector)) {
        if (!element.checkVisibility()) continue;
        const style = getComputedStyle(element);
        const isRight = kind === 'frame' ? style.outlineColor === ground && style.outlineStyle === 'solid' : style.backgroundColor === ground && (kind === 'fill' || style.color === ink);
        found.push([selector, '${states.join('+') || 'rest'}', isRight]);
      }
      probe.remove(); return found;`));
  }
  await Promise.all(nodeIds.map((nodeId) => page.send('CSS.forcePseudoState', { nodeId, forcedPseudoClasses: [] })));
}

async function main() {
  const look = readOption('look');
  const contrast = readOption('contrast') || 'more';
  const pictures = readOption('pictures');
  const only = new RegExp(readOption('only') || '');
  const forced = process.argv.includes('--forced') ? 'active' : 'none';
  const page = await openSettingsPage();
  await page.resize(1280, 860);
  await page.look(look, contrast, forced);
  await page.start({ answers });
  await page.send('DOM.enable');
  await page.send('CSS.enable');
  // A colour that is still on its way would be measured in between.
  await page.run("const still = document.createElement('style'); still.textContent = '*, *::before, *::after { transition: none !important; animation: none !important; }'; document.head.append(still);");
  await page.push('ai-addon-progress', { ...DOWNLOAD, modelId: MODELS.loading });
  const result = { measured: [], traces: null, chosen: [], grounds: [] };
  const sight = `[...document.querySelectorAll('body *')].filter((element) => element.checkVisibility()).map((element) => { const { x, y, width } = element.getBoundingClientRect(); return [element.id, element.getAttribute('class'), x, y, width]; }).join()`;
  for (const [index, { name, open, close }] of SCREENS.entries()) {
    const before = await page.run(`return ${sight};`);
    await page.run(open).catch((error) => { throw new Error(`${name}: ${error.message}`); });
    // Else the screen before it is measured again under this name. The app starts on the first one.
    if (index) await page.until(`${name} is open`, `${sight} !== ${JSON.stringify(before)}`);
    await page.frame();
    if (pictures && (PICTURES.has(name) || process.argv.includes('--every'))) {
      await page.frame();
      fs.writeFileSync(path.join(pictures, `${name}-1280-${look}${contrast === 'more' ? '-more' : ''}${forced === 'active' ? '-forced' : ''}.png`), (await page.contents.capturePage()).toPNG());
    }
    if (forced === 'active') await readChosen(page, result.chosen);
    else if (only.test(name) && !process.argv.includes('--pictures-only')) await measure(page, name, result.measured);
    if (name === 'record-recording' && forced === 'none') result.traces = await readTraces(page, look, contrast);
    if (close) await page.run(close);
  }
  if (forced === 'active') {
    await page.look(look, 'no-preference');
    await page.until('a ground of its own after the theme', "document.documentElement.style.background !== ''");
    for (const next of [look, look === 'dark' ? 'light' : 'dark']) {
      await page.look(next);
      result.grounds.push(await page.run("return getComputedStyle(document.documentElement).backgroundColor;"));
    }
  }
  return result;
}

app.whenReady().then(main).catch((error) => ({ error: error.stack || String(error) })).then((result) => {
  process.stdout.write(`\nMORE_CONTRAST ${JSON.stringify(result)}\n`, () => app.exit(0));
});
