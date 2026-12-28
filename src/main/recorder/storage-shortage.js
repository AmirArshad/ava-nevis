'use strict';

/**
 * Tells whether a recording could not be saved because storage is full, how much to free, and
 * whether its audio is still whole. It reads the capture that a closed recorder left behind.
 *
 * What is not known is neither full nor safe: the failure then says what it says without this.
 */

const { MIX_BYTES_PER_SECOND, computeBytesToFree } = require('../../main-process/recording-space-helpers');

/** A volume that does not answer must not hold back the message that the recording failed. */
const LIMIT_MS = 2000;
// These follow backend/audio: capture_manifest.py, capture_desktop_mix.py and streaming_post_processor.py.
/** A capture in another state is discarded or already saved, so no next try needs space for it. */
const STATES_TO_SAVE = new Set(['recording', 'finalizing', 'error']);
const PROFILES = new Set(['windows-v1', 'macos-v1', 'linux-v1']);
const SAMPLE_BYTES = { '<i2': 2, '<f4': 4 };
const SEGMENT_NAME = /^(?!.*\.\.)[A-Za-z0-9._-]+\.pcm\.part$/;
/** The next try writes these anew. The desktop file is only written when that audio goes into the mix. */
const MIX = 'final.pcm.tmp';
const HALF_FINISHED = [MIX, 'normalized_mic.f32.part'];
const HALF_FINISHED_DESKTOP = 'normalized_desktop.f32.part';

const isCount = (value) => Number.isInteger(value) && value >= 0;

function isTrack(track) {
  return isCount(track?.committedFrames)
    && isCount(track.sampleRate) && track.sampleRate > 0
    && isCount(track.channels) && track.channels > 0
    && Object.hasOwn(SAMPLE_BYTES, track.dtype)
    && Array.isArray(track.segments)
    && track.segments.every((name) => typeof name === 'string' && SEGMENT_NAME.test(name));
}

/** All tracks of a capture that a next try can save, and those that go into its file. Else null. */
function readTracks(manifest) {
  const { schemaVersion, state, processingProfile, tracks, includeDesktop, primaryTrack = 'mic' } = manifest || {};
  if (schemaVersion !== 1 || !STATES_TO_SAVE.has(state) || !PROFILES.has(processingProfile)) return null;
  const { mic, desktop } = tracks || {};
  const all = Object.values(tracks || {});
  const primary = primaryTrack === 'mic' ? mic : desktop;
  if (!primary || !['mic', 'desktop'].includes(primaryTrack) || !all.every(isTrack)) return null;
  if (primaryTrack === 'desktop') return includeDesktop || all.length > 1 ? null : { all, saved: [desktop] };
  const hasDesktop = desktop?.committedFrames > 0 && includeDesktop !== false;
  return { all, saved: hasDesktop ? [mic, desktop] : [mic] };
}

function createStorageShortage({ fs, path, readDisk }) {
  async function sumSizes(captureDir, names) {
    const sizes = await Promise.all(names.map(async (name) => (await fs.promises.stat(path.join(captureDir, name))).size));
    return sizes.reduce((sum, size) => sum + size, 0);
  }

  async function sizeIfThere(captureDir, name) {
    try {
      return await sumSizes(captureDir, [name]);
    } catch (error) {
      if (error?.code === 'ENOENT') return 0;
      throw error;
    }
  }

  /** Whether the files still have all the audio that the manifest promises. */
  async function holdsCommittedAudio(captureDir, tracks) {
    try {
      const sizes = await Promise.all(tracks.map((track) => sumSizes(captureDir, track.segments)));
      return tracks.every((track, index) => (
        sizes[index] >= track.committedFrames * track.channels * SAMPLE_BYTES[track.dtype]
      ));
    } catch (_) {
      return false;
    }
  }

  async function measure(captureDir) {
    const { availableBytes, isLate } = await readDisk() || {};
    // A late answer is from before the recording ended, so it does not say what is free now.
    if (!(availableBytes >= 0) || isLate) return {};
    const tracks = readTracks(JSON.parse(await fs.promises.readFile(path.join(captureDir, 'manifest.json'), 'utf8')));
    if (!tracks) return {};
    const overwritten = tracks.saved.length > 1 ? [...HALF_FINISHED, HALF_FINISHED_DESKTOP] : HALF_FINISHED;
    const sizes = await Promise.all(overwritten.map((name) => sizeIfThere(captureDir, name)));
    const sourceSeconds = tracks.saved.map((track) => track.committedFrames / track.sampleRate);
    // The mix is as long as the main source, or longer. Resampling can leave out a little.
    const isMixWhole = sizes[0] > 0 && sizes[0] >= sourceSeconds[0] * MIX_BYTES_PER_SECOND * 0.99;
    const bytesToFree = computeBytesToFree({
      availableBytes,
      sourceSeconds,
      reusedBytes: sizes.reduce((sum, size) => sum + size, 0),
      standInBytes: isMixWhole ? sizes[0] : 0,
    });
    if (bytesToFree === null) return {};
    return { storageFull: true, audioSafe: await holdsCommittedAudio(captureDir, tracks.all), bytesToFree };
  }

  /** `{ storageFull, audioSafe, bytesToFree }` for a shortage that is calculated, and otherwise nothing. */
  async function findStorageShortage(captureDir) {
    let timer;
    try {
      return await Promise.race([
        measure(captureDir),
        new Promise((resolve) => { timer = setTimeout(() => resolve({}), LIMIT_MS); }),
      ]);
    } catch (_) {
      return {}; // Not known.
    } finally {
      clearTimeout(timer);
    }
  }

  /** Adds the shortage to the answer of a Stop that saved nothing. Every other answer stays as it is. */
  function addStorageShortage(answer, captureDir) {
    if (answer.success !== false || answer.audioPath) return answer;
    return findStorageShortage(captureDir).then((shortage) => ({ ...answer, ...shortage }));
  }

  return { addStorageShortage, findStorageShortage };
}

/** The shortage that an answer carries, for a message that is sent in its place. */
function getStorageShortage(answer) {
  if (answer?.storageFull !== true) return {};
  const { storageFull, audioSafe, bytesToFree } = answer;
  return { storageFull, audioSafe, bytesToFree };
}

module.exports = { createStorageShortage, getStorageShortage };
