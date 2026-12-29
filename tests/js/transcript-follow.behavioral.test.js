'use strict';

/** The transcript that follows the player, over the page's own scripts. The transcript box shows 300 px, a segment is 100 px high. */

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadRendererPage, settle } = require('./renderer-page-helpers');

const at = (seconds) => `${String(Math.floor(seconds / 60)).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}`;
/** Segments of ten seconds, the first at 0:10. */
const timed = (count) => Array.from({ length: count }, (_, i) => `**[${at(i * 10 + 10)} - ${at(i * 10 + 20)}]** **Speaker ${(i % 2) + 1}:**\nPart ${i}.\n`).join('\n');

/** Below 900 px the box is as high as its content and the page scrolls. `sight` says how much of the watched segment is in view. */
async function openNarrow(options) {
  const view = await open({ ...options, narrow: true });
  Object.defineProperty(view.box, 'clientHeight', { get: () => view.box.scrollHeight });
  const shown = [];
  const watchScrolling = () => view.segments().forEach((segment, index) => { segment.scrollIntoView = ({ behavior, block }) => shown.push([index, behavior, block]); });
  watchScrolling();
  return { ...view, shown, watchScrolling };
}

async function open({ transcript = timed(12), reducedMotion = false, narrow = false } = {}) {
  const watching = [];
  const frames = [];
  const scrolls = [];
  const stored = ['m1', 'm2'].map((id) => ({
    id, title: id, date: '2026-12-14T12:00:00.000Z', duration: '2:10', audioPath: `${id}.opus`, transcriptionStatus: 'completed', transcript,
    transcriptionResult: { attemptId: id }, ai: { diarization: { status: 'ready', speakerNames: {} } },
  }));
  const selection = { isCollapsed: true, anchorNode: null, focusNode: null, removeAllRanges() { this.isCollapsed = true; } };
  const view = loadRendererPage({
    electronAPI: { getMeeting: async (id) => ({ ...stored.find((meeting) => meeting.id === id) }), buildFileUrl: (path) => `file:///${path}` },
    globals: {
      innerHeight: 800,
      IntersectionObserver: class {
        constructor(report) { this.report = report; }
        observe(node) { watching.push([node, this.report]); }
        disconnect() { watching.length = 0; }
      },
      requestAnimationFrame: (run) => frames.push(run), cancelAnimationFrame() { frames.length = 0; }, getSelection: () => selection,
      Event: class { constructor(type) { this.type = type; } },
    },
  });
  const { page, byId, document } = view;
  document.dispatchEvent = () => true;
  const matchMedia = page.matchMedia;
  const queries = new Map();
  page.matchMedia = (query) => {
    if (!queries.has(query)) queries.set(query, Object.assign(matchMedia(query), { matches: query.includes('reduced-motion') ? reducedMotion : query.includes('900px') && narrow }));
    return queries.get(query);
  };
  const audio = byId('audio-player');
  Object.defineProperty(audio, 'src', { get: () => audio.getAttribute('src') || '', set: (value) => audio.setAttribute('src', value) });
  const empty = () => ({ paused: true, ended: false, error: null, currentTime: 0, duration: 600, readyState: 1, playbackRate: 1 });
  Object.assign(audio, empty(), {
    defaultPlaybackRate: 1,
    load() { Object.assign(audio, empty()); },
    async play() { Object.assign(audio, { paused: false, ended: false }); audio.fire('play'); audio.fire('playing'); },
    pause() { if (!audio.paused) { audio.paused = true; audio.fire('pause'); } },
  });
  const box = byId('meeting-transcript');
  const segments = () => box.querySelectorAll('.history-transcript-segment');
  Object.assign(box, {
    clientHeight: 300, scrollTop: 0,
    getBoundingClientRect: () => ({ top: 50, bottom: 350, height: 300 }),
    scrollTo: ({ top, behavior }) => { box.scrollTop = top; scrolls.push([top, behavior]); },
  });
  Object.defineProperty(box, 'scrollHeight', { get: () => segments().length * 100 });
  const layOut = () => segments().forEach((segment, index) => {
    segment.getBoundingClientRect = () => ({ top: 50 + index * 100 - box.scrollTop, bottom: 150 + index * 100 - box.scrollTop, height: 100 });
  });
  byId('history-detail-tabs').className = 'history-detail-tabs';
  view.set({ meetings: stored.map(({ transcript: _, ...meeting }) => meeting) });
  document.querySelector('#history-tab').classList.add('active');
  byId('record-mode-menu').hidden = true;
  page.setupCustomAudioPlayer();
  const select = async (id) => { await page.selectMeeting(id); await settle(); layOut(); };
  await select('m1');
  const button = (name) => byId('custom-audio-player').querySelectorAll('button').find((item) => item.getAttribute('aria-label') === name);
  const follow = page.__transcriptFollow.button;
  return {
    ...view, audio, box, segments, scrolls, selection, select, stored, layOut, follow,
    previous: button('Previous segment'), next: button('Next segment'),
    press: async () => { byId('cap-play-btn').click(); await settle(); },
    /** How much of the spoken segment the window shows, as the browser reports it: a share, and the height of that part. */
    sight(ratio, height = ratio * 100) {
      assert.deepEqual(watching.map(([node]) => segments().indexOf(node)), segments().flatMap((segment, index) => (segment.getAttribute('aria-current') === 'true' ? [index] : [])));
      watching.forEach(([, report]) => report([{ intersectionRatio: ratio, intersectionRect: { height } }]));
    },
    widen(wide) {
      const query = page.matchMedia('(max-width: 900px)');
      query.matches = !wide;
      query.fire('change');
    },
    /** The recording plays on to this second. */
    play(seconds) { audio.currentTime = seconds; frames.splice(0).forEach((run) => run()); },
    current: () => segments().flatMap((segment, index) => (segment.getAttribute('aria-current') === 'true' ? [index] : [])),
    played: () => segments().flatMap((segment, index) => (segment.classList.contains('is-played') ? [index] : [])),
    key: (key, init = {}) => document.fire('keydown', { key, code: key, altKey: true, target: document.body, ...init }),
    async sample(startSec = 80) {
      const { row } = page.buildSpeakerRow('history-speaker', { speaker: 'Speaker 1', excerpt: '', startSec, endSec: startSec + 6 }, {}, audio, undefined);
      const preview = row.querySelector('.speaker-preview');
      preview.click();
      await settle();
      return preview;
    },
  };
}

