'use strict';

/** What the import window says about a file, its audio tracks, the amount done and a failure. */

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  describeImportFailure,
  getImportAnnouncement,
  getImportDescription,
  getImportKind,
  getImportPercent,
  getImportTracksNotice,
  splitImportFileName,
} = require('../../src/renderer/audio-import-helpers');

const AUDIO = 'AvaNevis saves a copy in Library and transcribes it on this computer. Your original file stays untouched.';
const VIDEO = 'Only the audio is saved in Library and transcribed on this computer. Your video stays where it is, unchanged.';
const GENERAL = 'Couldn’t import this file. Try again.';
const HOSTILE_COUNTS = [undefined, null, 0, 1, -3, 2.5, '3', NaN, Infinity, {}];

test('only the word video makes a video', () => {
  assert.deepEqual(['video', 'audio', undefined, 'Video', 7].map(getImportKind), ['video', 'audio', 'audio', 'audio', 'audio']);
});

test('the line under the file name is for the kind of file, and counts two or more audio tracks', () => {
  assert.equal(getImportDescription('audio'), AUDIO);
  assert.equal(getImportDescription('video'), VIDEO);
  assert.equal(getImportDescription('video', 3), 'This video has 3 audio tracks. Only the first will be imported.');
  assert.equal(getImportDescription('audio', 2), 'This file has 2 audio tracks. Only the first will be imported.');
  for (const count of HOSTILE_COUNTS) assert.equal(getImportDescription('video', count), VIDEO, String(count));
});

test('the result counts the tracks in two sentences, and says nothing about one track', () => {
  assert.deepEqual(getImportTracksNotice('video', 3), ['This video has 3 audio tracks.', 'Only the first was imported.']);
  assert.deepEqual(getImportTracksNotice('audio', 2), ['This file has 2 audio tracks.', 'Only the first was imported.']);
  for (const count of HOSTILE_COUNTS) assert.equal(getImportTracksNotice('video', count), null, String(count));
});

