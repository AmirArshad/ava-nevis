'use strict';

// What a user-data export says about itself: recordings that are not in it, damaged files, files that vanished.

const MIN_RECORDER_TEMP_BYTES = 44; // A WAV header. Same limit as backend/meetings/scan_import.py.
const NAMES_IN_MESSAGE = 5;
// An entry that is being deleted for good. Same rule as `is_removing_name` in backend/meetings/recently_deleted_io.py.
const BEING_REMOVED_RE = /^\..+\.removing(?:\.\d+)?$/;

function twoDigits(value) {
  return String(value).padStart(2, '0');
}

/** The name History gives a recording: recorder file names hold UTC, `meeting_` names local time. */
function recordingLabel(stem) {
  const utc = /^recording_(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})(?:-\d{3}Z)?$/.exec(stem);
  if (utc) {
    const date = new Date(`${utc[1]}T${utc[2]}:${utc[3]}:${utc[4]}Z`);
    if (Number.isFinite(date.getTime())) {
      return `Recording ${date.getFullYear()}-${twoDigits(date.getMonth() + 1)}-${twoDigits(date.getDate())} `
        + `${twoDigits(date.getHours())}:${twoDigits(date.getMinutes())}`;
    }
  }
  const local = /^meeting_(\d{4})(\d{2})(\d{2})_(\d{2})(\d{2})\d{2}(?:_\d+)?$/.exec(stem);
  return local ? `Recording ${local[1]}-${local[2]}-${local[3]} ${local[4]}:${local[5]}` : stem;
}

function createOmissionChecks({ path, fs }) {
  async function isRegularFile(filePath) {
    const stats = await fs.promises.lstat(filePath).catch(() => null);
    return Boolean(stats && stats.isFile());
  }

  async function hasFinishedAudio(dir, stem) {
    return await isRegularFile(path.join(dir, `${stem}.opus`)) || isRegularFile(path.join(dir, `${stem}.wav`));
  }

  /** Same rule as `has_nothing_to_recover` in backend/meetings/scan_import.py: any doubt counts as audio. */
  async function holdsNoAudio(captureDir, manifest) {
    const tracks = manifest.tracks && typeof manifest.tracks === 'object' ? Object.values(manifest.tracks) : null;
    if (!tracks || !tracks.every((track) => track && Number.isInteger(track.committedFrames))) {
      return false;
    }
    const own = ['manifest.json', 'manifest.json.tmp', 'session.lock'];
    const others = (await fs.promises.readdir(captureDir)).filter((name) => !own.includes(name));
    // A discard that could write no mark leaves this: the manifest names audio, and no file is there.
    if (others.length === 0) return true;
    if (tracks.some((track) => track.committedFrames !== 0)) return false;
    for (const name of others) {
      const stats = await fs.promises.lstat(path.join(captureDir, name));
      if (!stats.isFile() || stats.size > 0) return false;
    }
    return true;
  }

  /** Same rule as `may_hold_audio` in backend/meetings/capture_folders.py, for a folder without a manifest. */
  async function mayHoldAudio(captureDir) {
    try {
      for (const name of await fs.promises.readdir(captureDir)) {
        const stats = await fs.promises.lstat(path.join(captureDir, name));
        if (!stats.isFile() || (stats.size > 0 && !['manifest.json.tmp', 'session.lock'].includes(name))) return true;
      }
      return false;
    } catch (error) {
      return error?.code !== 'ENOENT'; // It is being deleted.
    }
  }

  /**
   * The recording whose audio only this `*.capture` folder holds, or null. `note` is the list that names it:
   * `keptDesktop` when the recording itself was saved, and the folder stayed for desktop audio that is not in
   * the saved file, `withoutIndex` when no manifest says what the audio is, else `captures`.
   */
  async function findCaptureLeftOut(captureDir) {
    const stem = path.basename(captureDir).slice(0, -'.capture'.length);
    try {
      const manifest = JSON.parse(await fs.promises.readFile(path.join(captureDir, 'manifest.json'), 'utf8'));
      if (manifest.state === 'discarded') {
        return null;
      }
      if (manifest.state === 'complete') {
        if (manifest.keepDesktopTrack === true) {
          return { label: recordingLabel(stem), note: 'keptDesktop' };
        }
        // The capture could not be removed yet.
        if (await hasFinishedAudio(path.dirname(captureDir), stem)) {
          return null;
        }
      } else if (await holdsNoAudio(captureDir, manifest)) {
        return null;
      }
    } catch (error) {
      if (error && error.code === 'ENOENT') {
        return await mayHoldAudio(captureDir) ? { label: recordingLabel(stem), note: 'withoutIndex' } : null;
      }
    }
    return { label: recordingLabel(stem), note: 'captures' };
  }

  /** The name of the recording that is only in a raw file that a recorder of an earlier version left. */
  async function unrecoveredTempLabel(filePath, size) {
    const match = /^(.+)\.(?:pcm\.tmp|temp\.wav)$/i.exec(path.basename(filePath));
    if (!match || size <= MIN_RECORDER_TEMP_BYTES || await hasFinishedAudio(path.dirname(filePath), match[1])) {
      return null;
    }
    return recordingLabel(match[1]);
  }

  /**
   * How many recordings Recently Deleted holds, those that cannot be read included. Null when it cannot be
   * checked. It counts what `list_recently_deleted` in backend/meetings/recently_deleted.py lists.
   */
  async function countRecentlyDeleted(recentlyDeletedDir) {
    try {
      const stats = await fs.promises.lstat(recentlyDeletedDir);
      if (stats.isSymbolicLink() || !stats.isDirectory()) return null;
      const entries = await fs.promises.readdir(recentlyDeletedDir, { withFileTypes: true });
      return entries.filter((entry) => (entry.isDirectory() || entry.isSymbolicLink()) && !BEING_REMOVED_RE.test(entry.name)).length;
    } catch (error) {
      return error?.code === 'ENOENT' ? 0 : null;
    }
  }

  return { findCaptureLeftOut, unrecoveredTempLabel, countRecentlyDeleted };
}

