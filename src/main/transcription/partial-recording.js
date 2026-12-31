'use strict';

// A new transcript never replaces an older one when only a part of the recording can still be read: it would miss
// words that the older one has. Without an older transcript the words of the part are better than none.

const path = require('path');
const { splitTranscriptHeader } = require('../../renderer/transcript-header-helpers');
const { isTranscriptWithoutSpeech } = require('../../main-process/transcript-speech');

/**
 * Whether the recording has words that could be lost, and not only a note that says why there are none. A text that is
 * there and could not be read just now, for example while another program holds the file, counts as words.
 */
function hasTranscriptToKeep(meeting) {
  if (meeting?.transcriptReplacement?.textReadable === false) return true;
  const text = String(meeting?.transcript || '');
  return Boolean(text.trim()) && !splitTranscriptHeader(text).isNote && !isTranscriptWithoutSpeech(text);
}

// The name of every file that the app saved itself: a recording, an import or a recovered recording.
const SAVED_BY_APP_RE = /^meeting_\d{8}_\d{6}(?:_\d+)?\.(?:opus|wav)$/i;

/**
 * The length that the library has for the recording, when the app counted it in the finished sound, else null. The scan
 * keeps the name of a file that it finds, and takes the length from its header or, in whole seconds, from a transcript.
 * So whole seconds count only with the mark `durationMeasured`, which records of v0.5.5 and older do not have.
 */
function readMeasuredSeconds(meeting, audioFile) {
  const seconds = meeting?.durationSeconds;
  const isCounted = Number.isFinite(seconds) && seconds > 0
    && (meeting.durationMeasured === true || !Number.isInteger(seconds));
  return isCounted && SAVED_BY_APP_RE.test(path.basename(audioFile)) ? seconds : null;
}

function createPartialRecordingCheck(context) {
  const { pythonConfig, spawnTrackedPython, getBackendModuleArgs, collectPythonProcessOutput } = context;

  function measure(audioFile, savedSeconds, registerProcess) {
    return new Promise((resolve, reject) => {
      const child = spawnTrackedPython(getBackendModuleArgs('transcription.readable_audio', [
        '--audio-path', audioFile, '--ffmpeg-path', pythonConfig.ffmpegPath,
        ...(savedSeconds === null ? [] : ['--saved-seconds', String(savedSeconds)]),
      ]), { cwd: pythonConfig.backendPath, modelJob: true });
      registerProcess(child);
      const output = collectPythonProcessOutput(child, { jsonResult: true });
      child.on('error', reject);
      child.on('close', (code) => {
        try {
          if (code !== 0) throw new Error(output.getStderr().trim() || 'The recording could not be checked.');
          resolve(JSON.parse(output.getStdout()));
        } catch (error) {
          reject(error);
        }
      });
    });
  }

  /**
   * Throws when the job would replace a transcript with one of a part of the recording. It comes before any model.
   * `isPartAccepted` is the answer of a person who was told that words will be missing. It counts for this job only and
   * is not saved, so a job that a restart takes up again keeps the older transcript.
   */
  async function refuseToReplaceWithPart({ meeting, audioFile, isPartAccepted, registerProcess, throwIfInterrupted }) {
    throwIfInterrupted();
    if (isPartAccepted === true || !hasTranscriptToKeep(meeting)) return;
    const { isPartlyReadable } = await measure(audioFile, readMeasuredSeconds(meeting, audioFile), registerProcess);
    throwIfInterrupted();
    if (isPartlyReadable) {
      throw Object.assign(
        new Error('Only a part of this recording can be read, because its file is damaged. The transcript it already has was kept, because a new one would miss words.'),
        { code: 'RECORDING_PARTLY_READABLE' },
      );
    }
  }

  /**
   * What is stored with a new transcript when only a part of the recording could be read for it, else nothing:
   * `partlyReadable`, and `unreadableSeconds` when the length of the whole recording is known. It comes after the
   * engine, for the jobs that `refuseToReplaceWithPart` let pass without a look. A check that fails never costs the transcript.
   */
  async function describeUnreadPart({ meeting, audioFile, isPartAccepted, registerProcess }) {
    if (isPartAccepted !== true && hasTranscriptToKeep(meeting)) return {};
    try {
      const { isPartlyReadable, missingSeconds } = await measure(audioFile, readMeasuredSeconds(meeting, audioFile), registerProcess);
      if (isPartlyReadable !== true) return {};
      return { partlyReadable: true, ...(missingSeconds > 0 ? { unreadableSeconds: Math.round(missingSeconds * 10) / 10 } : {}) };
    } catch (_error) {
      // The person was told that it is so.
      return isPartAccepted === true ? { partlyReadable: true } : {};
    }
  }

  return { describeUnreadPart, refuseToReplaceWithPart };
}

module.exports = { createPartialRecordingCheck, readMeasuredSeconds };