test('a failure becomes the sentence of the window and the button that can help', () => {
  const invalidVideo = 'AvaNevis couldn’t read the audio in this video. Choose another file, or export a new copy of the video.';
  const invalidAudio = 'AvaNevis couldn’t read the audio in this file. Choose another file.';
  const disk = 'Not enough free disk space to save this recording. Free up space, then try again.';
  const decoder = 'The audio reader couldn’t start. Get AvaNevis again from where you installed it. Do not uninstall it first, because that can delete your recordings. Then try again.';
  const setup = 'Check transcription setup in Settings > Transcription, then import again.';
  const changed = 'The file changed during import. Wait for recording or downloading to finish, then try again.';
  const unsupported = 'AvaNevis can’t read this file type. Choose an audio or video file.';
  for (const [failure, kind, sentence, button] of [
    [{ code: 'IMPORT_NO_AUDIO_TRACK', error: 'x' }, 'video', 'This video has no audio track. Choose a video with audio.', 'choose'],
    [{ code: 'IMPORT_NO_AUDIO_TRACK', error: 'x' }, 'audio', 'This file has no audio track. Choose another file.', 'choose'],
    [{ code: 'IMPORT_SOURCE_CHANGED', error: 'x' }, 'video', changed, 'retry'],
    [{ code: 'IMPORT_UNSUPPORTED_TYPE', error: 'x' }, 'audio', unsupported, 'choose'],
    [{ code: 'IMPORT_INVALID_AUDIO', error: 'x' }, 'video', invalidVideo, 'choose'],
    [{ code: 'IMPORT_INVALID_AUDIO', error: 'x' }, 'audio', invalidAudio, 'choose'],
    [{ code: 'IMPORT_INVALID_AUDIO', audioTracks: 1 }, 'audio', invalidAudio, 'choose'],
    [{ code: 'IMPORT_INVALID_AUDIO', audioTracks: 3 }, 'video', 'AvaNevis couldn’t read the audio in this video. Only the first of 3 audio tracks was tried. Choose another file, or export a new copy of the video.', 'choose'],
    [{ code: 'IMPORT_INVALID_AUDIO', audioTracks: 2 }, 'audio', 'AvaNevis couldn’t read the audio in this file. Only the first of 2 audio tracks was tried. Choose another file.', 'choose'],
    [{ code: 'IMPORT_INVALID_TAG', error: 'bad tag' }, 'video', 'That recording tag isn’t valid. Choose another tag, then try again.', 'retry'],
    [{ code: 'IMPORT_FAILED', error: 'Could not import this file.' }, 'video', GENERAL, 'retry'],
    [{ code: 'ENOSPC', error: 'x' }, 'video', disk, 'retry'],
    [new Error('ENOSPC: no space left on device'), 'audio', disk, 'retry'],
    [{ code: 'IMPORT_DECODER_UNAVAILABLE', error: 'x' }, 'video', decoder, 'retry'],
    [{ code: 'IMPORT_SETUP_REQUIRED', error: 'Set up first.' }, 'video', 'Set up first.', 'none'],
    [{ code: 'IMPORT_SETUP_REQUIRED' }, 'audio', setup, 'none'],
    [{ code: 'IMPORT_SAMPLE_RATE', error: 'Rate 1,000.' }, 'video', 'Rate 1,000.', 'choose'],
    [{ code: 'IMPORT_TOO_LONG', error: 'Long.' }, 'video', 'Long.', 'choose'],
    [{ code: 'IMPORT_TOO_LARGE', error: 'Large.' }, 'audio', 'Large.', 'choose'],
    [{ code: 'IMPORT_NO_SPACE', error: 'Needs 2 GB.' }, 'video', 'Needs 2 GB.', 'retry'],
    [{ code: 'IMPORT_STALLED', error: 'Stopped.' }, 'audio', 'Stopped.', 'retry'],
    [{ code: 'IMPORT_BUSY', error: 'x' }, 'video', 'An import is already in progress. Wait for it to finish, then try again.', 'retry'],
    [{ code: 'IMPORT_CANCELLED', error: 'x' }, 'video', 'Import cancelled.', 'retry'],
  ]) {
    assert.deepEqual(describeImportFailure(failure, kind), { sentence, button, details: '' }, `${failure.code || failure.message} ${kind}`);
  }
});

test('an unknown failure gets the general sentence, and its raw text only as details without the home folder', () => {
  const raw = 'ENOENT: no such file or directory, open \'C:\\Users\\Sample Person\\Videos\\holiday.mp4\'';
  const clean = 'ENOENT: no such file or directory, open \'~\\Videos\\holiday.mp4\'';
  for (const [failure, details] of [
    [{ success: false, error: 'Odd.' }, 'Odd.'],
    [{ success: false, code: 'IMPORT_SOMETHING_NEW', error: 'Odd.' }, 'Odd.'],
    [new Error(`Error invoking remote method 'start-import-audio': Error: ${raw}`), clean],
    [{ success: false, error: raw }, clean],
    [{ success: false }, ''],
    [undefined, ''],
  ]) {
    assert.deepEqual(describeImportFailure(failure, 'video'), { sentence: GENERAL, button: 'retry', details }, details);
  }
});

test('a limit without the text of main, or a code that came as a thrown text, shows no raw text in the sentence', () => {
  const thrown = new Error('Error invoking remote method \'start-import-audio\': Error: IMPORT_TOO_LONG');
  assert.deepEqual(describeImportFailure(thrown, 'audio'), { sentence: GENERAL, button: 'choose', details: 'IMPORT_TOO_LONG' });
  assert.deepEqual(describeImportFailure({ code: 'IMPORT_STALLED' }, 'audio'), { sentence: GENERAL, button: 'retry', details: '' });
});

