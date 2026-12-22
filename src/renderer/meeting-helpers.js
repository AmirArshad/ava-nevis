(function initMeetingHelpers(root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }

  root.meetingHelpers = factory();
}(typeof globalThis !== 'undefined' ? globalThis : this, function buildMeetingHelpers() {
  function meetingIdsEqual(left, right) {
    if (left == null || right == null) {
      return false;
    }
    return String(left) === String(right);
  }

  /**
   * What to do with a list that was asked for some time ago: `drop` it when a newer request
   * runs, `ask-again` when a recording changed since, because the list may not have the change.
   */
  function resolveLoadedList({ request, newestRequest, changesAtRequest, changes }) {
    if (request !== newestRequest) return 'drop';
    return changesAtRequest === changes ? 'show' : 'ask-again';
  }

  return {
    meetingIdsEqual,
    resolveLoadedList,
  };
}));
