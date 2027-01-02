(function initHistorySearchHelpers(root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('./tag-helpers').normalizeTag);
    return;
  }

  root.historySearchHelpers = factory(root.tagHelpers.normalizeTag);
}(typeof globalThis !== 'undefined' ? globalThis : this, function buildHistorySearchHelpers(normalizeTag) {
  function toFiniteNonNegativeNumber(value) {
    if (value === null || value === undefined || value === '' || typeof value === 'boolean') {
      return null;
    }
    const num = Number(value);
    if (!Number.isFinite(num) || num < 0) {
      return null;
    }
    return num;
  }

  function normalizeHistorySearchQuery(rawQuery) {
    return String(rawQuery || '').replace(/\s+/g, ' ').trim().slice(0, 500);
  }

  function parseTimestampStringToSeconds(value) {
    const raw = String(value || '').trim();
    if (!/^\d{1,3}(?::\d{2}){1,2}(?:\.\d+)?$/.test(raw)) {
      return null;
    }
    const parts = raw.split(':').map((part) => Number(part));
    if (parts.some((num) => !Number.isFinite(num) || num < 0)) {
      return null;
    }
    if (parts.length === 2) {
      return (parts[0] * 60) + parts[1];
    }
    if (parts.length === 3) {
      return (parts[0] * 3600) + (parts[1] * 60) + parts[2];
    }
    return null;
  }

  // "(Timestamp: 05:10)", "(Owner: Anna; Timestamps: 05:10, 01:02:03)", "[05:10 - 05:20]": times alone in brackets or
  // after the last label there. A time in a sentence can be a time of day, so it does not count.
  const TIME_RE = /\d{1,3}(?::[0-5]\d){1,2}/;
  const TIMES_IN_BRACKETS_RE = new RegExp(
    `(?<=[([（【;；]\\s*(?:[^()[\\]（）【】;；:：]{1,40}[:：]\\s*)?)${TIME_RE.source}(?:\\s*[,،、;–—-]\\s*${TIME_RE.source})*(?=\\s*[)\\]）】])`, 'g',
  );

  /** Cuts a text at the times that start a line of the transcript: `{ text }`, and `{ text, startSec }` for such a time. */
  function splitAtLineTimes(value, starts) {
    const text = String(value || '');
    const parts = [];
    let cursor = 0;
    for (const group of text.matchAll(TIMES_IN_BRACKETS_RE)) {
      for (const time of group[0].matchAll(new RegExp(TIME_RE, 'g'))) {
        const startSec = parseTimestampStringToSeconds(time[0]);
        if (!starts.has(startSec)) continue;
        const at = group.index + time.index;
        if (at > cursor) parts.push({ text: text.slice(cursor, at) });
        parts.push({ text: time[0], startSec });
        cursor = at + time[0].length;
      }
    }
    if (cursor < text.length) parts.push({ text: text.slice(cursor) });
    return parts;
  }

  function formatJumpTimestamp(seconds) {
    const num = toFiniteNonNegativeNumber(seconds);
    if (num === null) {
      return '';
    }
    const total = Math.floor(num);
    const hours = Math.floor(total / 3600);
    const minutes = Math.floor((total % 3600) / 60);
    const secs = total % 60;
    if (hours > 0) {
      return `${hours}:${String(minutes).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
    }
    return `${String(minutes).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  }

  function buildHighlightSegmentsFromParts(parts) {
    if (!Array.isArray(parts)) {
      return [];
    }
    const safe = [];
    for (const part of parts) {
      if (!part || typeof part !== 'object') {
        continue;
      }
      const text = String(part.text == null ? '' : part.text);
      if (!text) {
        continue;
      }
      safe.push({
        text,
        match: Boolean(part.match),
      });
    }
    return safe;
  }

  function matchesMeetingTag(meeting, tag) {
    if (!String(tag || '').trim()) {
      return true;
    }
    const canonicalTag = normalizeTag(tag);
    return canonicalTag !== null && normalizeTag(meeting?.tag) === canonicalTag;
  }

  function mergeSearchResultsWithMeetings(meetings, searchResponse, options = {}) {
    const activeTag = options?.tag;
    const byId = new Map();
    for (const meeting of Array.isArray(meetings) ? meetings : []) {
      if (meeting && meeting.id != null) {
        byId.set(String(meeting.id), meeting);
      }
    }

    const hits = Array.isArray(searchResponse && searchResponse.meetings)
      ? searchResponse.meetings
      : [];
    const results = [];
    const seen = new Set();

    for (const hit of hits) {
      if (!hit || hit.meetingId == null) {
        continue;
      }
      const id = String(hit.meetingId);
      if (seen.has(id)) {
        continue;
      }
      const liveMeeting = byId.get(id);
      if (!liveMeeting || !matchesMeetingTag(liveMeeting, activeTag)) {
        continue;
      }
      seen.add(id);
      results.push({
        ...liveMeeting,
        searchMeta: {
          bestPassage: hit.bestPassage || null,
          matches: Array.isArray(hit.matches) ? hit.matches : [],
          score: Number.isFinite(Number(hit.score)) ? Number(hit.score) : 0,
        },
      });
    }

    return results;
  }

  function fallbackFilterMeetingsByTitle(meetings, rawQuery, options = {}) {
    const activeTag = options?.tag;
    const normalized = normalizeHistorySearchQuery(rawQuery).toLowerCase();
    const list = (Array.isArray(meetings) ? meetings : []).filter((m) => matchesMeetingTag(m, activeTag));
    if (!normalized) {
      return list;
    }
    return list.filter((meeting) => String(meeting && meeting.title ? meeting.title : '').toLowerCase().includes(normalized));
  }

  /**
   * The segment that a citation or a search hit means: the last one that has started, also in the pause after it. The
   * mark of the spoken segment has the same rule (transcript-follow-helpers.js), but for segments that start together.
   * Times are whole seconds, so a short "Yes." can share its start with the answer to it. Here the first of them is
   * taken, because a cited passage begins there. The spoken mark takes the last, which is the one still being heard.
   * A time before all of them finds the first, so that a jump always arrives somewhere.
   */
  function findClosestTranscriptSegmentIndex(segments, targetSec) {
    const target = toFiniteNonNegativeNumber(targetSec);
    if (!Array.isArray(segments) || target === null) return -1;
    let [found, foundStart] = [-1, -Infinity];
    let [first, firstStart] = [-1, Infinity];
    segments.forEach((segment, index) => {
      const start = toFiniteNonNegativeNumber(segment?.startSec) ?? parseTimestampStringToSeconds(segment?.start);
      if (start === null) return;
      if (start <= target && start > foundStart) [found, foundStart] = [index, start];
      if (start < firstStart) [first, firstStart] = [index, start];
    });
    return found === -1 ? first : found;
  }

  return {
    buildHighlightSegmentsFromParts,
    fallbackFilterMeetingsByTitle,
    findClosestTranscriptSegmentIndex,
    formatJumpTimestamp,
    mergeSearchResultsWithMeetings,
    normalizeHistorySearchQuery,
    parseTimestampStringToSeconds,
    splitAtLineTimes,
  };
}));
