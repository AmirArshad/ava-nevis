'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  NORMALIZED_BYTES_PER_SECOND,
  SAVED_BYTES_PER_SECOND,
  computeBytesToFree,
  computeSecondsLeft,
  largestBytesPerSecond,
  heldLevel,
  levelOfSecondsLeft,
  readTrackRates,
} = require('../../src/main-process/recording-space-helpers');

const MAC_MONO = 192000;
const MAC_STEREO = 384000;
const HOUR = 3600;

const track = (bytesPerSecond, seconds = 0, extra = {}) => ({ bytesPerSecond, writtenBytes: bytesPerSecond * seconds, ...extra });
/** What a whole recording of this length needs, from its first second to the finished save. */
const wholeRecording = (rates, seconds) => seconds
  * (rates.reduce((sum, rate) => sum + rate + NORMALIZED_BYTES_PER_SECOND, 0) + SAVED_BYTES_PER_SECOND);

test('the figures of Stop are those of the finalizer: 48 kHz stereo float per source, and PCM and Opus once', () => {
  assert.equal(NORMALIZED_BYTES_PER_SECOND, 384000);
  assert.equal(SAVED_BYTES_PER_SECOND, 208000);
  // The macOS example: about 2.1 GB an hour while recording, and about 3.5 GB more during Stop.
  assert.equal(HOUR * (MAC_MONO + MAC_STEREO), 2_073_600_000);
  assert.equal(HOUR * (2 * NORMALIZED_BYTES_PER_SECOND + SAVED_BYTES_PER_SECOND), 3_513_600_000);
});

test('the space for the whole of an hour gives an hour, for every platform and mode', () => {
  const formats = {
    'macOS, both, mono microphone': [MAC_MONO, MAC_STEREO],
    'macOS, both, stereo microphone': [MAC_STEREO, MAC_STEREO],
    'macOS, microphone only': [MAC_MONO],
    'macOS, desktop only': [MAC_STEREO],
    'Windows, both': [192000, 192000],
    'Windows, eight desktop channels at 96 kHz': [192000, 1536000],
    'Linux, both': [MAC_MONO, MAC_STEREO],
  };
  for (const [name, rates] of Object.entries(formats)) {
    const tracks = rates.map((rate) => track(rate));
    const need = wholeRecording(rates, HOUR);
    assert.equal(computeSecondsLeft({ availableBytes: need, tracks }), HOUR, name);
    assert.equal(computeSecondsLeft({ availableBytes: need - 1, tracks }), HOUR - 1, `${name}, rounded down`);
  }
});

test('nothing free is no time, and never less than none', () => {
  assert.equal(computeSecondsLeft({ availableBytes: 0, tracks: [track(MAC_MONO)] }), 0);
  assert.equal(computeSecondsLeft({ availableBytes: 1000, tracks: [track(MAC_MONO, 5 * HOUR)] }), 0);
});

test('a running recording first pays what Stop needs for the hours that it already has', () => {
  for (const hours of [1, 3, 12]) {
    const rates = [MAC_MONO, MAC_STEREO];
    const recorded = hours * HOUR;
    const raw = recorded * (MAC_MONO + MAC_STEREO);
    // The disk that is just large enough for one hour more: what is written is gone from the free space.
    const availableBytes = wholeRecording(rates, recorded + HOUR) - raw;
    assert.equal(computeSecondsLeft({ availableBytes, tracks: rates.map((rate) => track(rate, recorded)) }), HOUR);
  }
});

test('a source that is behind is still filled up with silence, so its missing part is taken off', () => {
  const rates = [192000, 192000];
  const availableBytes = wholeRecording(rates, 2 * HOUR) - HOUR * 192000;
  assert.equal(computeSecondsLeft({ availableBytes, tracks: [track(192000, HOUR), track(192000, 0)] }), HOUR);
});

