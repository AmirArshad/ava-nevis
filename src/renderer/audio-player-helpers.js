(function initAudioPlayerHelpers(root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('./formatters'), require('./error-message-helpers'));
    return;
  }
  root.audioPlayerHelpers = factory(root.formatters, root.errorMessageHelpers);
}(typeof globalThis !== 'undefined' ? globalThis : this, function buildAudioPlayerHelpers({ formatElapsedDuration }, { describeError }) {
  const PLAYBACK_SPEEDS = [0.75, 1, 1.25, 1.5, 2].map((value) => ({ value, label: `${value}×` }));

  const wholeSeconds = (seconds) => (Number.isFinite(seconds) && seconds > 0 ? Math.floor(seconds) : 0);

  /** The clock of the player: 0:05, 12:05, and 1:02:03 from one hour on. */
  function formatClock(seconds) {
    return formatElapsedDuration(wholeSeconds(seconds)).replace(/^0(?=\d:)/, '');
  }

  function speakTime(seconds) {
    const total = wholeSeconds(seconds);
    const parts = [[Math.floor(total / 3600), 'hour'], [Math.floor((total % 3600) / 60), 'minute'], [total % 60, 'second']]
      .filter(([count]) => count > 0)
      .map(([count, unit]) => `${count} ${unit}${count === 1 ? '' : 's'}`);
    return parts.join(' ') || '0 seconds';
  }

  /** What a screen reader says for the slider. The length is left out until it is known. */
  function formatSpokenPosition(position, length) {
    return wholeSeconds(length) ? `${speakTime(position)} of ${speakTime(length)}` : speakTime(position);
  }

  const FAILED = 'The audio could not be played.';
  const SENTENCES = {
    AUDIO_NONE: `${FAILED} This recording has no audio.`,
    AUDIO_BROKE_OFF: 'Playback stopped unexpectedly.',
    AUDIO_UNREADABLE: `${FAILED} This file isn’t valid or playable audio.`,
    AUDIO_NOT_OPENED: `${FAILED} The file could not be opened. It may be missing, empty or open in another program.`,
  };

  function failureCode({ hasAudio, mediaError, playError }) {
    if (mediaError) {
      if (mediaError.code === 1) return null;
      if (mediaError.code !== 4) return 'AUDIO_BROKE_OFF';
      // Only a file that was opened gets as far as these. For a missing, a locked and an empty file
      // Chromium gives one and the same report, so none of them is called missing here.
      return /(?:DEMUXER|DECODER)_ERROR/.test(mediaError.message) ? 'AUDIO_UNREADABLE' : 'AUDIO_NOT_OPENED';
    }
    if (!hasAudio) return 'AUDIO_NONE';
    // Another load or a pause called this play off.
    return playError && playError.name !== 'AbortError' ? 'AUDIO_NOT_STARTED' : null;
  }

  /**
   * The sentence for audio that did not play, or null when nothing failed. `mediaError` is the error of the
   * audio element, `playError` what play() was refused with. `canRetry` is false when Play cannot help any more.
   */
  function describePlaybackFailure({ hasAudio, mediaError = null, playError = null }) {
    const code = failureCode({ hasAudio, mediaError, playError });
    if (!code) return null;
    const { message, details } = describeError(
      { code, message: (mediaError || playError)?.message || '' },
      { sentences: SENTENCES, fallback: `${FAILED} Try again.` },
    );
    return { message, details, canRetry: !mediaError };
  }

  return { PLAYBACK_SPEEDS, describePlaybackFailure, formatClock, formatSpokenPosition };
}));
