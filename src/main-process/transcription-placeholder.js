'use strict';

const path = require('node:path');

// Stored as transcriptionError on a recording the user kept without a transcript.
const AUDIO_ONLY_TRANSCRIPTION_ERROR = 'AUDIO_ONLY_NOT_TRANSCRIBED';

function formatDurationForTranscript(durationSeconds) {
  const totalSeconds = Math.max(0, Math.floor(Number(durationSeconds) || 0));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;

  if (hours > 0) {
    return `${hours}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
  }

  return `${minutes}:${String(seconds).padStart(2, '0')}`;
}

function sanitizeTranscriptionError(errorText) {
  return String(errorText || '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 300);
}

/**
 * Markdown saved beside a recording that has no transcript yet.
 *
 * Search and History recognise the heading and the "saved successfully" sentence as "not a transcript",
 * so every variant keeps both. The audio-only variant matches build_audio_only_transcript_placeholder
 * in backend/meetings/normalization.py.
 */
function buildTranscriptionPlaceholderMarkdown({
  audioPath,
  duration = 0,
  status = 'failed',
  errorMessage = '',
  audioOnly = false,
} = {}) {
  const statusLabel = audioOnly
    ? 'Saved without a transcript'
    : `Transcription ${status === 'pending' ? 'pending' : 'failed'}`;
  const normalizedError = audioOnly ? '' : sanitizeTranscriptionError(errorMessage);
  const lines = [
    '# Recording Awaiting Transcription',
    '',
    `**File:** ${path.basename(String(audioPath || 'recording'))}`,
    `**Date:** ${new Date().toISOString().replace('T', ' ').slice(0, 19)}`,
    `**Duration:** ${formatDurationForTranscript(duration)}`,
    `**Status:** ${statusLabel}`,
    '',
    'The recording was saved successfully, but a transcript is not available yet.',
    audioOnly
      ? 'You can transcribe it from AvaNevis History.'
      : 'Use Retry transcription in AvaNevis History to generate a transcript.',
  ];
  if (normalizedError) {
    lines.push('', `**Last error:** ${normalizedError}`);
  }
  lines.push('');
  return lines.join('\n');
}

module.exports = {
  AUDIO_ONLY_TRANSCRIPTION_ERROR,
  buildTranscriptionPlaceholderMarkdown,
  formatDurationForTranscript,
  sanitizeTranscriptionError,
};