test('playing marks the spoken segment and what was played, and nothing before the first word or before Play', async () => {
  const view = await open();
  assert.deepEqual([view.current(), view.played()], [[], []]);
  await view.press();
  view.play(3);
  assert.deepEqual([view.current(), view.played()], [[], []]);
  view.play(10);
  assert.deepEqual([view.current(), view.played()], [[0], []]);
  view.play(41);
  assert.deepEqual([view.current(), view.played()], [[3], [0, 1, 2]]);
  view.play(500);
  assert.deepEqual(view.current(), [11], 'after the last segment, until the file ends');
  view.audio.currentTime = 20;
  view.byId('cap-track').fire('keydown', { key: 'ArrowRight' });
  assert.deepEqual([view.current(), view.played()], [[1], [0]], 'back again');
  await view.press();
  assert.deepEqual(view.current(), [1], 'paused');
});

test('a frame in the same segment touches no segment and measures nothing', async () => {
  const view = await open();
  await view.press();
  view.play(21);
  const refuse = () => { throw new Error('touched'); };
  view.box.getBoundingClientRect = refuse;
  for (const segment of view.segments()) Object.assign(segment, { setAttribute: refuse, removeAttribute: refuse, getBoundingClientRect: refuse, classList: { add: refuse, remove: refuse, toggle: refuse, contains: segment.classList.contains } });
  for (let seconds = 21; seconds < 30; seconds += 0.5) view.play(seconds);
  assert.deepEqual(view.current(), [1]);
});

test('the next segment changes only the two that changed', async () => {
  const view = await open();
  await view.press();
  view.play(31);
  const touched = new Set();
  view.segments().forEach((segment, index) => {
    for (const [holder, names] of [[segment, ['setAttribute', 'removeAttribute']], [segment.classList, ['add', 'remove', 'toggle']]]) {
      for (const name of names) { const real = holder[name]; holder[name] = (...args) => { touched.add(index); return real(...args); }; }
    }
  });
  view.play(41);
  assert.deepEqual([[...touched].sort(), view.current(), view.played()], [[2, 3], [3], [0, 1, 2]]);
});

test('the spoken segment is brought a third down the box, and only when it is out of sight', async () => {
  const view = await open();
  await view.press();
  for (const seconds of [10, 20, 30]) view.play(seconds);
  assert.deepEqual(view.scrolls, []);
  view.play(40);
  assert.deepEqual(view.scrolls, [[200, 'smooth']]);
  view.play(50);
  assert.equal(view.scrolls.length, 1);
  view.play(120);
  assert.deepEqual(view.scrolls[1], [900, 'auto'], 'a long way is not travelled past the eyes');
});

/** Segments far away count as 70 px until they were in sight for a frame, as the browser does with parts it did not lay out. */
function guessHeights(view) {
  let known = false;
  view.segments().forEach((segment, index) => {
    const top = () => 50 + index * (known ? 100 : 70) - view.box.scrollTop;
    segment.getBoundingClientRect = () => ({ top: top(), bottom: top() + 100, height: 100 });
  });
  return () => { known = true; };
}

