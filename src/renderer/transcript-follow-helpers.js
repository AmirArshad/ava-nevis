(function initTranscriptFollowHelpers(root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.transcriptFollowHelpers = factory();
}(typeof globalThis !== 'undefined' ? globalThis : this, function buildTranscriptFollowHelpers() {
  // A player that was sent to a time may stop a hair before it.
  const SAME_TIME_SEC = 0.01;
  const RESTART_AFTER_SEC = 2;

  /**
   * The segments that have a time, in the order of time; equal times keep the order of the transcript.
   * A segment without a time is left out: when it was spoken is not known, and nobody guesses.
   */
  function buildTimeline(segments) {
    const timed = segments.filter(({ startSec }) => Number.isFinite(startSec) && startSec >= 0)
      .sort((a, b) => a.startSec - b.startSec);
    return { segments: timed, starts: timed.map(({ startSec }) => startSec) };
  }

  /**
   * The index of the segment being spoken: the last one that has started, or -1 before the first. Times are
   * whole seconds, so several can start together. `chosen` is the one of them that the person stepped to.
   */
  function segmentAt(starts, seconds, chosen = -1) {
    let from = 0;
    let to = starts.length;
    while (from < to) {
      const middle = (from + to) >> 1;
      if (starts[middle] <= seconds + SAME_TIME_SEC) from = middle + 1;
      else to = middle;
    }
    const last = from - 1;
    return last >= 0 && starts[chosen] === starts[last] ? chosen : last;
  }

  /** The index that a step goes to, or -1 when there is none. A step back starts the segment again when it is well in. */
  function stepFrom(starts, current, seconds, direction) {
    if (direction > 0) return current + 1 < starts.length ? current + 1 : -1;
    if (current < 0) return -1;
    return seconds - starts[current] > RESTART_AFTER_SEC ? current : Math.max(0, current - 1);
  }

  return { buildTimeline, segmentAt, stepFrom };
}));
