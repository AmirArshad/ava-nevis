'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  buildHighlightSegmentsFromParts,
  fallbackFilterMeetingsByTitle,
  findClosestTranscriptSegmentIndex,
  formatJumpTimestamp,
  mergeSearchResultsWithMeetings,
  normalizeHistorySearchQuery,
  parseTimestampStringToSeconds,
  splitAtLineTimes,
} = require('../../src/renderer/history-search-helpers');

test('normalizeHistorySearchQuery trims, collapses whitespace, and caps length', () => {
  assert.equal(normalizeHistorySearchQuery(null), '');
  assert.equal(normalizeHistorySearchQuery('  budget   review \n\t Q4  '), 'budget review Q4');
  assert.equal(normalizeHistorySearchQuery('a'.repeat(700)).length, 500);
});

test('parseTimestampStringToSeconds and formatJumpTimestamp handle MM:SS, HH:MM:SS, and nullish values safely', () => {
  assert.equal(parseTimestampStringToSeconds('00:45'), 45);
  assert.equal(parseTimestampStringToSeconds('01:30'), 90);
  assert.equal(parseTimestampStringToSeconds('1:02:03'), 3723);
  assert.equal(parseTimestampStringToSeconds('invalid'), null);
  assert.equal(parseTimestampStringToSeconds(''), null);

  assert.equal(formatJumpTimestamp(0), '00:00');
  assert.equal(formatJumpTimestamp(862), '14:22');
  assert.equal(formatJumpTimestamp(3661), '1:01:01');
  assert.equal(formatJumpTimestamp(null), '');
  assert.equal(formatJumpTimestamp(undefined), '');
  assert.equal(formatJumpTimestamp(''), '');
  assert.equal(formatJumpTimestamp(false), '');
  assert.equal(formatJumpTimestamp(-5), '');
  assert.equal(formatJumpTimestamp(Number.NaN), '');
});

test('buildHighlightSegmentsFromParts drops invalid entries safely', () => {
  assert.deepEqual(
    buildHighlightSegmentsFromParts([
      { text: 'Agreed on ', match: false },
      { text: 'budget', match: 1 },
      { text: '', match: true },
      null,
    ]),
    [
      { text: 'Agreed on ', match: false },
      { text: 'budget', match: true },
    ],
  );
  assert.deepEqual(buildHighlightSegmentsFromParts('not-array'), []);
});

test('mergeSearchResultsWithMeetings preserves search order and attaches searchMeta to live meetings', () => {
  const meetings = [
    { id: 'm1', title: 'Alpha' },
    { id: 'm2', title: 'Beta' },
    { id: 'm3', title: 'Gamma' },
  ];
  const merged = mergeSearchResultsWithMeetings(meetings, {
    meetings: [
      { meetingId: 'm3', score: -4.2, bestPassage: { startSec: 12, text: 'hello' }, matches: [{ startSec: 12 }] },
      { meetingId: 'm_deleted', score: -3.0, bestPassage: { text: 'gone' }, matches: [] },
      { meetingId: 'm1', score: -1.5, bestPassage: { startSec: null, text: 'world' }, matches: [] },
      { meetingId: 'm3', score: -0.5, bestPassage: { text: 'dup' }, matches: [] },
    ],
  });

  assert.equal(merged.length, 2);
  assert.deepEqual(merged.map((m) => m.id), ['m3', 'm1']);
  assert.equal(merged[0].searchMeta.bestPassage.startSec, 12);
  assert.equal(merged[0].searchMeta.score, -4.2);
});

test('fallbackFilterMeetingsByTitle matches case-insensitive titles only', () => {
  const meetings = [
    { id: '1', title: 'Q4 Launch Sync' },
    { id: '2', title: 'Design Crit' },
  ];
  assert.deepEqual(fallbackFilterMeetingsByTitle(meetings, ''), meetings);
  assert.deepEqual(fallbackFilterMeetingsByTitle(meetings, 'launch').map((m) => m.id), ['1']);
});