function listNames(names) {
  const shown = names.slice(0, NAMES_IN_MESSAGE).join(', ');
  return names.length > NAMES_IN_MESSAGE ? `${shown} and ${names.length - NAMES_IN_MESSAGE} more` : shown;
}

/** A failure whose text is written for the user. Every other error may hold technical text and folder names. */
function createExportError(code, message, cause) {
  return Object.assign(new Error(message, { cause }), { code, forUser: true });
}

/** Plain sentences for the storage screen and the manifest. `names` holds every name. */
function buildExportWarnings({
  captures, keptDesktop, withoutIndex, damaged, missing, unreadable, noRecordingsFolder, recentlyDeleted,
}) {
  const warnings = [];
  const add = (code, names, one, many) => {
    if (names.length > 0) {
      warnings.push({ code, names: [...names], message: `${names.length === 1 ? one : many} ${listNames(names)}.` });
    }
  };
  if (noRecordingsFolder) {
    warnings.push({
      code: 'NO_RECORDINGS_FOLDER', names: [], message: 'No recordings folder was found, so the ZIP holds no recordings.',
    });
  }
  add(
    'CAPTURE_LEFT_OUT', captures,
    'One recording is not in the ZIP because it is still running or was interrupted. Finish or recover it, then export again:',
    `${captures.length} recordings are not in the ZIP because they are still running or were interrupted. Finish or recover them, then export again:`,
  );
  add(
    'DESKTOP_AUDIO_LEFT_OUT', keptDesktop,
    'One recording was saved without all of its desktop audio. The rest is kept on this computer as raw audio and is not in the ZIP:',
    `${keptDesktop.length} recordings were saved without all of their desktop audio. The rest is kept on this computer as raw audio and is not in the ZIP:`,
  );
  add(
    'AUDIO_WITHOUT_INDEX', withoutIndex,
    'A folder contains audio without a recording index. The audio may be part of a discarded recording. It is kept on this computer and is not in the ZIP:',
    `${withoutIndex.length} folders contain audio without a recording index. The audio may be part of discarded recordings. It is kept on this computer and is not in the ZIP:`,
  );
  add(
    'DAMAGED_FILE_INCLUDED', damaged,
    'One file is damaged. It is in the ZIP as it is and may contain folder names of this computer:',
    `${damaged.length} files are damaged. They are in the ZIP as they are and may contain folder names of this computer:`,
  );
  add(
    'FILE_MISSING', missing,
    'One file was removed during the export and is not in the ZIP:',
    `${missing.length} files were removed during the export and are not in the ZIP:`,
  );
  add(
    'FILE_UNREADABLE', unreadable,
    'One item could not be read and is not in the ZIP. It may be damaged or in use by another program:',
    `${unreadable.length} items could not be read and are not in the ZIP. They may be damaged or in use by another program:`,
  );
  if (recentlyDeleted === null) {
    warnings.push({
      code: 'RECENTLY_DELETED_UNCHECKED', names: [], message: 'Recently Deleted could not be checked. Any recordings in it are not in the ZIP.',
    });
  } else if (recentlyDeleted > 0) {
    warnings.push({
      code: 'RECENTLY_DELETED_LEFT_OUT',
      names: [],
      message: recentlyDeleted === 1
        ? '1 recording in Recently Deleted is not in the ZIP.'
        : `${recentlyDeleted} recordings in Recently Deleted are not in the ZIP.`,
    });
  }
  return warnings;
}

module.exports = { createOmissionChecks, createExportError, buildExportWarnings };