test('after a long way the place is measured again, because heights out of sight are guesses', async () => {
  const view = await open({ transcript: timed(40) });
  await view.press();
  const layOut = guessHeights(view);
  view.play(300);
  assert.deepEqual(view.scrolls, [[29 * 70 - 100, 'auto']]);
  layOut();
  view.play(301);
  assert.deepEqual(view.scrolls.slice(1), [[29 * 100 - 100, 'auto']]);
  view.play(302);
  view.play(303);
  assert.equal(view.scrolls.length, 2, 'once it is right it is left alone');
});

test('the second look does not take the page back from someone who scrolls at that moment', async () => {
  const view = await open({ transcript: timed(40) });
  await view.press();
  const layOut = guessHeights(view);
  view.play(300);
  view.box.fire('wheel', { deltaY: 40 });
  layOut();
  view.play(301);
  assert.equal(view.scrolls.length, 1);
});

test('a citation far away is jumped to and centred again after the first frame', async () => {
  const view = await open({ transcript: timed(40) });
  const calls = [];
  view.segments().forEach((segment, index) => {
    segment.scrollIntoView = ({ behavior, block }) => { calls.push([index, behavior, block]); view.box.scrollTop = index * 100 - 100; };
  });
  await view.page.openMeetingAtTimestamp('m1', 303);
  for (let frame = 0; frame < 8; frame += 1) view.play(303);
  assert.deepEqual(calls, Array(6).fill([29, 'auto', 'center']));
  await view.page.openMeetingAtTimestamp('m1', 283);
  assert.deepEqual(calls.at(-1), [27, 'smooth', 'center'], 'a short way is travelled');
});

test('with reduced motion it jumps', async () => {
  const view = await open({ reducedMotion: true });
  await view.press();
  view.play(40);
  assert.deepEqual(view.scrolls, [[200, 'auto']]);
});

const AWAY = {
  wheel: (view) => view.box.fire('wheel', { deltaY: 40 }),
  touch: (view) => view.box.fire('touchmove'),
  'a page key': (view) => view.document.fire('keydown', { key: 'PageDown', target: view.box }),
  'an arrow on a time': (view) => view.document.fire('keydown', { key: 'ArrowDown', target: view.box.querySelector('.history-transcript-timestamp') }),
  'the scrollbar': (view) => { view.box.fire('mousedown', { target: view.box, button: 0 }); view.box.fire('scroll'); },
  'the middle button': (view) => view.box.fire('mousedown', { target: view.segments()[0], button: 1 }),
};

test('whoever scrolls away is left alone until "Follow playback" or the next Play', async () => {
  for (const [way, leave] of Object.entries(AWAY)) {
    const view = await open();
    await view.press();
    view.play(10);
    assert.equal(view.follow.hidden, true);
    leave(view);
    assert.equal(view.follow.hidden, false, way);
    view.play(90);
    assert.deepEqual([view.scrolls, view.current()], [[], [8]], way);
    view.follow.focus();
    view.follow.click();
    assert.deepEqual([view.scrolls.length, view.follow.hidden], [1, true], way);
    assert.equal(view.document.activeElement.id, 'history-transcript-tab-btn', 'the keyboard is not lost with the button');
    leave(view);
    view.play(110);
    await view.press();
    await view.press();
    view.play(111);
    assert.deepEqual([view.scrolls.length, view.follow.hidden], [2, true], `${way}, Play`);
  }
});

test('its own scrolling, a press without scrolling and other keys do not count as scrolling away', async () => {
  const view = await open();
  await view.press();
  view.play(40);
  view.box.fire('scroll');
  view.box.fire('mousedown', { target: view.box, button: 0 });
  view.page.fire('mouseup');
  view.box.fire('scroll');
  view.box.fire('wheel', { deltaY: 0 });
  view.box.fire('wheel', { deltaY: 40, ctrlKey: true });
  view.document.fire('keydown', { key: ' ', target: view.box.querySelector('.history-transcript-timestamp') });
  view.document.fire('keydown', { key: 'ArrowDown', target: view.byId('cap-track') });
  view.document.fire('keydown', { key: 'PageDown', target: view.byId('meeting-list') });
  assert.equal(view.follow.hidden, true);
  view.play(90);
  assert.equal(view.scrolls.length, 2);
});