test('findClosestTranscriptSegmentIndex reads written times and rejects what is no time', () => {
  const segments = [
    { start: '00:00', end: '00:20' },
    { startSec: null, endSec: null, start: '01:00', end: '01:30' },
    { startSec: 180, endSec: 210 },
  ];

  assert.equal(findClosestTranscriptSegmentIndex(segments, 10), 0);
  assert.equal(findClosestTranscriptSegmentIndex(segments, 75), 1);
  assert.equal(findClosestTranscriptSegmentIndex(segments, 100), 1);
  assert.equal(findClosestTranscriptSegmentIndex(segments, 180), 2);
  assert.equal(findClosestTranscriptSegmentIndex(segments, null), -1);
  assert.equal(findClosestTranscriptSegmentIndex(segments, ''), -1);
  assert.equal(findClosestTranscriptSegmentIndex(segments, false), -1);
  assert.equal(findClosestTranscriptSegmentIndex([], 10), -1);
});

test('a time belongs to the last segment that has started, and of equal starts a citation takes the first and the spoken mark the last', () => {
  const { buildTimeline, segmentAt } = require('../../src/renderer/transcript-follow-helpers');
  const spoken = (starts) => starts.map(([startSec, endSec]) => ({ startSec, endSec }));
  // A time gives the index for both, or the one of the citation and the one of the spoken mark.
  const cases = {
    'one after the other, of any length': [[[1200, 1212], [1212, 1228], [1228, 1229]], { 1200: 0, 1211: 0, 1211.9: 0, 1212: 1, 1213: 1, 1228: 2 }],
    'a pause between them': [[[0, 20], [180, 210]], { 20: 0, 150: 0, 179: 0, 180: 1 }],
    'equal starts': [[[10, 20], [30, 60], [30, 31], [30, 45], [70, 80]], { 29: 0, 30: [1, 3], 44: [1, 3], 69: [1, 3], 70: 4 }],
    'a word in the second in which the next one starts': [[[5, 12], [12, 12], [12, 20], [30, 35]], { 11: 0, 12: [1, 2], 19: [1, 2], 25: [1, 2], 30: 3 }],
    'one speaks into another': [[[0, 60], [10, 20], [70, 80]], { 9: 0, 15: 1, 50: 1 }],
    'after the last': [[[0, 5], [5, 9]], { 9: 1, 5000: 1 }],
    'no order': [[[50, 60], [10, 20]], { 15: 1, 49: 1, 55: 0 }],
  };
  for (const [name, [starts, expected]] of Object.entries(cases)) {
    const segments = spoken(starts);
    const timeline = buildTimeline(segments);
    for (const [time, indexes] of Object.entries(expected)) {
      const [cited, marked] = [indexes].flat().length === 2 ? indexes : [indexes, indexes];
      assert.equal(findClosestTranscriptSegmentIndex(segments, Number(time)), cited, `${name}: ${time}`);
      assert.equal(timeline.segments[segmentAt(timeline.starts, Number(time))], segments[marked], `${name}: ${time} spoken`);
    }
  }
});

test('a time before the first segment finds the first, and a segment without a time is never found', () => {
  const NONE = { startSec: null, endSec: null };
  const segments = [NONE, { startSec: 40, endSec: 50 }, NONE, { startSec: 10, endSec: 20 }, { startSec: 20, endSec: 40 }, NONE];
  assert.deepEqual([0, 9, 10, 20, 45, 99].map((time) => findClosestTranscriptSegmentIndex(segments, time)), [3, 3, 3, 4, 1, 1]);
  assert.equal(findClosestTranscriptSegmentIndex([NONE, NONE], 10), -1);
});

