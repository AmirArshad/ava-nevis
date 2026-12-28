'use strict';

/** The player of the open recording, over the page's own scripts and a stand-in audio element. */

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadRendererPage, settle } = require('./renderer-page-helpers');

const FAILED = 'The audio could not be played.';
const NO_FILE = { code: 4, message: 'MEDIA_ELEMENT_ERROR: Format error' };

function player() {
  const frames = [];
  const view = loadRendererPage({
    electronAPI: { buildFileUrl: (path) => `file:///${path}` },
    globals: { requestAnimationFrame: (run) => frames.push(run), cancelAnimationFrame() { frames.length = 0; } },
  });
  const audio = view.byId('audio-player');
  Object.defineProperty(audio, 'src', { get: () => audio.getAttribute('src') || '', set: (value) => audio.setAttribute('src', value) });
  const empty = () => ({ paused: true, ended: false, error: null, currentTime: 0, duration: NaN, readyState: 0, playbackRate: audio.defaultPlaybackRate });
  Object.assign(audio, {
    defaultPlaybackRate: 1,
    /** What play() does next: start, or fail with this. */
    refuse: null,
    load() { Object.assign(audio, empty()); },
    async play() {
      if (audio.refuse) throw audio.refuse;
      audio.paused = false;
      audio.fire('play');
      audio.fire('playing');
    },
    pause() { if (!audio.paused) { audio.paused = true; audio.fire('pause'); } },
    ready(duration = 3723) { Object.assign(audio, { duration, readyState: 1 }); audio.fire('loadedmetadata'); },
    fail(error) { audio.error = error; audio.fire('error'); },
    at(seconds) { audio.currentTime = seconds; audio.fire('timeupdate'); },
  }, empty());
  view.byId('cap-volume').value = '1';
  view.page.setupCustomAudioPlayer();
  const button = view.byId('cap-play-btn');
  const track = view.byId('cap-track');
  const controls = view.byId('custom-audio-player');
  controls.append(button, track, view.byId('cap-duration'));
  const speed = controls.querySelector('.cap-speed');
  const open = (path = 'a.opus', duration = 3723) => { view.page.setMeetingAudioSource(path); if (duration) audio.ready(duration); };
  return {
    ...view, audio, button, track, controls, speed, open,
    press: async () => { button.click(); await settle(); },
    name: () => button.getAttribute('aria-label'),
    line: () => view.document.querySelector('.audio-player-section').querySelector('.cap-message').textContent,
    spoken: () => ['aria-valuenow', 'aria-valuemax', 'aria-valuetext'].map((name) => track.getAttribute(name)),
    choose(value) { speed.value = String(value); speed.fire('change'); },
    frame: () => frames.splice(0).forEach((run) => run()),
    playback: () => ({ ...view.page.__getRecordingPlayback() }),
    /** A voice sample of ten seconds from 0:20 on, with its button. */
    sample(prefix = 'history-speaker', startSec = 20) {
      const { row } = view.page.buildSpeakerRow(prefix, { speaker: 'Speaker 1', excerpt: '', startSec, endSec: startSec + 10 }, {}, audio, undefined);
      return row.querySelector('.speaker-preview');
    },
  };
}

test('the button is named after what it does', async () => {
  const view = player();
  view.open();
  assert.equal(view.name(), 'Play');
  await view.press();
  assert.equal(view.name(), 'Pause');
  await view.press();
  assert.equal(view.name(), 'Play');
  await view.press();
  view.audio.at(3723);
  Object.assign(view.audio, { paused: true, ended: true });
  view.audio.fire('ended');
  assert.deepEqual([view.name(), view.audio.currentTime], ['Play', 0]);
  await view.press();
  view.open('b.opus');
  assert.equal(view.name(), 'Play');
});

