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

  // The top of the notes the app leaves in place of a transcript. Keep in step with _AWAITING_NOTE and
  // _RECOVERED_NOTE in backend/meetings/scan_import.py. The sentence after it must be the app's too. The page
  // never draws the waiting note of today; the versions of May to July 2026 wrote the other sentence.
  const NOTE_TOP_RE = new RegExp([
    '^\\s*# Recording (?:',
    ['Awaiting Transcription[ \\t]*\\r?\\n', BLANK_LINES, '(?:\\*\\*(?:File|Date|Duration):\\*\\*[^\\r\\n]*\\r?\\n){1,3}',
      line('\\*\\*Status:\\*\\*'), '(?=The recording was saved successfully, but (?:a transcript is not available yet|transcription failed)\\.)'].join(''),
    '|',
    ['(?:Saved Before Quit|Ended Early|Recovered After Unexpected Exit)[ \\t]*\\r?\\n', BLANK_LINES,
      line('\\*\\*Date:\\*\\*'), line('\\*\\*Duration:\\*\\*'),
      '(?=Transcription was not completed because the app quit|Desktop audio was lost, so the recording ended early',
      '|The recorder exited unexpectedly, but the audio file was recovered)'].join(''),
    ')',
  ].join(''));

  /**
   * Splits the header the app writes from the text below it, for what the page shows. The file, Copy, search,
   * Chat and export keep the header. A text that does not start with the whole header comes back as `body`.
   * `isNote` is true for a note that says why there is no transcript; its sentences are the `body`.
   */
  function splitTranscriptHeader(markdown) {
    const text = String(markdown || '');
    const match = TRANSCRIPT_HEADER_RE.exec(text);
    const [header] = match || NOTE_TOP_RE.exec(text) || [''];
    return {
      header, body: text.slice(header.length), engineLabel: ((match && match[1]) || '').trim(), isNote: Boolean(!match && header),
    };
  }

  // The whole note about a recording that the app ended by itself, as _RECOVERED_NOTE has it. The app had another name once.
  const ENDED_RECORDING_NOTE_RE = new RegExp([
    '^# Recording (?:Saved Before Quit|Ended Early|Recovered After Unexpected Exit)\\n\\n',
    '\\*\\*Date:\\*\\* .*\\n\\*\\*Duration:\\*\\* .*\\n\\n',
    '((?:Transcription was not completed because the app quit|Desktop audio was lost, so the recording ended early',
    '|The recorder exited unexpectedly, but the audio file was recovered).*)\\n',
    'Open (?:(?:AvaNevis|Meeting Transcriber) again|History) .*\\n$',
  ].join(''));

  /**
   * Why the app ended the recording, when `markdown` is only its note about that, else ''. With anything written to it
   * the text counts as a transcript. The last sentence of the note leads to History, where it is read.
   */
  function readEndedRecordingNote(markdown) {
    return ENDED_RECORDING_NOTE_RE.exec(String(markdown || '').replace(/\r\n/g, '\n'))?.[1] || '';
  }

  return { readEndedRecordingNote, splitTranscriptHeader };
}));