test('mergeSearchResultsWithMeetings and fallbackFilterMeetingsByTitle support optional tag filter', () => {
  const meetings = [
    { id: '1', title: 'Q4 Launch Sync', tag: 'meeting' },
    { id: '2', title: 'Q4 Design Crit', tag: 'brainstorm' },
    { id: '3', title: 'Untagged Q4' },
  ];

  const merged = mergeSearchResultsWithMeetings(
    meetings,
    {
      meetings: [
        { meetingId: '2', score: -2.0, matches: [] },
        { meetingId: '1', score: -1.0, matches: [] },
        { meetingId: '3', score: -0.5, matches: [] },
      ],
    },
    { tag: 'Brainstorm' },
  );
  assert.deepEqual(merged.map((m) => m.id), ['2']);

  assert.deepEqual(
    fallbackFilterMeetingsByTitle(meetings, 'q4', { tag: 'meeting' }).map((m) => m.id),
    ['1'],
  );
  assert.deepEqual(
    fallbackFilterMeetingsByTitle(meetings, 'q4', { tag: null }).map((m) => m.id),
    ['1', '2', '3'],
  );
});

test('History search normalizes recording tags and filter aliases', () => {
  const meetings = [
    { id: 'note', title: 'Project memo', tag: 'Voice Memo' },
    { id: 'call', title: 'Project update', tag: 'call' },
    { id: 'untagged', title: 'Project notes' },
  ];
  const hits = { meetings: meetings.map(({ id }) => ({ meetingId: id })) };

  assert.deepEqual(
    mergeSearchResultsWithMeetings(meetings, hits, { tag: ' voice_note ' }).map(({ id }) => id),
    ['note'],
  );
  assert.deepEqual(
    fallbackFilterMeetingsByTitle(meetings, 'project', { tag: 'Phone / Support Call' }).map(({ id }) => id),
    ['call'],
  );
  assert.deepEqual(fallbackFilterMeetingsByTitle(meetings, 'project', { tag: 'unknown' }), []);
});

test('a summary is cut at the times in brackets that start a line of the transcript', () => {
  const starts = new Set([0, 310, 372, 3723]);
  const show = (text) => splitAtLineTimes(text, starts).map(({ text: part, startSec }) => (startSec === undefined ? part : `<${part}=${startSec}>`)).join('');
  for (const [text, expected] of [
    ['Sent (Timestamp: 05:10)', 'Sent (Timestamp: <05:10=310>)'],
    ['Sent (Timestamp: 05:11)', 'Sent (Timestamp: 05:11)'],
    // Above one hour the app writes hours, and a model sometimes goes on with minutes.
    ['(Timestamps: 05:10, 06:12, 07:00, 01:02:03, 1:02:03, 62:03)', '(Timestamps: <05:10=310>, <06:12=372>, 07:00, <01:02:03=3723>, <1:02:03=3723>, <62:03=3723>)'],
    ['(Owner: Anna; Due: 06:12; Timestamp: 05:10)', '(Owner: Anna; Due: 06:12; Timestamp: <05:10=310>)'],
    ['; Timestamp: 05:10)', '; Timestamp: <05:10=310>)'],
    ['(timestamps: 05:10 - 06:12, 05:10)', '(timestamps: <05:10=310> - <06:12=372>, <05:10=310>)'],
    ['[05:10] and [05:10 – 05:20]', '[<05:10=310>] and [<05:10=310> – 05:20]'],
    ['ارسال شد (زمان: 05:10، 06:12)', 'ارسال شد (زمان: <05:10=310>، <06:12=372>)'],
    ['已发送（时间戳：05:10）', '已发送（时间戳：<05:10=310>）'],
    // What was said about a time of day is no place in the recording.
    ['They meet at 05:10 (every day at 05:10)', 'They meet at 05:10 (every day at 05:10)'],
    ['(Timestamp: 04:70) (Ratio: 05:10:3) (05:10 pm) (Timestamp: 105:10)', '(Timestamp: 04:70) (Ratio: 05:10:3) (05:10 pm) (Timestamp: 105:10)'],
    ['', ''],
  ]) assert.equal(show(text), expected);
  assert.deepEqual(splitAtLineTimes('(05:10)', new Set()), [{ text: '(05:10)' }]);
});
