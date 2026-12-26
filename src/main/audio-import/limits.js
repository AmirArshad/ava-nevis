'use strict';

/** What an imported file may claim and use, and every sentence that says which limit was hit. */
const IMPORT_LIMITS = Object.freeze({
  minSampleRate: 1000,
  maxSampleRate: 384000,
  maxSeconds: 7 * 24 * 60 * 60,
  // More than 7 days of 7.1 sound take. Only a broken conversion gets here.
  maxOutputBytes: 50e9,
  // Left for the library file and the note that are written after the conversion.
  keepFreeBytes: 1e6,
  // Counted in ticks, so that a computer that was asleep has not used up the time.
  stallTickMs: 5000,
  stallTicks: 60,
});

/** Rounded up, in the decimal units that the rest of the app shows. */
function formatSpace(bytes) {
  return bytes > 999e6 ? `${Math.ceil(bytes / 1e8) / 10} GB` : `${Math.max(1, Math.ceil(bytes / 1e6))} MB`;
}

function refusal(code, message) {
  return Object.assign(new Error(message), { code, refusal: true });
}

const refusals = {
  sampleRate: () => refusal('IMPORT_SAMPLE_RATE', 'This file’s sample rate must be 1,000 to 384,000 Hz. Choose another file.'),
  tooLong: () => refusal('IMPORT_TOO_LONG', 'This file is longer than 7 days and can’t be imported. Choose a shorter file.'),
  tooLarge: () => refusal('IMPORT_TOO_LARGE', 'Can’t import this file. It would take more than 50 GB when converted. Choose another file.'),
  noSpace: ({ needed, free }) => refusal('IMPORT_NO_SPACE',
    `This import needs ${needed > free ? `about ${formatSpace(needed)}` : `more than ${formatSpace(free)}`} free. Free up disk space, then try again.`),
  noAudioTrack: () => refusal('IMPORT_NO_AUDIO_TRACK', 'This file has no audio track. Choose another file.'),
  sourceChanged: () => refusal('IMPORT_SOURCE_CHANGED', 'The file changed during the import. Wait until it is complete, then try again.'),
  stalled: () => refusal('IMPORT_STALLED', 'Import stopped after 5 minutes with no progress. Try again.'),
};

module.exports = { IMPORT_LIMITS, refusals };