test('it does not scroll while text is selected, a name is edited or the keyboard is on something it would take away', async () => {
  const guards = {
    selection: { set: (view) => Object.assign(view.selection, { isCollapsed: false, anchorNode: view.segments()[1] }), end: (view) => Object.assign(view.selection, { isCollapsed: true }) },
    name: { set: (view) => view.run('historySpeakers').fields.get('Speaker 1').focus(), end: (view) => view.byId('cap-play-btn').focus() },
    focus: {
      set(view) {
        const chip = view.segments()[0].querySelector('.history-transcript-timestamp');
        chip.matches = (selector) => selector === ':focus-visible';
        chip.getBoundingClientRect = () => view.segments()[0].getBoundingClientRect();
        chip.focus();
      },
      end: (view) => view.byId('cap-play-btn').focus(),
    },
  };
  for (const [name, guard] of Object.entries(guards)) {
    const view = await open();
    await view.press();
    view.play(10);
    guard.set(view);
    view.play(60);
    assert.deepEqual([view.scrolls, view.current()], [[], [5]], name);
    assert.equal(view.follow.hidden, true, `${name}: not before the window reports it`);
    view.sight(0);
    assert.equal(view.follow.hidden, false, `${name}: says how to follow again`);
    guard.end(view);
    view.play(61);
    assert.deepEqual(view.scrolls, [], `${name}: not at once`);
    view.play(70);
    assert.equal(view.scrolls.length, 1, `${name}: with the next segment`);
    assert.equal(view.follow.hidden, true, `${name}: it follows again`);
  }
});

test('"Follow playback" overrides selected text and a time that has the focus, and goes when the segment is back in sight', async () => {
  const holds = {
    selection: (view) => Object.assign(view.selection, { isCollapsed: false, anchorNode: view.segments()[1] }),
    // Tab to a time and Enter: the sound jumps there and the focus stays.
    time(view) {
      const chip = view.segments()[1].querySelector('.history-transcript-timestamp');
      chip.matches = (selector) => selector === ':focus-visible';
      chip.getBoundingClientRect = () => view.segments()[1].getBoundingClientRect();
      chip.focus();
      chip.click();
    },
  };
  for (const [name, hold] of Object.entries(holds)) {
    const view = await open();
    await view.press();
    view.play(10);
    hold(view);
    view.play(20);
    view.play(60);
    view.sight(0);
    assert.deepEqual([view.follow.hidden, view.scrolls], [false, []], name);
    view.sight(1);
    assert.equal(view.follow.hidden, true, `${name}: scrolled back by hand`);
    view.sight(0);
    view.follow.focus();
    view.follow.click();
    assert.deepEqual([view.scrolls, view.follow.hidden], [[[400, 'smooth']], true], name);
    view.play(110);
    assert.equal(view.scrolls.length, 2, `${name}: and it goes on following`);
    if (name !== 'selection') continue;
    assert.equal(view.selection.isCollapsed, false, 'the text stays selected, for Copy');
    Object.assign(view.selection, { anchorNode: view.segments()[9] });
    view.box.scrollTop = 0;
    view.layOut();
    view.play(119.5);
    view.play(120);
    assert.equal(view.scrolls.length, 2, 'text that is selected afterwards holds the page again');
  }
});

test('Play while text is selected does not move the page, and says how to follow', async () => {
  const view = await open();
  await view.press();
  view.play(80);
  await view.press();
  view.box.scrollTop = 0;
  Object.assign(view.selection, { isCollapsed: false, anchorNode: view.segments()[0] });
  view.sight(0);
  await view.press();
  view.play(81);
  assert.deepEqual([view.box.scrollTop, view.follow.hidden], [0, false]);
  view.play(500);
  Object.assign(view.audio, { paused: true, ended: true });
  view.audio.fire('ended');
  assert.equal(view.follow.hidden, true);
});

test('a time that was clicked with the mouse keeps the focus and does not hold the page', async () => {
  const view = await open();
  const chip = view.segments()[0].querySelector('.history-transcript-timestamp');
  chip.matches = () => false;
  chip.focus();
  chip.click();
  assert.deepEqual(view.current(), [0], 'also before Play');
  await view.press();
  view.play(60);
  assert.equal(view.scrolls.length, 1);
});

test('a citation wins: it is not pulled away, and following is off afterwards', async () => {
  const view = await open();
  await view.press();
  view.play(10);
  let centred = null;
  view.segments().forEach((segment, index) => { segment.scrollIntoView = () => { centred = index; }; });
  await view.page.openMeetingAtTimestamp('m1', 103);
  assert.deepEqual([centred, view.current(), view.scrolls, view.follow.hidden], [9, [9], [], false]);
  assert.equal(view.segments()[9].classList.contains('is-citation-highlight'), true);
  view.play(115);
  assert.deepEqual([view.scrolls, view.current()], [[], [10]]);
  assert.equal(view.segments()[9].classList.contains('is-citation-highlight'), true, 'the citation keeps its own mark');
});

