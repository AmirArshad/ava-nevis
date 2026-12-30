/** The words for the recording time left. Main computes the seconds; the page only shows them. */
(function initRecordingTimeLeftHelpers(root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }

  root.recordingTimeLeftHelpers = factory();
}(typeof globalThis !== 'undefined' ? globalThis : this, function buildRecordingTimeLeftHelpers() {
  'use strict';

  const MINUTE = 60;
  const HOUR = 60 * MINUTE;
  const DAY = 24 * HOUR;

  function isKnown(seconds) {
    return Number.isFinite(seconds) && seconds >= 0;
  }

  /** What a reply or a message of main says. Nothing is critical without a known time. */
  function readTimeLeft(source) {
    const secondsLeft = isKnown(source?.secondsLeft) ? source.secondsLeft : null;
    return { secondsLeft, isCritical: secondsLeft !== null && source.level === 'critical' };
  }

  /** Rounded down, so that it never promises more than there is. '' when it is not known. */
  function formatTimeLeft(seconds) {
    if (!isKnown(seconds)) return '';
    if (seconds < MINUTE) return 'Less than a minute left';
    if (seconds > DAY) return 'More than 24 hours left';
    const [unit, size] = seconds < HOUR ? ['minute', MINUTE] : ['hour', HOUR];
    const count = Math.floor(seconds / size);
    return `About ${count} ${unit}${count === 1 ? '' : 's'} left`;
  }

  /** The same for the head of the Record card, where nothing else says what the time is about. */
  function formatSpaceLeft(seconds) {
    const words = formatTimeLeft(seconds).replace(/ left$/, '').replace('More than 24', 'over 24');
    return words && `Recording time left: ${words.charAt(0).toLowerCase()}${words.slice(1)}`;
  }

  /** The alert for storage that is almost full, in three parts because the time in it changes. Null when the time is not known. */
  function describeStorageAlert(seconds) {
    if (!isKnown(seconds)) return null;
    return {
      before: 'Storage is almost full. ',
      timeLeft: formatTimeLeft(seconds),
      after: '. If storage runs out, the recording ends early or cannot be saved. The audio so far stays on this computer.',
      isLastMinute: seconds < MINUTE,
    };
  }

  return { describeStorageAlert, formatSpaceLeft, formatTimeLeft, readTimeLeft };
}));