test('the amount done comes from the two numbers, never goes down and stays under 100', () => {
  const steps = [
    [{}, null],
    [{ doneSeconds: 0, totalSeconds: 200 }, 0],
    [{ doneSeconds: 50, totalSeconds: 200 }, 25],
    [{ doneSeconds: 40, totalSeconds: 200 }, 25],
    [{ doneSeconds: 199.9, totalSeconds: 200 }, 99],
    [{ doneSeconds: 900, totalSeconds: 200 }, 99],
    [{ doneSeconds: 10, totalSeconds: 4000 }, 99],
  ];
  let shown = null;
  for (const [progress, percent] of steps) {
    shown = getImportPercent(progress, shown);
    assert.equal(shown, percent, JSON.stringify(progress));
  }
});

test('numbers that say nothing leave what is shown', () => {
  for (const progress of [
    undefined, null, {}, { doneSeconds: 5 }, { totalSeconds: 100 },
    { doneSeconds: 5, totalSeconds: 0 }, { doneSeconds: 5, totalSeconds: -100 }, { doneSeconds: -5, totalSeconds: 100 },
    { doneSeconds: NaN, totalSeconds: 100 }, { doneSeconds: 5, totalSeconds: Infinity }, { doneSeconds: Infinity, totalSeconds: 100 },
    { doneSeconds: '5', totalSeconds: '100' },
  ]) {
    assert.equal(getImportPercent(progress, null), null, JSON.stringify(progress));
    assert.equal(getImportPercent(progress, 40), 40, JSON.stringify(progress));
  }
});

test('a screen reader hears the amount done only when it passes 25, 50 and 75', () => {
  const heard = [];
  let shown = null;
  for (let percent = 0; percent <= 99; percent += 1) {
    const phrase = getImportAnnouncement(shown, percent);
    if (phrase) heard.push([percent, phrase]);
    shown = percent;
  }
  assert.deepEqual(heard, [[25, '25 percent'], [50, '50 percent'], [75, '75 percent']]);
  assert.equal(getImportAnnouncement(null, 80), '75 percent', 'one phrase for a jump over several');
  assert.equal(getImportAnnouncement(30, 49), '');
  assert.equal(getImportAnnouncement(75, 75), '');
});

test('a long file name is cut before its end, so the time stamp and the ending stay', () => {
  for (const [name, head, tail] of [
    ['talk.mp3', 'talk.mp3', ''],
    ['', '', ''],
    ['ScreenRecording_2026-12-26_140312.MOV', 'ScreenRecording_2026-12-2', '6_140312.MOV'],
    ['Screen Recording 2026-12-26 at 14.03.12.mov', 'Screen Recording 2026-12-26 at ', '14.03.12.mov'],
    ['quarterly.planning.session.v2.final.mkv', 'quarterly.planning.session.', 'v2.final.mkv'],
    ['QuarterlyPlanningSessionWithoutAnEnding', 'QuarterlyPlanningSessionWit', 'houtAnEnding'],
    ['notes.an-ending-that-is-far-too-long-to-keep', 'notes.an-ending-that-is-far-too-', 'long-to-keep'],
    [`.${'h'.repeat(30)}`, `.${'h'.repeat(18)}`, 'h'.repeat(12)],
  ]) {
    assert.deepEqual(splitImportFileName(name), { head, tail }, name);
    assert.equal(head + tail, name);
  }
});

test('the cut never splits a character, and a right-to-left name keeps its ending whole', () => {
  const faces = `${'a'.repeat(20)}${'👨‍👩‍👧'.repeat(10)}.mp4`;
  assert.deepEqual(splitImportFileName(faces), { head: `${'a'.repeat(20)}👨‍👩‍👧👨‍👩‍👧`, tail: `${'👨‍👩‍👧'.repeat(8)}.mp4` });
  assert.deepEqual(splitImportFileName('ضبط جلسه برنامه ریزی فصل بعد ۱۴۰۳.mp4'), { head: 'ضبط جلسه برنامه ریزی فصل بعد ۱۴۰۳', tail: '.mp4' });
  assert.deepEqual(splitImportFileName('הקלטה של פגישת התכנון הרבעונית'), { head: 'הקלטה של פגישת התכנון הרבעונית', tail: '' });
});