test('in a narrow window nothing scrolls by itself, and "Follow playback" is there while the spoken segment is out of sight', async () => {
  const view = await openNarrow();
  assert.equal(view.follow.hidden, true);
  await view.press();
  view.play(10);
  view.sight(1);
  assert.equal(view.follow.hidden, true);
  view.play(60);
  view.sight(0);
  assert.equal(view.follow.hidden, false);
  view.play(70);
  assert.equal(view.follow.hidden, false, 'it does not blink from segment to segment');
  view.next.click();
  view.page.seekMeetingAudio(100);
  assert.deepEqual([view.current(), view.shown, view.scrolls], [[9], [], []]);
  view.sight(0);

  view.follow.focus();
  view.follow.click();
  assert.deepEqual(view.shown, [[9, 'smooth', 'center']]);
  assert.equal(view.document.activeElement, view.byId('history-transcript-tab-btn'));
  view.sight(1);
  assert.equal(view.follow.hidden, true);
  view.play(110);
  view.sight(0.1);
  assert.equal(view.follow.hidden, false, 'it comes back as soon as the spoken segment leaves again');
  view.sight(0.1, 300);
  assert.equal(view.follow.hidden, true, 'a long segment is in sight with a part of it');
  view.sight(0);
  Object.assign(view.audio, { paused: true, ended: true });
  view.audio.fire('ended');
  assert.deepEqual([view.follow.hidden, view.shown.length, view.scrolls.length], [true, 1, 0]);
});

test('in a narrow window the button opens the transcript, jumps with reduced motion, and shows a long segment from its start', async () => {
  const view = await openNarrow({ reducedMotion: true });
  await view.press();
  view.play(20);
  view.page.activateHistoryDetailTab('summary');
  view.sight(0);
  view.segments()[1].getBoundingClientRect = () => ({ top: 900, bottom: 1500, height: 600 });
  view.follow.click();
  assert.equal(view.run('activeHistoryDetailTab'), 'transcript');
  assert.deepEqual(view.shown, [[1, 'auto', 'start']]);
});

test('the marks of a transcript that is drawn again are watched again, and a wider window follows by itself', async () => {
  const view = await openNarrow();
  await view.press();
  view.play(60);
  view.sight(0);
  await view.page.refreshMeetingDetails('m1');
  view.sight(0);
  assert.equal(view.follow.hidden, false);
  view.widen(true);
  assert.equal(view.follow.hidden, true);
  view.widen(false);
  assert.equal(view.follow.hidden, false);
  await view.select('m2');
  assert.equal(view.follow.hidden, true);
});

test('a search hit and a citation mark the segment they start at, while the spoken mark and the speaker colours keep their own place', async () => {
  const ways = {
    'a search hit': (view, startSec) => view.page.createMeetingListItem({ ...view.stored[0], searchMeta: { bestPassage: { startSec, text: 'Part' } } }).querySelector('.meeting-item-jump-pill').click(),
    'a citation in Chat': (view, startSec) => view.page.handleChatCitationClick({ meetingId: 'm1', startSec }),
  };
  for (const [way, go] of Object.entries(ways)) {
    const view = await open();
    const cited = () => view.segments().flatMap((segment, index) => (segment.classList.contains('is-citation-highlight') ? [index] : []));
    const tones = () => view.segments().map((segment) => segment.querySelector('.history-transcript-speaker').className.match(/speaker-tone-\d/)[0]);
    const colours = tones();
    assert.deepEqual(colours.slice(0, 3), ['speaker-tone-1', 'speaker-tone-2', 'speaker-tone-1']);
    await view.press();
    view.play(12);
    go(view, 50);
    await settle();
    assert.deepEqual([cited(), view.current(), view.audio.currentTime], [[4], [4], 50], `${way}: the highlight and the sound are at one place`);
    view.play(53);
    assert.deepEqual([cited(), view.current()], [[4], [4]], way);
    view.play(61);
    assert.deepEqual([cited(), view.current(), view.played()], [[4], [5], [0, 1, 2, 3, 4]], `${way}: playing on moves only the spoken mark`);
    assert.deepEqual(tones(), colours, way);
    assert.equal(view.segments()[4].hasAttribute('aria-current'), false);
  }
});

test('of segments that start together a citation highlights the first, and the spoken mark stands on the last', async () => {
  const line = (start, end, speaker, text) => `**[00:${start} - 00:${end}]** **Speaker ${speaker}:**\n${text}\n`;
  const view = await open({ transcript: [line('05', '12', 2, 'Agreed?'), line('12', '12', 1, 'Yes.'), line('12', '20', 2, 'Then we go on.'), line('30', '35', 1, 'Fine.')].join('\n') });
  view.page.handleChatCitationClick({ meetingId: 'm1', startSec: 12 });
  await settle();
  const cited = () => view.segments().filter((segment) => segment.classList.contains('is-citation-highlight')).map((segment) => segment.querySelector('.history-transcript-text').textContent);
  assert.deepEqual([cited(), view.current(), view.played(), view.audio.currentTime], [['Yes.'], [2], [0, 1], 12]);
  await view.press();
  view.play(13);
  assert.deepEqual([cited(), view.current()], [['Yes.'], [2]]);
});