test('a source that was lost writes no more, but Stop still needs space for what it has', () => {
  const tracks = [track(MAC_MONO, HOUR), track(MAC_STEREO, HOUR / 2, { ended: true })];
  const stop = HOUR * (NORMALIZED_BYTES_PER_SECOND + SAVED_BYTES_PER_SECOND) + (HOUR / 2) * NORMALIZED_BYTES_PER_SECOND;
  const availableBytes = stop + 100 * (MAC_MONO + NORMALIZED_BYTES_PER_SECOND + SAVED_BYTES_PER_SECOND);
  assert.equal(computeSecondsLeft({ availableBytes, tracks }), 100);
  // Lost before its first sound, it needs nothing.
  const microphoneOnly = computeSecondsLeft({ availableBytes, tracks: [track(MAC_MONO, HOUR)] });
  assert.equal(computeSecondsLeft({
    availableBytes, tracks: [track(MAC_MONO, HOUR), track(MAC_STEREO, 0, { ended: true })],
  }), microphoneOnly);
});

test('not known is not little: no form of it becomes a time or a level', () => {
  const tracks = [track(MAC_MONO)];
  for (const availableBytes of [-1, NaN, Infinity, null, undefined, '', '5000000', {}]) {
    assert.equal(computeSecondsLeft({ availableBytes, tracks }), null, `free: ${String(availableBytes)}`);
  }
  const unknownTracks = {
    'no tracks': null,
    'an empty list': [],
    'only a lost source': [track(MAC_MONO, 1, { ended: true })],
    'no format': [{ writtenBytes: 0 }],
    'a format of 0': [track(0)],
    'a format that is no number': [{ bytesPerSecond: NaN, writtenBytes: 0 }],
    'no length': [{ bytesPerSecond: MAC_MONO }],
    'one of two without a format': [track(MAC_MONO), { bytesPerSecond: undefined, writtenBytes: 0 }],
  };
  for (const [name, unknown] of Object.entries(unknownTracks)) {
    assert.equal(computeSecondsLeft({ availableBytes: 1000, tracks: unknown }), null, name);
  }
  for (const secondsLeft of [null, undefined, NaN, -1, Infinity]) {
    assert.equal(levelOfSecondsLeft(secondsLeft), null, `time: ${String(secondsLeft)}`);
  }
});

test('the levels are time: critical below ten minutes, warning below an hour', () => {
  assert.deepEqual(
    [0, 599, 600, 3599, 3600, 1e9].map(levelOfSecondsLeft),
    ['critical', 'critical', 'warning', 'warning', null, null],
  );
});

test('a told level holds until the time left is clearly above its limit', () => {
  assert.deepEqual([601, 900].map((seconds) => heldLevel('critical', seconds)), ['critical', 'critical']);
  assert.deepEqual([901, 3601, 4500].map((seconds) => heldLevel('critical', seconds)), ['warning', 'warning', 'warning']);
  assert.deepEqual([0, 3601, 4500].map((seconds) => heldLevel('warning', seconds)), ['warning', 'warning', 'warning']);
  for (const level of ['critical', 'warning']) {
    assert.equal(heldLevel(level, 4501), null);
    assert.equal(heldLevel(level, null), level, 'a time that is not known lowers nothing');
  }
  for (const seconds of [0, 5000, null]) assert.equal(heldLevel(null, seconds), null);
});

