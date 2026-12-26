'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { PLAYBACK_SPEEDS, describePlaybackFailure, formatClock, formatSpokenPosition } = require('../../src/renderer/audio-player-helpers');

test('the clock shows hours from one hour on', () => {
  const shown = [[0, '0:00'], [5.9, '0:05'], [725, '12:05'], [3599.99, '59:59'], [3600, '1:00:00'], [3723, '1:02:03'], [36000, '10:00:00'], [NaN, '0:00'], [Infinity, '0:00'], [-3, '0:00'], [undefined, '0:00']];
  for (const [seconds, text] of shown) assert.equal(formatClock(seconds), text, String(seconds));
});

test('the position is spoken in hours, minutes and seconds, without the parts that are zero', () => {
  const spoken = [
    [725, 3720, '12 minutes 5 seconds of 1 hour 2 minutes'],
    [3661, 7322, '1 hour 1 minute 1 second of 2 hours 2 minutes 2 seconds'],
    [0, 60, '0 seconds of 1 minute'],
    [59.9, 3600, '59 seconds of 1 hour'],
    [0, NaN, '0 seconds'],
    [0, 0, '0 seconds'],
    [61, Infinity, '1 minute 1 second'],
  ];
  for (const [position, length, text] of spoken) assert.equal(formatSpokenPosition(position, length), text);
});

test('the speeds run from 0.75 to 2', () => {
  assert.deepEqual(PLAYBACK_SPEEDS, [{ value: 0.75, label: '0.75×' }, { value: 1, label: '1×' }, { value: 1.25, label: '1.25×' }, { value: 1.5, label: '1.5×' }, { value: 2, label: '2×' }]);
});

const FAILED = 'The audio could not be played.';
const UNSUPPORTED = Object.assign(new Error('The element has no supported sources.'), { name: 'NotSupportedError' });
const shown = (failure) => { const found = describePlaybackFailure({ hasAudio: true, ...failure }); return found && [found.message, found.canRetry]; };

test('a file that did not open is not called missing, because the browser reports a locked or empty file alike', () => {
  const mediaError = { code: 4, message: 'MEDIA_ELEMENT_ERROR: Format error' };
  const expected = [`${FAILED} The file could not be opened. It may be missing, empty or open in another program.`, false];
  assert.deepEqual(shown({ mediaError }), expected);
  assert.deepEqual(shown({ mediaError, playError: UNSUPPORTED }), expected, 'the element knows more than play()');
  assert.deepEqual(shown({ mediaError: { code: 4 } }), expected);
  assert.equal(describePlaybackFailure({ hasAudio: true, mediaError }).details, 'MEDIA_ELEMENT_ERROR: Format error');
});

test('a file that opened and is no audio says so, and playback that broke off says so', () => {
  assert.deepEqual(shown({ mediaError: { code: 4, message: 'PipelineStatus::DEMUXER_ERROR_COULD_NOT_OPEN: FFmpegDemuxer: open context failed' } }), [`${FAILED} The file cannot be read as audio.`, false]);
  for (const code of [2, 3]) assert.deepEqual(shown({ mediaError: { code, message: '' } }), ['Playback stopped unexpectedly.', false]);
});

test('a play that was refused can be tried again, and one that was called off is no failure', () => {
  assert.deepEqual(shown({ playError: Object.assign(new Error('no device'), { name: 'NotAllowedError' }) }), [`${FAILED} Try again.`, true]);
  assert.deepEqual(shown({ hasAudio: false }), [`${FAILED} This recording has no audio.`, true]);
  assert.equal(shown({ playError: Object.assign(new Error('interrupted by a new load request'), { name: 'AbortError' }) }), null);
  assert.equal(shown({ mediaError: { code: 1, message: '' } }), null);
  assert.equal(shown({}), null);
});