test('a citation highlights every line of its passage until the next one, and only its first line without an end', async () => {
  const view = await open();
  const cited = () => view.segments().flatMap((segment, index) => (segment.classList.contains('is-citation-highlight') ? [index] : []));
  const go = async (startSec, endSec) => {
    view.page.handleChatCitationClick({ meetingId: 'm1', startSec, endSec });
    await settle();
    return cited();
  };
  // Lines of ten seconds. The middle of a line decides, so the last one of 20 to 44 is the line at 30.
  assert.deepEqual(await go(20, 44), [1, 2]);
  assert.equal(view.audio.currentTime, 20);
  assert.deepEqual(await go(50, 75.5), [4, 5, 6], 'the earlier passage is gone');
  for (const endSec of [undefined, null, 20, 10]) assert.deepEqual(await go(20, endSec), [1], String(endSec));
});

test('a passage that ends where it starts highlights only its first line, also when another line starts and ends there', async () => {
  const line = (start, end, speaker, text) => `**[00:${start} - 00:${end}]** **Speaker ${speaker}:**\n${text}\n`;
  const view = await open({ transcript: [line('05', '12', 2, 'Agreed?'), line('12', '20', 1, 'Then we go on.'), line('12', '12', 2, 'Yes.'), line('30', '35', 1, 'Fine.')].join('\n') });
  const cited = () => view.segments().flatMap((segment, index) => (segment.classList.contains('is-citation-highlight') ? [index] : []));
  for (const [endSec, expected] of [[12, [1]], [20, [1, 2]]]) {
    view.page.handleChatCitationClick({ meetingId: 'm1', startSec: 12, endSec });
    await settle();
    assert.deepEqual(cited(), expected, String(endSec));
  }
});

test('of segments that start together a search hit highlights the one with the words that were found', async () => {
  const line = (start, end, speaker, text) => `**[00:${start} - 00:${end}]** **Speaker ${speaker}:**\n${text}\n`;
  const view = await open({ transcript: [line('05', '12', 2, 'Budget?'), line('12', '12', 1, 'Yes.'), line('12', '20', 2, 'Then the Budget is final.'), line('30', '35', 1, 'The budget.')].join('\n') });
  const cited = () => view.segments().flatMap((segment, index) => (segment.classList.contains('is-citation-highlight') ? [index] : []));
  for (const [parts, expected] of [
    [[{ text: 'Then the ', match: false }, { text: 'Budget', match: true }, { text: ' is ', match: false }, { text: 'final', match: true }], 2],
    [[{ text: 'Yes', match: true }], 1],
    [[{ text: 'gone', match: true }], 1],
    [undefined, 1],
  ]) {
    view.page.createMeetingListItem({ ...view.stored[0], searchMeta: { bestPassage: { startSec: 12, text: 'x', snippetParts: parts } } })
      .querySelector('.meeting-item-jump-pill').click();
    await settle();
    assert.deepEqual([cited(), view.audio.currentTime], [[expected], 12]);
  }
});

test('a voice sample marks nothing, scrolls nothing and does not turn following on', async () => {
  const view = await open();
  let preview = await view.sample();
  view.play(82);
  preview.click();
  view.audio.fire('seeked');
  assert.deepEqual([view.current(), view.follow.hidden], [[], true]);

  await view.press();
  view.play(25);
  view.box.fire('wheel', { deltaY: 40 });
  preview = await view.sample(90);
  view.play(92);
  assert.deepEqual([view.current(), view.follow.hidden], [[1], false], 'while it plays');
  preview.click();
  view.audio.fire('seeked');
  assert.deepEqual([view.current(), view.scrolls], [[1], []], 'and after it');
  view.next.click();
  assert.deepEqual([view.current(), view.audio.currentTime], [[2], 30], 'a step goes on from the recording');
});

/** A recording that is opened by a citation at 1:00, whose audio has not loaded yet, and the sample of a speaker. */
async function citedBeforeLoading() {
  const view = await open();
  view.audio.readyState = 0;
  view.audio.duration = NaN;
  await view.page.openMeetingAtTimestamp('m1', 60);
  const load = async () => { Object.assign(view.audio, { readyState: 1, duration: 600 }); view.audio.fire('loadedmetadata'); await settle(); };
  const cited = () => view.segments().findIndex((segment) => segment.classList.contains('is-citation-highlight'));
  const seconds = () => view.page.__getRecordingPlayback().seconds;
  return { ...view, load, cited, seconds };
}

test('a sample that is played before the audio has loaded does not cancel the jump to a citation', async () => {
  const view = await citedBeforeLoading();
  const preview = await view.sample(20);
  assert.equal(view.seconds(), 60, 'the recording is where the citation sent it');
  await view.load();
  assert.deepEqual([view.audio.currentTime, view.audio.paused, view.seconds()], [20, false, 60], 'the sample plays');
  preview.click();
  assert.deepEqual([view.audio.currentTime, view.audio.paused, view.cited(), view.current()], [60, true, 5, [5]]);
  await view.press();
  view.play(61);
  assert.deepEqual([view.audio.currentTime, view.current()], [61, [5]]);
});