test('each platform is counted with what its recorder writes', () => {
  const rate = (platform, source, channels, sample_rate) => (
    largestBytesPerSecond(platform, source, [{ channels, sample_rate }])
  );
  // macOS: 48 kHz float, one or two microphone channels, desktop audio always stereo.
  assert.equal(rate('darwin', 'mic', 1, 16000), MAC_MONO);
  assert.equal(rate('darwin', 'mic', 6, 96000), MAC_STEREO);
  assert.equal(rate('darwin', 'desktop', 1, 44100), MAC_STEREO);
  // Linux: 48 kHz float, up to eight channels.
  assert.equal(rate('linux', 'mic', 1, 16000), 192000);
  assert.equal(rate('linux', 'desktop', 2, 44100), 384000);
  assert.equal(rate('linux', 'desktop', 12, 48000), 8 * 192000);
  // Windows: 16 bit in the format of the device. Only a microphone below 48 kHz is opened at 48 kHz.
  assert.equal(rate('win32', 'mic', 1, 16000), 96000);
  assert.equal(rate('win32', 'mic', 2, 96000), 384000);
  assert.equal(rate('win32', 'desktop', 2, 44100), 176400);
  assert.equal(rate('win32', 'desktop', 8, 48000), 768000);
});

test('among several devices the largest format counts, and without one the largest that is expected', () => {
  const devices = [{ channels: 1, sample_rate: 48000 }, { channels: 2, sample_rate: 192000 }, { channels: 2, sample_rate: 48000 }];
  assert.equal(largestBytesPerSecond('win32', 'mic', devices), 768000);
  for (const unknown of [null, undefined, []]) {
    assert.equal(largestBytesPerSecond('win32', 'desktop', unknown), 768000);
    assert.equal(largestBytesPerSecond('linux', 'desktop', unknown), 1536000);
    assert.equal(largestBytesPerSecond('darwin', 'mic', unknown), MAC_STEREO);
  }
  assert.equal(largestBytesPerSecond('win32', 'mic', [{ id: 3 }]), 768000, 'a device without its format');
});

test('the formats of a recorder are taken as a whole or not at all', () => {
  assert.deepEqual(readTrackRates({ mic: 96000, desktop: 192000 }), { mic: 96000, desktop: 192000 });
  assert.deepEqual(readTrackRates({ desktop: 192000 }), { desktop: 192000 });
  for (const value of [undefined, null, {}, [], 'mic', 5, { mic: 0 }, { mic: '96000' }, { mic: 96000, desktop: null }, { camera: 5 }]) {
    assert.equal(readTrackRates(value), null, JSON.stringify(value));
  }
});

test('the space to free is what the next save needs beyond the free space and the files it overwrites', () => {
  const free = (known) => computeBytesToFree({ availableBytes: 0, sourceSeconds: [10, 10], reusedBytes: 0, ...known });
  assert.equal(free(), 10 * (2 * 384000 + 208000));
  assert.equal(free({ sourceSeconds: [10] }), 10 * (384000 + 208000));
  // A source that was lost early only needs its own length.
  assert.equal(free({ sourceSeconds: [10, 4] }), 14 * 384000 + 10 * 208000);
  assert.equal(free({ availableBytes: 1000, reusedBytes: 500 }), 9760000 - 1500);
  assert.equal(free({ sourceSeconds: [1 / 3], availableBytes: 197000 }), 334, 'whole bytes, rounded up');
});

test('there is no space to free when there is enough, and none is named when any part is not known', () => {
  const free = (known) => computeBytesToFree({ availableBytes: 0, sourceSeconds: [10, 10], reusedBytes: 0, ...known });
  for (const known of [
    { availableBytes: 9760000 }, { availableBytes: 9759000, reusedBytes: 1000 }, { availableBytes: 1e15 },
    { sourceSeconds: [0, 0] }, { sourceSeconds: [] },
    { availableBytes: -1 }, { availableBytes: NaN }, { availableBytes: Infinity }, { availableBytes: undefined }, { availableBytes: null }, { availableBytes: '0' },
    { sourceSeconds: undefined }, { sourceSeconds: [10, NaN] }, { sourceSeconds: [10, null] }, { sourceSeconds: [10, -1] },
    { reusedBytes: null }, { reusedBytes: undefined }, { reusedBytes: NaN }, { reusedBytes: -1 },
  ]) {
    assert.equal(free(known), null, JSON.stringify(known));
  }
});
