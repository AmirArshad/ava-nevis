'use strict';

// What a user-data export says about itself: recordings that are not in it, damaged files, files that vanished.

const MIN_RECORDER_TEMP_BYTES = 44; // A WAV header. Same limit as backend/meetings/scan_import.py.
const NAMES_IN_MESSAGE = 5;

function twoDigits(value) {
  return String(value).padStart(2, '0');
}

/** The name History gives a recording: recorder file names hold UTC, `meeting_` names local time. */
function recordingLabel(stem) {
  const utc = /^recording_(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})$/.exec(stem);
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

  /** Same rule as `_has_nothing_to_recover` in backend/meetings/scan_import.py: any doubt counts as audio. */
  async function holdsNoAudio(captureDir, manifest) {
    const tracks = manifest.tracks && typeof manifest.tracks === 'object' ? Object.values(manifest.tracks) : null;
    if (!tracks || !tracks.every((track) => track && track.committedFrames === 0)) {
      return false;
    }
    for (const name of await fs.promises.readdir(captureDir)) {
      if (['manifest.json', 'manifest.json.tmp', 'session.lock'].includes(name)) continue;
      const stats = await fs.promises.lstat(path.join(captureDir, name));
      if (!stats.isFile() || stats.size > 0) return false;
    }
    return true;
  }

  /** The name of the recording that only this `*.capture` folder holds, or null. */
  async function unrecoveredCaptureLabel(captureDir) {
    const stem = path.basename(captureDir).slice(0, -'.capture'.length);
    try {
      const manifest = JSON.parse(await fs.promises.readFile(path.join(captureDir, 'manifest.json'), 'utf8'));
      if (manifest.state === 'discarded') {
        return null;
      }
      if (manifest.state === 'complete') {
        // The capture stayed for desktop audio that is not in the file, or could not be removed yet.
        if (manifest.keepDesktopTrack === true || await hasFinishedAudio(path.dirname(captureDir), stem)) {
          return null;
        }
      } else if (await holdsNoAudio(captureDir, manifest)) {
        return null;
      }
    } catch (error) {
      // A folder without a manifest is the rest of a discarded capture.
      if (error && error.code === 'ENOENT') return null;
    }
    return recordingLabel(stem);
  }

  /** The same for a raw file that a recorder of an earlier version left. */
  async function unrecoveredTempLabel(filePath, size) {
    const match = /^(.+)\.(?:pcm\.tmp|temp\.wav)$/i.exec(path.basename(filePath));
    if (!match || size <= MIN_RECORDER_TEMP_BYTES || await hasFinishedAudio(path.dirname(filePath), match[1])) {
      return null;
    }
    return recordingLabel(match[1]);
  }

  return { unrecoveredCaptureLabel, unrecoveredTempLabel };
}

function listNames(names) {
  const shown = names.slice(0, NAMES_IN_MESSAGE).join(', ');
  return names.length > NAMES_IN_MESSAGE ? `${shown} and ${names.length - NAMES_IN_MESSAGE} more` : shown;
}

/** Plain sentences for the storage screen and the manifest. `names` holds every name. */
function buildExportWarnings({ captures, damaged, missing, unreadable }) {
  const warnings = [];
  const add = (code, names, one, many) => {
    if (names.length > 0) {
      warnings.push({ code, names: [...names], message: `${names.length === 1 ? one : many} ${listNames(names)}.` });
    }
  };
  add(
    'CAPTURE_LEFT_OUT', captures,
    'One recording is not in the ZIP because it is still running or was interrupted. Finish or recover it, then export again:',
    `${captures.length} recordings are not in the ZIP because they are still running or were interrupted. Finish or recover them, then export again:`,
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
    'The system does not let AvaNevis read one item. It is not in the ZIP:',
    `The system does not let AvaNevis read ${unreadable.length} items. They are not in the ZIP:`,
  );
  return warnings;
}

module.exports = { createOmissionChecks, buildExportWarnings };