test('the jump to a citation also survives samples that end before the audio has loaded', async () => {
  const ways = {
    'a second click': (view, preview) => preview.click(),
    'another sample': async (view) => { (await view.sample(40)).click(); },
    'an error, and "Try again"': (view) => {
      Object.assign(view.audio, { error: { code: 4, message: 'Format error' } });
      view.audio.fire('error');
      view.document.querySelector('.audio-player-section').querySelector('.cap-retry-btn').click();
    },
  };
  for (const [way, end] of Object.entries(ways)) {
    const view = await citedBeforeLoading();
    await end(view, await view.sample(20));
    view.audio.readyState = 0;
    await view.load();
    assert.deepEqual([view.audio.currentTime, view.audio.paused, view.current()], [60, true, [5]], way);
  }
});

test('what the person asks for after such a sample counts, and not the citation', async () => {
  const view = await citedBeforeLoading();
  await view.sample(20);
  view.page.seekMeetingAudio(100);
  await view.load();
  assert.deepEqual([view.audio.currentTime, view.current()], [100, [9]]);

  const other = await citedBeforeLoading();
  await other.sample(20);
  await other.select('m2');
  await other.load();
  assert.deepEqual([other.audio.currentTime, other.current()], [0, []]);
});

test('Play and Next go on from the recording after a sample', async () => {
  const view = await open({ transcript: timed(40) });
  await view.press();
  view.play(300);
  const preview = await view.sample(20);
  view.play(23);
  preview.click();
  view.audio.fire('seeked');
  view.scrolls.length = 0;
  await view.press();
  view.play(view.audio.currentTime + 1);
  assert.deepEqual([view.audio.currentTime, view.current(), view.scrolls], [301, [29], []]);
});

test('a sample that reaches the end of the file is not the end of the recording', async () => {
  // Chromium sends timeupdate, pause and ended. One of the first two already ends the sample.
  for (const endOfSample of [120, 200]) {
    const view = await open();
    await view.press();
    view.play(55);
    await view.press();
    await view.sample(endOfSample - 6);
    Object.assign(view.audio, { currentTime: 125 });
    Object.defineProperty(view.audio, 'ended', { configurable: true, get: () => view.audio.currentTime >= 125 });
    view.audio.fire('timeupdate');
    view.audio.paused = true;
    view.audio.fire('pause');
    view.audio.fire('ended');
    view.audio.fire('seeked');
    assert.deepEqual([view.audio.currentTime, view.current(), view.played().length], [55, [4], 4], `sample to ${endOfSample}`);
    view.next.click();
    assert.deepEqual(view.current(), [5]);
  }
});

test('the end of the recording clears the marks and leaves the page where it is', async () => {
  const view = await open();
  await view.press();
  view.play(120);
  const { length } = view.scrolls;
  Object.assign(view.audio, { paused: true, ended: true });
  view.audio.fire('ended');
  assert.deepEqual([view.current(), view.played(), view.scrolls.length, view.follow.hidden, view.audio.currentTime], [[], [], length, true, 0]);
});

test('the marks stay when the same transcript is drawn again, and go with another recording', async () => {
  const view = await open();
  await view.press();
  view.play(35);
  const [old] = view.segments();
  await view.page.refreshMeetingDetails('m1');
  await settle();
  view.layOut();
  assert.notEqual(view.segments()[0], old);
  assert.deepEqual([view.current(), view.played(), view.scrolls], [[2], [0, 1], []]);
  view.box.fire('wheel', { deltaY: 40 });
  await view.select('m2');
  assert.deepEqual([view.current(), view.played(), view.follow.hidden], [[], [], true]);
});

test('marks go when the player lets go of the file, and the steps work again after a failed delete', async () => {
  const view = await open();
  await view.press();
  view.play(35);
  view.page.setMeetingAudioSource(null);
  assert.deepEqual([view.current(), view.next.disabled], [[], true]);
  view.page.setMeetingAudioSource('m1.opus');
  assert.equal(view.next.disabled, false);
  view.next.click();
  assert.deepEqual(view.current(), [0]);
});

test('Next and Previous go from segment to segment and bring it into sight', async () => {
  const view = await open();
  assert.deepEqual([view.previous.disabled, view.next.disabled, view.previous.getAttribute('aria-disabled')], [false, false, 'true']);
  assert.deepEqual([view.previous.title, view.next.title], ['Previous segment (Alt+Up)', 'Next segment (Alt+Down)']);
  view.next.click();
  assert.deepEqual([view.current(), view.audio.currentTime, view.audio.paused], [[0], 10, true]);
  await view.press();
  view.play(33);
  view.previous.click();
  assert.equal(view.audio.currentTime, 30, 'more than two seconds in');
  view.previous.click();
  assert.equal(view.audio.currentTime, 20);
  view.box.fire('wheel', { deltaY: 40 });
  view.audio.currentTime = 95;
  view.play(95);
  view.next.click();
  assert.deepEqual([view.audio.currentTime, view.current(), view.scrolls.length, view.follow.hidden], [100, [9], 1, true]);
  view.play(121);
  assert.equal(view.next.getAttribute('aria-disabled'), 'true');
  view.next.click();
  assert.equal(view.audio.currentTime, 121);
});