test('the times show hours and the position is spoken as time', () => {
  const view = player();
  view.open('a.opus', 3720);
  view.audio.currentTime = 725;
  view.audio.fire('seeked');
  assert.deepEqual([view.byId('cap-current').textContent, view.byId('cap-duration').textContent], ['12:05', '1:02:00']);
  assert.deepEqual(view.spoken(), ['725', '3720', '12 minutes 5 seconds of 1 hour 2 minutes']);
  assert.match(view.byId('cap-track-fill').style.width, /^19\.4/);
  view.audio.currentTime = 3600;
  view.audio.fire('seeked');
  assert.equal(view.byId('cap-current').textContent, '1:00:00');
  view.open('b.opus', 0);
  assert.deepEqual(view.spoken(), ['0', '0', '0 seconds'], 'a length that is not known yet');
  view.audio.ready(60);
  assert.deepEqual(view.spoken(), ['0', '60', '0 seconds of 1 minute']);
});

test('every key of the slider moves the sound and says where it is', () => {
  const view = player();
  view.open('a.opus', 100);
  const steps = [['ArrowRight', '5 seconds'], ['ArrowUp', '10 seconds'], ['ArrowLeft', '5 seconds'], ['PageUp', '35 seconds'], ['PageDown', '5 seconds'], ['ArrowDown', '0 seconds'], ['End', '1 minute 40 seconds'], ['Home', '0 seconds']];
  for (const [key, spoken] of steps) {
    assert.equal(view.track.fire('keydown', { key }).defaultPrevented, true);
    assert.equal(view.track.getAttribute('aria-valuetext'), `${spoken} of 1 minute 40 seconds`, key);
  }
});

test('while it plays, a slider that has the focus is read out every ten seconds and not every second', async () => {
  const view = player();
  view.open();
  await view.press();
  const at = (seconds) => { view.audio.currentTime = seconds; view.frame(); return view.track.getAttribute('aria-valuenow'); };
  assert.deepEqual([at(1), at(2)], ['1', '2']);
  view.track.focus();
  assert.deepEqual([at(3), at(11), at(12), at(13)], ['2', '2', '12', '12']);
  assert.equal(view.byId('cap-current').textContent, '0:13');
  await view.press();
  assert.equal(view.track.getAttribute('aria-valuenow'), '13', 'paused');
});

test('a file that does not open gives a sentence in place of the controls, for that recording only', () => {
  const view = player();
  view.open('a.opus', 0);
  view.button.focus();
  view.audio.fail(NO_FILE);
  assert.equal(view.line(), `${FAILED} The file could not be opened. It may be missing, empty or open in another program.`);
  assert.equal(view.controls.hidden, true);
  assert.equal(view.document.activeElement.textContent, 'Try again', 'the keyboard is not lost with the button');
  view.open('b.opus');
  assert.deepEqual([view.line(), view.controls.hidden], ['', false]);
});

test('"Try again" loads the same file again, as often as needed', () => {
  const view = player();
  const retry = () => view.document.querySelector('.audio-player-section').querySelector('.cap-retry-btn');
  view.open('a.opus', 0);
  assert.equal(retry().hidden, true);
  for (let attempt = 0; attempt < 2; attempt += 1) {
    view.audio.fail(NO_FILE);
    assert.deepEqual([retry().hidden, retry().textContent, view.controls.hidden], [false, 'Try again', true]);
    retry().focus();
    retry().click();
    assert.deepEqual([view.audio.error, view.audio.src, view.line(), view.controls.hidden, retry().hidden], [null, 'file:///a.opus', '', false, true]);
    assert.equal(view.document.activeElement, view.button);
  }
  view.audio.ready();
  assert.deepEqual([view.byId('cap-duration').textContent, view.audio.paused, view.line()], ['1:02:03', true, '']);
  view.audio.fail(NO_FILE);
  view.open('b.opus');
  assert.equal(retry().hidden, true);
});

