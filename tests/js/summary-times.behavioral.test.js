'use strict';

/** The times in a summary that play their moment, over the page's own scripts. */

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadRendererPage, settle } = require('./renderer-page-helpers');

const HEADER = '# Audio Transcript\n\n**File:** a.opus\n**Date:** 2026-12-14 15:15:02\n**Duration:** 1:10:00\n**Language:** English\n\n---\n\n## Transcript\n\n';
const transcriptAt = (...times) => HEADER + times.map((time) => `**[${time} - 01:09:00]** **Speaker 1:**\nWords.\n`).join('\n');
const SUMMARY = '# Summary\n\nThey meet at 05:10.\n\n## Decisions\n\n- Plant the hedge. (Owner: **Anna**; Timestamp: 05:10)\n- Buy soil. (Timestamps: 05:10, 06:00, 01:02:03)\n- See [the plan (05:10)](https://example.com) and `(05:10)`';

async function open({ transcript = transcriptAt('00:00', '05:10', '05:10', '01:02:03'), summary = SUMMARY, ...fields } = {}) {
  const stored = ['m1', 'm2'].map((id) => ({
    id, title: id, date: '2026-12-14T12:00:00.000Z', duration: '1:10:00', audioPath: `${id}.opus`, transcriptionStatus: 'completed',
    transcript, summary, transcriptionResult: { attemptId: id }, ai: { diarization: { status: 'ready', speakerNames: {} } }, ...fields,
  }));
  const copied = [];
  const view = loadRendererPage({
    electronAPI: { getMeeting: async (id) => ({ ...stored.find((meeting) => meeting.id === id) }), buildFileUrl: (path) => `file:///${path}` },
    globals: {
      getSelection: () => ({ isCollapsed: true }), Event: class { constructor(type) { this.type = type; } },
      navigator: { platform: 'Linux x86_64', userAgent: '', clipboard: { writeText: async (text) => { copied.push(text); } } },
    },
  });
  const { page, byId, document } = view;
  document.dispatchEvent = () => true;
  const audio = byId('audio-player');
  Object.defineProperty(audio, 'src', { get: () => audio.getAttribute('src') || '', set: (value) => audio.setAttribute('src', value) });
  const empty = () => ({ paused: true, ended: false, error: null, currentTime: 0, duration: 4200, readyState: 1, playbackRate: 1 });
  let plays = 0;
  Object.assign(audio, empty(), {
    defaultPlaybackRate: 1,
    load() { Object.assign(audio, empty()); },
    async play() {
      plays += 1;
      if (audio.error) throw Object.assign(new Error('no source'), { name: 'NotSupportedError' });
      Object.assign(audio, { paused: false, ended: false });
      audio.fire('play');
    },
    pause() { if (!audio.paused) { audio.paused = true; audio.fire('pause'); } },
  });
  view.set({ meetings: stored.map(({ transcript: _, summary: __, ...meeting }) => meeting) });
  page.setupCustomAudioPlayer();
  const select = async (id) => { await page.selectMeeting(id); await settle(); };
  await select('m1');
  page.activateHistoryDetailTab('summary');
  const box = byId('meeting-summary');
  return {
    ...view, audio, box, stored, select, copied,
    times: () => box.querySelectorAll('.summary-time'),
    names: () => box.querySelectorAll('.summary-time').map((time) => time.textContent),
    plays: () => plays,
    tab: () => view.run('activeHistoryDetailTab'),
  };
}

test('only the times of the summary that start a line of the transcript are buttons, and the text stays as it was', async () => {
  const view = await open();
  assert.deepEqual(view.names(), ['05:10', '05:10', '01:02:03']);
  const [time] = view.times();
  assert.deepEqual([time.tagName, time.type, time.getAttribute('aria-label'), time.title], ['BUTTON', 'button', 'Play from 05:10', 'Play from 05:10']);
  assert.deepEqual(view.box.querySelectorAll('li').map((item) => item.textContent), [
    'Plant the hedge. (Owner: Anna; Timestamp: 05:10)', 'Buy soil. (Timestamps: 05:10, 06:00, 01:02:03)', 'See the plan (05:10) and (05:10)',
  ]);
  assert.equal(view.box.dataset.markdown, SUMMARY);
  view.page.copyMeetingSummary();
  assert.deepEqual(view.copied, [SUMMARY]);
});

test('a click plays the moment, and the person stays on the summary', async () => {
  const view = await open();
  const time = view.times()[2];
  time.focus();
  time.click();
  await settle();
  assert.deepEqual([view.audio.currentTime, view.audio.paused, view.tab()], [3723, false, 'summary']);
  assert.equal(view.document.activeElement, time);
  assert.equal(view.byId('meeting-transcript').querySelectorAll('.history-transcript-segment')[3].getAttribute('aria-current'), 'true');
  view.times()[0].click();
  await settle();
  assert.deepEqual([view.audio.currentTime, view.audio.paused, view.plays()], [310, false, 1], 'what plays already goes on from there');
});

test('a summary of an older transcript offers only the times that the present one still has', async () => {
  const view = await open({ transcript: transcriptAt('00:00', '05:11', '01:02:03'), summaryStale: true });
  assert.deepEqual(view.names(), ['01:02:03']);
});

test('without sound, without a transcript or without times every time is plain text', async () => {
  for (const fields of [{ audioPath: '' }, { transcript: '' }, { transcript: '**Speaker 1:** Words.' }]) {
    const view = await open(fields);
    assert.deepEqual(view.names(), [], JSON.stringify(fields));
    assert.ok(view.box.textContent.includes('05:10'));
  }
});

test('a sound file that is missing says so at the player', async () => {
  const view = await open();
  Object.assign(view.audio, { readyState: 0, error: { code: 4, message: 'missing' } });
  view.audio.fire('error');
  view.times()[0].focus();
  view.times()[0].click();
  await settle();
  assert.equal(view.audio.paused, true);
  assert.ok(view.document.querySelector('.audio-player-section').querySelector('.cap-message').textContent);
  assert.deepEqual([view.document.activeElement === view.times()[0], view.tab()], [true, 'summary']);
});

test('another recording that is opened while the sound still loads is not moved', async () => {
  const view = await open();
  view.audio.readyState = 0;
  view.times()[0].click();
  await view.select('m2');
  view.audio.fire('loadedmetadata');
  assert.deepEqual([view.audio.currentTime, view.audio.paused], [0, true]);
});

test('a summary that is drawn again keeps the focus on its time, and a new one gives it to the tab', async () => {
  const view = await open();
  view.times()[1].focus();
  await view.page.refreshMeetingDetails('m1');
  await settle();
  assert.equal(view.document.activeElement, view.times()[1]);
  view.stored[0].summary = '- Something else. (Timestamp: 00:00)';
  await view.page.refreshMeetingDetails('m1');
  await settle();
  assert.deepEqual(view.names(), ['00:00']);
  assert.equal(view.document.activeElement, view.byId('history-summary-tab-btn'));
  view.times()[0].click();
  assert.equal(view.audio.currentTime, 0);
});
