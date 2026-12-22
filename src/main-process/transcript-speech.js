'use strict';

// The header the app writes above the spoken lines. Keep in step with
// TRANSCRIPT_HEADER_RE and NO_SPEECH_NOTICE in backend/summaries/summary_pipeline.py.
const TRANSCRIPT_HEADER_RE = /^\s*# [^\n]*\n(?:[ \t]*\n|---[ \t]*\n|\*\*(?:File|Date|Duration|Language|Transcribed with):\*\*[^\n]*\n)*## Transcript[ \t]*(?:\n|$)/;
const NO_SPEECH_NOTICE = 'No speech transcribed.';

/** True only for a transcript the app wrote with nothing below its header but the "no speech" notice. */
function isTranscriptWithoutSpeech(markdown) {
  const text = String(markdown || '').replace(/\r\n?/g, '\n');
  const header = TRANSCRIPT_HEADER_RE.exec(text);
  if (!header) return false;
  const body = text.slice(header[0].length).trim();
  return body === '' || body === NO_SPEECH_NOTICE;
}

module.exports = { isTranscriptWithoutSpeech };