test('after "Try again" the recording is where it was, or where the person wanted to go meanwhile', async () => {
  const view = player();
  const retry = () => view.document.querySelector('.audio-player-section').querySelector('.cap-retry-btn');
  const moves = [];
  view.open();
  await view.press();
  view.audio.at(1800);
  view.page.__transcriptFollow.moved = (seconds) => moves.push(seconds);
  view.audio.fail({ code: 2, message: 'PIPELINE_ERROR_READ' });
  retry().click();
  view.audio.fail(NO_FILE);
  retry().click();
  assert.equal(view.audio.currentTime, 0);
  view.audio.ready();
  assert.deepEqual([view.audio.currentTime, view.audio.paused, moves], [1800, true, []]);

  // A citation opens a recording whose file is held by another program.
  view.open('b.opus', 0);
  view.audio.fail(NO_FILE);
  view.page.seekMeetingAudio(600);
  retry().click();
  view.audio.ready();
  assert.deepEqual([view.audio.currentTime, moves], [600, [600]]);
});

test('samples can be played again once the audio loads', () => {
  const view = player();
  view.open();
  const drawnBefore = view.sample();
  view.audio.fail(NO_FILE);
  const drawnAfter = view.sample();
  for (const sample of [drawnBefore, drawnAfter]) assert.deepEqual([sample.disabled, sample.title], [true, 'Recording audio isn’t available']);
  view.audio.load();
  view.audio.ready();
  for (const sample of [drawnBefore, drawnAfter]) assert.deepEqual([sample.disabled, sample.title], [false, 'Play a sample at 00:20']);
});

test('an error while it plays stops the clock and shows its sentence', async () => {
  const view = player();
  view.open();
  await view.press();
  view.audio.fail({ code: 3, message: 'PIPELINE_ERROR_DECODE' });
  assert.deepEqual([view.line(), view.controls.hidden, view.name(), view.playback().playing], ['Playback stopped unexpectedly.', true, 'Play', false]);
  view.audio.currentTime = 9;
  view.frame();
  assert.equal(view.byId('cap-current').textContent, '0:00');
});

test('a refused play gives a sentence and keeps the button, and the next success clears it', async () => {
  const view = player();
  view.open();
  view.audio.refuse = Object.assign(new Error('no output'), { name: 'NotAllowedError' });
  await view.press();
  assert.deepEqual([view.line(), view.controls.hidden, view.name()], [`${FAILED} Try again.`, false, 'Play']);
  view.audio.refuse = null;
  await view.press();
  assert.deepEqual([view.line(), view.name()], ['', 'Pause']);
});

test('a play that fails after another recording was opened says nothing there', async () => {
  const view = player();
  view.open('a.opus');
  view.audio.refuse = new Error('late');
  view.button.click();
  view.open('b.opus');
  await settle();
  assert.equal(view.line(), '');
});

test('no audio, an audio that is let go and a load that is called off are no failures', async () => {
  const view = player();
  for (const leave of [() => view.page.setMeetingAudioSource(null), () => view.page.setMeetingAudioSource(undefined)]) {
    view.open();
    leave();
    view.audio.fire('abort');
    view.audio.fail(NO_FILE);
    assert.deepEqual([view.line(), view.controls.hidden], ['', false]);
  }
  view.open();
  view.audio.fail({ code: 1, message: '' });
  view.audio.refuse = Object.assign(new Error('interrupted'), { name: 'AbortError' });
  await view.press();
  assert.equal(view.line(), '');
  view.open(null, 0);
  await view.press();
  assert.equal(view.line(), `${FAILED} This recording has no audio.`, 'Play answers');
});

test('the volume bar is filled up to the volume, as it has no handle to show it', () => {
  const view = player();
  const volume = view.byId('cap-volume');
  assert.equal(volume.style['--cap-volume'], '100%');
  volume.value = '0.35';
  volume.fire('input');
  assert.deepEqual([view.audio.volume, volume.style['--cap-volume']], [0.35, '35%']);
});