test('steps pass through segments that start together, and a segment without a time is passed over', async () => {
  const view = await open({ transcript: '**[00:05 - 00:05]**\nOne.\n\n**[00:05 - 00:08]**\nTwo.\n\n**Mina:** No time.\n\n**[00:20 - 00:22]**\nThree.\n' });
  const steps = [];
  for (let step = 0; step < 3; step += 1) { view.next.click(); steps.push([view.current()[0], view.audio.currentTime]); }
  assert.deepEqual(steps, [[0, 5], [1, 5], [3, 20]]);
  view.previous.click();
  view.previous.click();
  assert.deepEqual(view.current(), [0]);
  await view.press();
  view.play(21);
  assert.deepEqual([view.current(), view.played()], [[3], [0, 1]], 'the one without a time is never called played');
});

test('a transcript without times has no marks, no steps and no "Follow playback"', async () => {
  const view = await open({ transcript: '**Speaker 1:** One.\n\n**Speaker 2:** Two.\n' });
  assert.deepEqual([view.previous.disabled, view.next.disabled], [true, true]);
  await view.press();
  view.play(5);
  view.box.fire('wheel', { deltaY: 40 });
  assert.equal(view.key('ArrowDown').defaultPrevented, false);
  assert.deepEqual([view.current(), view.follow.hidden, view.audio.currentTime], [[], true, 5]);
});

test('audio that cannot be played has no steps, and has them again when it plays', async () => {
  const view = await open();
  const steps = () => [view.previous.disabled, view.next.disabled];
  const fail = (error) => { view.audio.error = error; view.audio.fire('error'); };
  assert.deepEqual(steps(), [false, false]);
  fail({ code: 4, message: 'Format error' });
  assert.deepEqual(steps(), [true, true]);
  assert.equal(view.key('ArrowDown').defaultPrevented, false);
  await view.page.refreshMeetingDetails('m1');
  assert.deepEqual(steps(), [true, true], 'also after the transcript was drawn again');
  await view.select('m2');
  assert.deepEqual(steps(), [false, false]);
  fail({ code: 3, message: 'PIPELINE_ERROR_DECODE' });
  assert.deepEqual(steps(), [true, true], 'also when it broke off');
  view.audio.load();
  view.audio.fire('loadedmetadata');
  assert.deepEqual(steps(), [false, false]);
});

test('Alt+Up and Alt+Down step only in an open recording and outside of fields and dialogs', async () => {
  const view = await open();
  assert.equal(view.key('ArrowDown').defaultPrevented, true);
  assert.equal(view.audio.currentTime, 10);
  view.key('ArrowDown');
  view.key('ArrowUp');
  assert.equal(view.audio.currentTime, 10);
  const field = view.document.createElement('input');
  const ignored = {
    'in a field': () => view.key('ArrowDown', { target: field }),
    'with another key': () => view.key('ArrowDown', { ctrlKey: true }),
    'without Alt': () => view.key('ArrowDown', { altKey: false }),
    'after another handler': () => view.key('ArrowDown', { defaultPrevented: true }),
    'over a dialog': () => { const real = view.page.isKeyboardShortcutDialogOpen; view.page.isKeyboardShortcutDialogOpen = () => true; view.key('ArrowDown'); view.page.isKeyboardShortcutDialogOpen = real; },
    'on another tab': () => { const tab = view.document.querySelector('#history-tab'); tab.classList.remove('active'); view.key('ArrowDown'); tab.classList.add('active'); },
  };
  for (const [name, press] of Object.entries(ignored)) { press(); assert.equal(view.audio.currentTime, 10, name); }
  const slider = view.byId('cap-track');
  assert.equal(slider.fire('keydown', { key: 'ArrowUp', altKey: true }).defaultPrevented, false, 'the slider leaves Alt+Up alone');
  slider.fire('keydown', { key: 'ArrowUp', altKey: false });
  assert.equal(view.audio.currentTime, 15);
});

test('a window that comes back shows the right segment at once', async () => {
  const view = await open();
  await view.press();
  view.play(10);
  view.document.hidden = true;
  view.document.fire('visibilitychange');
  view.audio.currentTime = 90;
  view.document.hidden = false;
  view.document.fire('visibilitychange');
  assert.deepEqual([view.current(), view.scrolls.length], [[8], 1]);
});
