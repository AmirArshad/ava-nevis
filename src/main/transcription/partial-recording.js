'use strict';

// A new transcript never replaces an older one when only a part of the recording can still be read: it would miss
// words that the older one has. Without an older transcript the words of the part are better than none.

const { splitTranscriptHeader } = require('../../renderer/transcript-header-helpers');
const { isTranscriptWithoutSpeech } = require('../../main-process/transcript-speech');

/** Whether the recording has words that could be lost, and not only a note that says why there are none. */
function hasTranscriptToKeep(meeting) {
  const text = String(meeting?.transcript || '');
  return Boolean(text.trim()) && !splitTranscriptHeader(text).isNote && !isTranscriptWithoutSpeech(text);
}

function createPartialRecordingCheck(context) {
  const { pythonConfig, spawnTrackedPython, getBackendModuleArgs, collectPythonProcessOutput } = context;

  function measure(audioFile, registerProcess) {
    return new Promise((resolve, reject) => {
      const child = spawnTrackedPython(getBackendModuleArgs('transcription.readable_audio', [
        '--audio-path', audioFile, '--ffmpeg-path', pythonConfig.ffmpegPath,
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

  /** Throws when the job would replace a transcript with one of a part of the recording. It comes before any model. */
  async function refuseToReplaceWithPart({ meeting, audioFile, registerProcess, throwIfInterrupted }) {
    throwIfInterrupted();
    if (!hasTranscriptToKeep(meeting)) return;
    const { isPartlyReadable } = await measure(audioFile, registerProcess);
    throwIfInterrupted();
    if (isPartlyReadable) {
      throw Object.assign(
        new Error('Only a part of this recording can be read, because its file is damaged. The transcript it already has was kept, because a new one would miss words.'),
        { code: 'RECORDING_PARTLY_READABLE' },
      );
    }
  }

  return { refuseToReplaceWithPart };
}

module.exports = { createPartialRecordingCheck };