test('the speed is chosen by name and holds for the next recording', async () => {
  const view = player();
  view.open();
  assert.equal(view.speed.getAttribute('aria-label'), 'Playback speed');
  assert.deepEqual(view.speed.children.map((option) => [option.value, option.textContent]), [['0.75', '0.75×'], ['1', '1×'], ['1.25', '1.25×'], ['1.5', '1.5×'], ['2', '2×']]);
  assert.equal(view.speed.value, '1');
  await view.press();
  view.choose(1.5);
  assert.deepEqual([view.audio.playbackRate, view.audio.paused], [1.5, false]);
  view.open('b.opus');
  assert.deepEqual([view.audio.playbackRate, view.speed.value], [1.5, '1.5']);
});

test('a voice sample plays at 1 and gives the chosen speed back, however it ends', async () => {
  const ways = {
    'its end': (view) => view.audio.at(30),
    'a second click': (view, sample) => sample.click(),
    'the button of the player': (view) => view.press(),
    'the end of the file': (view) => { Object.assign(view.audio, { paused: true, ended: true }); view.audio.fire('ended'); },
    'a jump from the transcript': (view) => view.page.seekMeetingAudio(5),
    'another recording': (view) => view.open('b.opus'),
    'no recording': (view) => view.page.setMeetingAudioSource(null),
    'an error': (view) => view.audio.fail({ code: 3, message: '' }),
    'the speaker question or the names being closed': (view) => view.run('stopSpeakerPreview')(),
  };
  for (const [way, leave] of Object.entries(ways)) {
    for (const prefix of ['history-speaker', 'summary-speaker']) {
      const view = player();
      view.open();
      view.choose(2);
      const sample = view.sample(prefix);
      sample.click();
      await settle();
      assert.deepEqual([view.audio.playbackRate, view.audio.currentTime, view.audio.paused], [1, 20, false], way);
      assert.equal(view.playback().playing, false, 'a sample is not the recording');
      await leave(view, sample);
      assert.deepEqual([view.audio.playbackRate, view.speed.value, view.run('stopSpeakerPreview')], [2, '2', null], way);
    }
  }
});

test('after a voice sample the recording is where it was, paused, however the sample ends', async () => {
  const ways = {
    'its end': (view) => view.audio.at(30),
    'a second click': (view, sample) => sample.click(),
    'the button of the player': (view) => view.press(),
    'an error': (view) => view.audio.fail({ code: 3, message: '' }),
    'the speaker question or the names being closed': (view) => view.run('stopSpeakerPreview')(),
  };
  for (const [way, leave] of Object.entries(ways)) {
    for (const wasPlaying of [false, true]) {
      const view = player();
      view.open();
      await view.press();
      view.audio.at(1800);
      if (!wasPlaying) await view.press();
      const moves = [];
      view.page.__transcriptFollow.moved = (seconds) => moves.push(seconds);
      const sample = view.sample();
      sample.click();
      await settle();
      view.audio.at(25);
      assert.deepEqual(view.playback(), { playing: false, seconds: 1800 }, `${way}: while it plays`);
      await leave(view, sample);
      view.audio.fire('seeked');
      assert.deepEqual(view.playback(), { playing: false, seconds: 1800 }, way);
      assert.deepEqual([view.audio.currentTime, view.audio.paused, view.byId('cap-current').textContent, moves], [1800, true, '30:00', []], way);
    }
  }
});

test('a second sample, and one that never began, leave the place of the recording alone', async () => {
  const view = player();
  view.open();
  view.page.seekMeetingAudio(1800);
  view.sample().click();
  await settle();
  view.audio.at(25);
  view.sample('history-speaker', 50).click();
  await settle();
  assert.deepEqual([view.audio.currentTime, view.playback().seconds], [50, 1800]);
  view.audio.at(60);
  assert.equal(view.audio.currentTime, 1800);
  view.audio.refuse = new Error('no output');
  view.sample().click();
  await settle();
  assert.deepEqual([view.audio.currentTime, view.run('stopSpeakerPreview')], [1800, null]);
});

