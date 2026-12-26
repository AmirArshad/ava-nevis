(function initTranscriptHeaderHelpers(root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }

  root.transcriptHeaderHelpers = factory();
}(typeof globalThis !== 'undefined' ? globalThis : this, function buildTranscriptHeaderHelpers() {
  // The header that backend/transcription/formatting.py writes above the spoken lines, and the same one under
  // the title of older versions. Keep its lines in step with TRANSCRIPT_HEADER_RE in
  // src/main-process/transcript-speech.js and backend/summaries/summary_pipeline.py. This one is stricter: what
  // it matches is hidden from the reader, so every line must be there once, in the order the app writes them.
  const BLANK_LINES = '(?:[ \\t]*\\r?\\n)*';
  const line = (text) => `${text}[^\\r\\n]*\\r?\\n${BLANK_LINES}`;
  const TRANSCRIPT_HEADER_RE = new RegExp([
    '^\\s*# (?:Audio Transcript|Meeting Transcription)[ \\t]*\\r?\\n', BLANK_LINES,
    ...['File', 'Date', 'Duration', 'Language'].map((field) => line(`\\*\\*${field}:\\*\\*`)),
    '(?:\\*\\*Transcribed with:\\*\\*([^\\r\\n]*)\\r?\\n', BLANK_LINES, ')?',
    '---[ \\t]*\\r?\\n', BLANK_LINES,
    '## Transcript[ \\t]*(?:\\r?\\n|$)',
  ].join(''));

  /**
   * Splits the header the app writes from the text below it, for what the page shows. The file, Copy, search,
   * Chat and export keep the header. A text that does not start with the whole header comes back as `body`.
   */
  function splitTranscriptHeader(markdown) {
    const text = String(markdown || '');
    const match = TRANSCRIPT_HEADER_RE.exec(text);
    if (!match) return { header: '', body: text, engineLabel: '' };
    return { header: match[0], body: text.slice(match[0].length), engineLabel: (match[1] || '').trim() };
  }

  return { splitTranscriptHeader };
}));
