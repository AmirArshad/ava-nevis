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
  sampleRate: () => refusal('IMPORT_SAMPLE_RATE', 'This file’s sample rate is outside 1,000 to 384,000 Hz, so it cannot be imported.'),
  tooLong: () => refusal('IMPORT_TOO_LONG', 'This file is longer than 7 days and cannot be imported.'),
  tooLarge: () => refusal('IMPORT_TOO_LARGE', 'This file would take more than 50 GB after the conversion and cannot be imported.'),
  noSpace: ({ needed, free }) => refusal('IMPORT_NO_SPACE',
    `This import needs ${needed > free ? `about ${formatSpace(needed)}` : `more than ${formatSpace(free)}`} of free disk space, so free up space and try again.`),
  stalled: () => refusal('IMPORT_STALLED', 'The conversion was stopped because it made no progress for 5 minutes.'),
};

module.exports = { IMPORT_LIMITS, refusals };