test('a sample that waits for the file does not start behind Recently Deleted, and keeps the place and the speed', async () => {
  const view = player();
  view.open('a.opus', 0);
  view.choose(1.5);
  view.page.seekMeetingAudio(1800);
  view.sample().click();
  let shown = true;
  view.page.isRecordingViewShown = () => shown;
  const pane = { moveBefore() {} };
  view.run('recordingView').panes = { history: pane, record: pane };
  view.page.placeRecordingView('record');
  assert.notEqual(view.run('stopSpeakerPreview'), null, 'a page that shows the recording leaves it');
  shown = false;
  view.page.placeRecordingView('history');
  assert.equal(view.run('stopSpeakerPreview'), null);
  let plays = 0;
  view.audio.play = async () => { plays += 1; };
  view.audio.ready();
  await settle();
  assert.deepEqual([plays, view.audio.paused, view.audio.currentTime, view.audio.playbackRate], [0, true, 1800, 1.5]);
});

test('a seek during a sample ends it and counts from the place of the recording', async () => {
  const seeks = {
    'an arrow on the slider': [(view) => view.track.fire('keydown', { key: 'ArrowRight' }), 1805],
    'the end key': [(view) => view.track.fire('keydown', { key: 'End' }), 3723],
    'a click on the slider': [(view) => { view.track.getBoundingClientRect = () => ({ left: 0, width: 100 }); view.track.fire('mousedown', { clientX: 50 }); }, 1861.5],
    'a click on a time': [(view) => view.page.seekMeetingAudio(600), 600],
  };
  for (const [name, [seek, expected]] of Object.entries(seeks)) {
    const view = player();
    view.open();
    view.page.seekMeetingAudio(1800);
    view.sample().click();
    await settle();
    const moves = [];
    view.page.__transcriptFollow.moved = (seconds) => moves.push(seconds);
    seek(view);
    assert.deepEqual([view.audio.currentTime, view.audio.paused, view.run('stopSpeakerPreview'), moves], [expected, true, null, [expected]], name);
  }
});

test('a player that waits to be put back after a failed delete keeps its place through a sample, and stays paused', async () => {
  const view = player();
  view.open('a.opus', 0);
  let started = 0;
  view.page.seekMeetingAudio(1800, { afterSeek: () => { started += 1; } });
  view.sample().click();
  view.audio.ready();
  await settle();
  view.audio.at(30);
  assert.deepEqual([view.audio.currentTime, view.audio.paused, started], [1800, true, 0]);
});

test('another recording that is opened during a sample starts at its own beginning', async () => {
  const view = player();
  view.open();
  view.page.seekMeetingAudio(1800);
  view.sample().click();
  await settle();
  view.open('b.opus');
  assert.deepEqual([view.audio.currentTime, view.playback()], [0, { playing: false, seconds: 0 }]);
});

test('one sample after another stays at 1, and a speed chosen meanwhile waits for its end', async () => {
  const view = player();
  view.open();
  view.choose(1.25);
  view.sample().click();
  await settle();
  view.sample('history-speaker', 50).click();
  await settle();
  assert.deepEqual([view.audio.playbackRate, view.audio.currentTime], [1, 50]);
  view.choose(0.75);
  assert.equal(view.audio.playbackRate, 1);
  view.audio.at(60);
  assert.equal(view.audio.playbackRate, 0.75);
});

test('Play while a sample still waits for the file starts the recording and not the sample', async () => {
  const view = player();
  view.open('a.opus', 0);
  view.choose(2);
  view.sample().click();
  await view.press();
  view.audio.ready();
  await settle();
  assert.deepEqual([view.audio.playbackRate, view.audio.currentTime, view.playback().playing], [2, 0, true]);
});

test('the page can ask whether the recording plays, and where', async () => {
  const view = player();
  view.open();
  assert.deepEqual(view.playback(), { playing: false, seconds: 0 });
  await view.press();
  view.audio.at(12.5);
  assert.deepEqual(view.playback(), { playing: true, seconds: 12.5 });
});
