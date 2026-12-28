'use strict';

/**
 * How long a recording can still run and still be saved, from the free space and the real formats.
 *
 * Stop needs space of its own while the whole raw capture is still there: every source once more as
 * 48 kHz stereo float, the mix as 48 kHz stereo PCM, and the Opus file. The formats are those of the
 * recorders and of the finalizer in backend/audio.
 */

const OUTPUT_RATE = 48000;
const FLOAT_BYTES = 4;
const INT16_BYTES = 2;
const OPUS_BYTES_PER_SECOND = 128000 / 8;
/** Per second of each source, during Stop. */
const NORMALIZED_BYTES_PER_SECOND = OUTPUT_RATE * 2 * FLOAT_BYTES;
/** Per second of the recording, during Stop. */
const MIX_BYTES_PER_SECOND = OUTPUT_RATE * 2 * INT16_BYTES;
const SAVED_BYTES_PER_SECOND = MIX_BYTES_PER_SECOND + OPUS_BYTES_PER_SECOND;

const CRITICAL_SECONDS = 10 * 60;
const WARNING_SECONDS = 60 * 60;
/** A told level holds up to here, so that space that wavers around a limit is not told again and again. */
const CRITICAL_HELD_SECONDS = 15 * 60;
const WARNING_HELD_SECONDS = 75 * 60;
/** Linux records no more. Windows has no limit, so this holds there only for a device that nothing is known of. */
const MOST_CHANNELS = 8;

const isAmount = (value) => typeof value === 'number' && Number.isFinite(value) && value >= 0;

/**
 * Whole seconds, or null when anything is not known.
 * @param {number} availableBytes
 * @param {Array<{ bytesPerSecond: number, writtenBytes: number, ended?: boolean }>} tracks one per
 *   source: what it writes, what it has written, and whether it was lost while the recording goes on.
 */
function computeSecondsLeft({ availableBytes, tracks }) {
  if (!isAmount(availableBytes) || !Array.isArray(tracks) || tracks.every((track) => track.ended)) return null;
  if (!tracks.every((track) => isAmount(track.bytesPerSecond) && track.bytesPerSecond > 0 && isAmount(track.writtenBytes))) {
    return null;
  }

  const lengths = tracks.map((track) => track.writtenBytes / track.bytesPerSecond);
  const recorded = Math.max(...lengths);
  let owed = recorded * SAVED_BYTES_PER_SECOND;
  let perSecond = SAVED_BYTES_PER_SECOND;
  tracks.forEach((track, index) => {
    if (track.ended) {
      owed += lengths[index] * NORMALIZED_BYTES_PER_SECOND;
      return;
    }
    // A source that is behind the other one is filled up with silence later.
    owed += (recorded - lengths[index]) * track.bytesPerSecond + recorded * NORMALIZED_BYTES_PER_SECOND;
    perSecond += track.bytesPerSecond + NORMALIZED_BYTES_PER_SECOND;
  });
  return Math.max(0, Math.floor((availableBytes - owed) / perSecond));
}

/**
 * How much must be freed until a recording that could not be saved can be, or null when that is
 * nothing or not known.
 * @param {number} availableBytes
 * @param {number[]} sourceSeconds the length of each source that goes into the file
 * @param {number} reusedBytes the half-finished files that the next try overwrites
 * @param {number} standInBytes the size of the whole mix, when it was made but not saved: there was space for the
 *   Opus file and still none was made, so the next try needs space for the WAV that stands in for it
 */
function computeBytesToFree({ availableBytes, sourceSeconds, reusedBytes, standInBytes = 0 }) {
  if (!isAmount(availableBytes) || !isAmount(reusedBytes)) return null;
  if (!Array.isArray(sourceSeconds) || !sourceSeconds.every(isAmount)) return null;
  const needed = sourceSeconds.reduce((sum, seconds) => sum + seconds * NORMALIZED_BYTES_PER_SECOND, 0)
    + Math.max(0, ...sourceSeconds) * SAVED_BYTES_PER_SECOND;
  const missing = Math.ceil(needed - availableBytes - reusedBytes);
  if (missing > 0) return missing;
  return isAmount(standInBytes) && standInBytes > availableBytes ? Math.ceil(standInBytes - availableBytes) : null;
}

function levelOfSecondsLeft(secondsLeft) {
  if (!isAmount(secondsLeft)) return null;
  if (secondsLeft < CRITICAL_SECONDS) return 'critical';
  return secondsLeft < WARNING_SECONDS ? 'warning' : null;
}

/** What is left of a level that was told, now that this much time is left. A time that is not known lowers nothing. */
function heldLevel(level, secondsLeft) {
  if (!level || !isAmount(secondsLeft)) return level;
  if (level === 'critical' && secondsLeft <= CRITICAL_HELD_SECONDS) return level;
  return secondsLeft <= WARNING_HELD_SECONDS ? 'warning' : null;
}

/** What this platform's recorder writes each second for a device, or for one that nothing is known of. */
function sourceBytesPerSecond(platform, source, device) {
  const channels = device?.channels > 0 ? device.channels : MOST_CHANNELS;
  if (platform === 'darwin') {
    return OUTPUT_RATE * FLOAT_BYTES * (source === 'mic' ? Math.min(channels, 2) : 2);
  }
  if (platform === 'linux') {
    return OUTPUT_RATE * FLOAT_BYTES * Math.min(channels, MOST_CHANNELS);
  }
  const rate = device?.sample_rate > 0 ? device.sample_rate : OUTPUT_RATE;
  return (source === 'mic' ? Math.max(rate, OUTPUT_RATE) : rate) * INT16_BYTES * channels;
}

/** The most that any of these devices would write. Without a device, the most that is expected at all. */
function largestBytesPerSecond(platform, source, devices) {
  const candidates = Array.isArray(devices) && devices.length > 0 ? devices : [null];
  return Math.max(...candidates.map((device) => sourceBytesPerSecond(platform, source, device)));
}

/** The formats that a recorder said at its start, or null when it did not say them. */
function readTrackRates(value) {
  const rates = Object.entries(value && typeof value === 'object' ? value : {});
  const isUsable = rates.length > 0
    && rates.every(([source, rate]) => (source === 'mic' || source === 'desktop') && isAmount(rate) && rate > 0);
  return isUsable ? Object.fromEntries(rates) : null;
}

module.exports = {
  CRITICAL_SECONDS,
  MIX_BYTES_PER_SECOND,
  NORMALIZED_BYTES_PER_SECOND,
  SAVED_BYTES_PER_SECOND,
  WARNING_SECONDS,
  computeBytesToFree,
  computeSecondsLeft,
  heldLevel,
  largestBytesPerSecond,
  levelOfSecondsLeft,
  readTrackRates,
};
