(function initSpeakerColorHelpers(root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('./speaker-label-helpers'), require('./history-search-helpers'));
    return;
  }
  root.speakerColorHelpers = factory(root.speakerLabelHelpers, root.historySearchHelpers);
}(typeof globalThis !== 'undefined' ? globalThis : this, function buildSpeakerColorHelpers(
  { isCanonicalSpeakerKey }, { parseTimestampStringToSeconds },
) {
  // The classes are in styles/05-transcript.css.
  const TONES = [1, 2, 3, 4, 5, 6].map((number) => `linked-speaker speaker-tone-${number}`);

  /**
   * The CSS classes for the name of each speaker, by speaker key. The first to speak gets the first colour; a
   * speaker without a time comes after the others. Give it every segment with the keys and not the shown names,
   * so that a new name or a filter never moves a colour. A typed name is no speaker key and gets none.
   */
  function assignSpeakerTones(segments) {
    const firstTimes = new Map();
    for (const segment of Array.isArray(segments) ? segments : []) {
      if (!isCanonicalSpeakerKey(segment?.speaker)) continue;
      const time = parseTimestampStringToSeconds(segment.start) ?? Infinity;
      firstTimes.set(segment.speaker, Math.min(time, firstTimes.get(segment.speaker) ?? Infinity));
    }
    const speakers = [...firstTimes.keys()].sort((a, b) => (firstTimes.get(a) === firstTimes.get(b) ? 0 : firstTimes.get(a) - firstTimes.get(b)));
    return new Map(speakers.map((speaker, index) => [speaker, TONES[index % TONES.length]]));
  }

  return { assignSpeakerTones };
}));
