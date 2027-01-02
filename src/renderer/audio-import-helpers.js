// What the import window says about a file, its audio tracks, the amount done and a failure.

(function initAudioImportHelpers(root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('./error-message-helpers'), require('./app-repair-helpers'));
    return;
  }

  root.audioImportHelpers = factory(root.errorMessageHelpers, root.appRepairHelpers);
}(typeof globalThis !== 'undefined' ? globalThis : this, function buildAudioImportHelpers({ describeError }, { getAppRepairAdvice }) {
  const IMPORT_GENERAL_FAILURE = 'Couldn’t import this file. Try again.';

  const DESCRIPTIONS = {
    audio: 'AvaNevis saves a copy in Library and transcribes it on this computer. Your original file stays untouched.',
    video: 'Only the audio is saved in Library and transcribed on this computer. Your video stays where it is, unchanged.',
  };

  // The texts of these come from main: they carry numbers.
  const LIMIT_CODES = new Set(['IMPORT_SAMPLE_RATE', 'IMPORT_TOO_LONG', 'IMPORT_TOO_LARGE', 'IMPORT_NO_SPACE', 'IMPORT_STALLED']);

  // The same file will not get through these a second time.
  const CHOOSE_ANOTHER_CODES = new Set([
    'IMPORT_SAMPLE_RATE', 'IMPORT_TOO_LONG', 'IMPORT_TOO_LARGE',
    'IMPORT_NO_AUDIO_TRACK', 'IMPORT_INVALID_AUDIO', 'IMPORT_UNSUPPORTED_TYPE',
  ]);

  const getImportKind = (kind) => (kind === 'video' ? 'video' : 'audio');

  /** Two or more audio tracks, else 0: about one track, and about anything else, nothing is said. */
  const countTracks = (audioTracks) => (Number.isInteger(audioTracks) && audioTracks >= 2 ? audioTracks : 0);

  const sayTracks = (kind, tracks) => `This ${getImportKind(kind) === 'video' ? 'video' : 'file'} has ${tracks} audio tracks.`;

  /** The line under the file name before there is a result. */
  function getImportDescription(kind, audioTracks) {
    const tracks = countTracks(audioTracks);
    return tracks ? `${sayTracks(kind, tracks)} Only the first will be imported.` : DESCRIPTIONS[getImportKind(kind)];
  }

  /** The two sentences on the result screen, or null when there is nothing to say. */
  function getImportTracksNotice(kind, audioTracks) {
    const tracks = countTracks(audioTracks);
    return tracks ? [sayTracks(kind, tracks), 'Only the first was imported.'] : null;
  }

  function getImportSentences(failure, kind) {
    const isVideo = getImportKind(kind) === 'video';
    const tracks = countTracks(failure?.audioTracks);
    const trackNote = tracks ? ` Only the first of ${tracks} audio tracks was tried.` : '';
    const unreadable = isVideo
      ? `AvaNevis couldn’t read the audio in this video.${trackNote} Choose another file, or export a new copy of the video.`
      : `AvaNevis couldn’t read the audio in this file.${trackNote} Choose another file.`;
    const sentences = {
      ENOSPC: 'Not enough free disk space to save this recording. Free up space, then try again.',
      IMPORT_BUSY: 'An import is already in progress. Wait for it to finish, then try again.',
      IMPORT_CANCELLED: 'Import cancelled.',
      IMPORT_DECODER_UNAVAILABLE: `The audio reader couldn’t start. ${getAppRepairAdvice()} Then try again.`,
      IMPORT_FAILED: IMPORT_GENERAL_FAILURE,
      IMPORT_INVALID_AUDIO: unreadable,
      IMPORT_INVALID_TAG: 'That recording tag isn’t valid. Choose another tag, then try again.',
      IMPORT_NO_AUDIO_TRACK: isVideo
        ? 'This video has no audio track. Choose a video with audio.'
        : 'This file has no audio track. Choose another file.',
      IMPORT_SETUP_REQUIRED: (failure?.code === 'IMPORT_SETUP_REQUIRED' && failure.error)
        || 'Check transcription setup in Settings > Transcription, then import again.',
      IMPORT_SOURCE_CHANGED: 'The file changed during import. Wait for recording or downloading to finish, then try again.',
      IMPORT_UNSUPPORTED_TYPE: 'AvaNevis can’t read this file type. Choose an audio or video file.',
    };
    // Only a reply carries the text of a limit. The text of a thrown error is never shown as a sentence.
    if (LIMIT_CODES.has(failure?.code) && failure.error) sentences[failure.code] = failure.error;
    return sentences;
  }

  /**
   * What the window shows for a reply or a thrown error: the sentence, the button that can help
   * (`choose`, `retry` or `none`) and, only under the general sentence, the raw text for Details.
   */
  function describeImportFailure(failure, kind, { fallback = IMPORT_GENERAL_FAILURE } = {}) {
    const { code, known, message, details } = describeError(failure, {
      sentences: getImportSentences(failure, kind),
      fallback,
    });
    let button = 'retry';
    if (code === 'IMPORT_SETUP_REQUIRED') button = 'none';
    else if (CHOOSE_ANOTHER_CODES.has(code)) button = 'choose';
    return { sentence: message, button, details: known ? '' : details };
  }

  const isUsableTime = (value) => Number.isFinite(value) && value >= 0;

  /**
   * The percentage to show while the audio is prepared, or null for none. It never goes down and stays
   * under 100 until saving, whatever the numbers say. Numbers that say nothing leave `shown`.
   */
  function getImportPercent(progress, shown) {
    const done = progress?.doneSeconds;
    const total = progress?.totalSeconds;
    if (!isUsableTime(done) || !isUsableTime(total) || total === 0) return shown;
    return Math.max(shown ?? 0, Math.min(99, Math.floor((done / total) * 100)));
  }

  /** The phrase for a screen reader when the percentage passed 25, 50 or 75, else ''. */
  function getImportAnnouncement(shown, percent) {
    const passed = [75, 50, 25].find((step) => percent >= step && (shown ?? 0) < step);
    return passed ? `${passed} percent` : '';
  }

  // Enough for the time stamp of a screen recording, such as "14-03-12".
  const KEPT_BEFORE_ENDING = 8;
  const KEPT_WITHOUT_ENDING = 12;
  const LONGEST_ENDING = 8;
  const SHORT_NAME = 24;
  const RIGHT_TO_LEFT_RE = /[\u0590-\u08FF\uFB1D-\uFDFF\uFE70-\uFEFC]/;

  const toCharacters = (text) => Array.from(new Intl.Segmenter().segment(text), (part) => part.segment);

  /**
   * A file name in two parts: `head` may be cut short with an ellipsis, `tail` always stays. A short name
   * is all head. A right-to-left name keeps only its ending apart, because a cut inside it would change
   * the order in which it is read.
   */
  function splitImportFileName(name) {
    const text = String(name || '');
    const characters = toCharacters(text);
    if (characters.length <= SHORT_NAME) return { head: text, tail: '' };
    const dot = text.lastIndexOf('.');
    const ending = dot > 0 && text.length - dot <= LONGEST_ENDING ? text.slice(dot) : '';
    let kept = ending.length;
    if (!RIGHT_TO_LEFT_RE.test(text)) {
      kept = ending
        ? characters.slice(0, characters.length - toCharacters(ending).length).slice(-KEPT_BEFORE_ENDING).join('').length + ending.length
        : characters.slice(-KEPT_WITHOUT_ENDING).join('').length;
    }
    return { head: text.slice(0, text.length - kept), tail: text.slice(text.length - kept) };
  }

  return {
    describeImportFailure,
    getImportAnnouncement,
    getImportDescription,
    getImportKind,
    getImportPercent,
    getImportTracksNotice,
    splitImportFileName,
  };
}));
