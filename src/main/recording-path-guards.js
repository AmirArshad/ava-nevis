'use strict';

/**
 * Checks that a path from the renderer or from metadata is inside the recordings folder,
 * and the two short error texts for failed local AI work.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  isSafeRecordingsAudioPath,
  isSafeRecordingsJsonPath,
  isSafeRecordingsMarkdownPath,
  summarizeAiBackendError,
} = require('../main-process-helpers');

function createRecordingPathGuards(context) {
  const {
    app,
    getRecordingsDir,
  } = context;

  function assertSafeExistingRecordingAudioPath(audioPath) {
    const recordingsDir = getRecordingsDir();
    if (!isSafeRecordingsAudioPath({ filePath: audioPath, recordingsDir })) {
      throw new Error('Audio file must be in the recordings directory.');
    }

    const resolvedPath = path.resolve(audioPath);
    if (!fs.existsSync(resolvedPath)) {
      throw new Error('Audio file was not found.');
    }

    return resolvedPath;
  }

  function assertSafeExistingSegmentsPath(segmentsJsonPath) {
    const recordingsDir = getRecordingsDir();
    if (!isSafeRecordingsJsonPath({ filePath: segmentsJsonPath, recordingsDir })) {
      throw new Error('Speaker segment file must be in the recordings directory.');
    }

    const resolvedPath = path.resolve(segmentsJsonPath);
    if (!fs.existsSync(resolvedPath)) {
      throw Object.assign(new Error('Speaker segment file was not found.'), { code: 'ENOENT' });
    }

    return resolvedPath;
  }

  function assertSafeExistingTranscriptPath(transcriptPath) {
    const recordingsDir = getRecordingsDir();
    if (!isSafeRecordingsMarkdownPath({ filePath: transcriptPath, recordingsDir })) {
      throw new Error('Meeting transcript must be a Markdown file in the recordings directory.');
    }

    const resolvedPath = path.resolve(transcriptPath);
    if (!fs.existsSync(resolvedPath)) {
      throw new Error('Meeting transcript file was not found.');
    }

    return resolvedPath;
  }

  function validateAiMetadataPaths(updates = {}) {
    const recordingsDir = getRecordingsDir();
    const validated = { ...updates };

    for (const key of Object.keys(validated)) {
      if (key !== 'diarization' && key !== 'summary') {
        throw new Error('AI metadata updates may only include diarization or summary.');
      }
    }

    if (validated.diarization && typeof validated.diarization === 'object') {
      validated.diarization = { ...validated.diarization };
      if (validated.diarization.segmentsPath) {
        if (!isSafeRecordingsJsonPath({ filePath: validated.diarization.segmentsPath, recordingsDir })) {
          throw new Error('Speaker labels metadata must reference a JSON file in the recordings directory.');
        }
        validated.diarization.segmentsPath = path.resolve(validated.diarization.segmentsPath);
      }
    }

    if (validated.summary && typeof validated.summary === 'object') {
      validated.summary = { ...validated.summary };
      if (validated.summary.jsonPath) {
        if (!isSafeRecordingsJsonPath({ filePath: validated.summary.jsonPath, recordingsDir })) {
          throw new Error('Summary metadata must reference a JSON file in the recordings directory.');
        }
        validated.summary.jsonPath = path.resolve(validated.summary.jsonPath);
      }
      if (validated.summary.markdownPath) {
        if (!isSafeRecordingsMarkdownPath({ filePath: validated.summary.markdownPath, recordingsDir })) {
          throw new Error('Summary metadata must reference a Markdown file in the recordings directory.');
        }
        validated.summary.markdownPath = path.resolve(validated.summary.markdownPath);
      }
    }

    return validated;
  }

  function summarizeDiarizationError(errorOutput) {
    return summarizeAiBackendError({
      errorOutput,
      userDataDir: app.getPath('userData'),
      homeDir: os.homedir(),
      genericMessage: 'Speaker diarization failed.',
    });
  }

  function summarizeSummaryValidationError(errorOutput) {
    return summarizeAiBackendError({
      errorOutput,
      userDataDir: app.getPath('userData'),
      homeDir: os.homedir(),
      genericMessage: 'Local summary generation failed.',
    });
  }

  return {
    assertSafeExistingRecordingAudioPath,
    assertSafeExistingSegmentsPath,
    assertSafeExistingTranscriptPath,
    validateAiMetadataPaths,
    summarizeDiarizationError,
    summarizeSummaryValidationError,
  };
}

module.exports = { createRecordingPathGuards };
