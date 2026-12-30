'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const path = require('node:path');
const { createElectronTestLaunch } = require('./electron-test-helpers');

const {
  buildAssistantNoticeView,
  buildChatLanguageHintView,
  buildModelMemoryPillView,
  buildSearchedPeriodView,
  buildStarterPrompts,
  canSendChatInput,
  describeChatFailure,
  describeModelUnload,
  filterChatThreads,
  formatAssistantAnswerCopyText,
  formatAssistantTurnMeta,
  formatChatScopeLabel,
  formatScopeMeetingDate,
  formatScopeMeetingDateTooltip,
  groupThreadsByRecency,
  resolveChatSubmitAction,
  isScopeFiltered,
  resolveNoticeActionScope,
  shouldShowChatProgressBanner,
} = require('../../src/renderer/chat-helpers');
const { splitQuotedText } = require('../../src/renderer/markdown-render-helpers');

function runChatMarkdownFixture({ signal = null, timeoutMs = 45000 } = {}) {
  const launch = createElectronTestLaunch(
    path.join(__dirname, 'chat-markdown-renderer-fixture.js'),
    { prefix: 'avanevis-chat-markdown-' },
  );
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) {
      launch.cleanup();
      reject(new Error('Chat fixture aborted before launch.'));
      return;
    }

    const child = spawn(
      launch.electronBinary,
      launch.args,
      { env: launch.env, windowsHide: true },
    );
    let stdout = '';
    let stderr = '';
    let settled = false;

    const killChild = () => {
      try {
        child.kill('SIGKILL');
      } catch (_err) {
        // Best-effort cleanup.
      }
    };

    const cleanup = () => {
      clearTimeout(timeoutHandle);
      if (signal && typeof signal.removeEventListener === 'function') {
        signal.removeEventListener('abort', onAbort);
      }
      launch.cleanup();
    };

    const fail = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      killChild();
      reject(err);
    };

    const onAbort = () => {
      fail(new Error('Chat fixture aborted by test signal.'));
    };
    if (signal && typeof signal.addEventListener === 'function') {
      signal.addEventListener('abort', onAbort, { once: true });
    }

    const timeoutHandle = setTimeout(() => {
      fail(new Error(`Chat fixture timed out after ${timeoutMs}ms.\n${stderr}\n${stdout}`));
    }, timeoutMs);
    timeoutHandle.unref?.();

    child.stdout.on('data', (chunk) => { stdout += chunk.toString(); });
    child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
    child.on('error', fail);
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      cleanup();
      const marker = stdout.lastIndexOf('CHAT_RENDER_RESULT ');
      if (marker === -1) {
        reject(new Error(`Chat fixture exited ${code} without output.\n${stderr}\n${stdout}`));
        return;
      }
      const result = JSON.parse(stdout.slice(marker + 'CHAT_RENDER_RESULT '.length));
      if (result.error) {
        reject(new Error(result.error));
        return;
      }
      resolve(result);
    });
  });
}

test('groupThreadsByRecency buckets threads accurately across Today, Yesterday, Week, Older', () => {
  const now = new Date(2026, 10, 20, 14, 0, 0);
  const groups = groupThreadsByRecency(
    [
      { id: 't1', updatedAt: new Date(2026, 10, 20, 9, 0, 0).toISOString() },
      { id: 't2', updatedAt: new Date(2026, 10, 19, 18, 0, 0).toISOString() },
      { id: 't3', updatedAt: new Date(2026, 10, 15, 10, 0, 0).toISOString() },
      { id: 't4', updatedAt: new Date(2026, 9, 1, 10, 0, 0).toISOString() },
    ],
    now,
  );

  assert.deepEqual(
    groups.map((g) => [g.label, g.threads.map((t) => t.id)]),
    [
      ['Today', ['t1']],
      ['Yesterday', ['t2']],
      ['Previous 7 days', ['t3']],
      ['Older', ['t4']],
    ],
  );
});

test('filterChatThreads, formatChatScopeLabel, and buildModelMemoryPillView produce clean view models', () => {
  const filtered = filterChatThreads(
    [
      { id: '1', title: 'Q4 Budget', lastMessagePreview: 'discussed cap' },
      { id: '2', title: 'Standup', lastMessagePreview: 'shipped build' },
    ],
    'cap',
  );
  assert.deepEqual(filtered.map((t) => t.id), ['1']);

  const map = new Map([['m1', { id: 'm1', title: 'Architecture Sync' }]]);
  assert.equal(formatChatScopeLabel({ type: 'all' }, map), 'All recordings');
  assert.equal(
    formatChatScopeLabel({ type: 'selected_meetings', meetingIds: ['m1'], dateFrom: '2026-11-01' }, map),
    '\u2068Architecture Sync\u2069 · From 2026-11-01',
  );
  assert.equal(
    formatChatScopeLabel({ type: 'selected_meetings', meetingIds: ['m1', 'm2'] }, map),
    '2 recordings',
  );

  assert.deepEqual(buildModelMemoryPillView({ status: 'unloaded' }), {
    status: 'unloaded',
    label: 'Not loaded',
    tone: 'unloaded',
    showUnload: false,
    busy: false,
  });
  assert.deepEqual(buildModelMemoryPillView({ status: 'loaded', modelName: 'Qwen3.5 9B' }), {
    status: 'loaded',
    label: 'Loaded · Qwen3.5 9B',
    tone: 'loaded',
    showUnload: true,
    busy: false,
  });
  assert.equal(buildModelMemoryPillView({ status: 'release_error' }).showUnload, true);

  const scopedPrompts = buildStarterPrompts(
    [{ id: 'm1', title: 'Q4 Launch' }],
    { type: 'selected_meetings', meetingIds: ['m1'] },
  );
  assert.equal(scopedPrompts.length, 3);
  // The signs keep a right-to-left title in its own order inside the English line.
  assert.match(scopedPrompts[0], /"\u2068Q4 Launch\u2069"/);
});

test('real Chromium strict CSP loads bundled marked + DOMPurify, strips XSS & forged buttons, and builds verified citation pills', { timeout: 60000 }, async (t) => {
  const result = await runChatMarkdownFixture({ signal: t.signal });
  const r = result.render;

  assert.equal(r.hasMarked, true);
  assert.equal(r.hasDOMPurify, true);
  assert.equal(r.hasChatTabActive, true);
  assert.equal(r.modelPillText, 'Not loaded');
  assert.equal(r.modelUnloadHidden, true);

  assert.equal(r.xssTriggered, 0);
  assert.equal(r.scriptCount, 0);
  assert.equal(r.imgCount, 0);
  assert.equal(r.linkCount, 0);
  assert.equal(r.svgCount, 0);
  assert.equal(r.forgedPillExists, false);
  assert.equal(r.inlineCodeHasButton, false);
  assert.equal(r.preCodeHasButton, false);

  // Attacks on the Markdown and the cleaning behind it: no element or attribute of theirs is left, and nothing runs.
  assert.equal(result.attacks.count, 15);
  assert.deepEqual(result.attacks.left, []);
  assert.equal(result.attacks.ran, 0);
  // Tick boxes and words in pointed brackets are text of the answer.
  assert.deepEqual(result.kept, {
    ticks: ['☑ Done', '☐ Open'], loose: ['☑ Done', '☐ Open'], generic: 'Use vector<int> and List<String> here.',
    lines: ['H2O', 'one\ntwo'], block: '<config>\n<name>x</name>\n</config>', cell: 'x\ny',
  });

  assert.equal(r.tableCount, 1);
  assert.equal(r.blockquoteCount, 1);
  assert.equal(r.pillCount, 1);
  assert.deepEqual(r.pillDatasetIds, ['meeting_real_1']);
  assert.deepEqual(r.pillTexts, ['Q4 Planning · 14:22']);
  assert.equal(r.clickedCount, 1);
  assert.equal(r.clickedFirstMeetingId, 'meeting_real_1');
  assert.equal(r.clickedFirstStartSec, 862);
  assert.deepEqual(r.copiedCode, ['const marker = "[E1]";\n']);

  // Right-to-left text: every block starts on the side of its own text.
  const { answer, draft, summary } = result.directions;
  assert.deepEqual(answer.blocks, ['h2 right', 'p right', 'li right', 'li left', 'p right', 'pre left', 'p left']);
  assert.deepEqual(answer.lists, [['rtl', false, true]]);
  assert.deepEqual(answer.quotes, [[false, true]]);
  assert.deepEqual(answer.tables, ['right']);
  assert.deepEqual(answer.codes, [['some_file_name', 'ltr'], ['const some_file_name = 1;\n', 'ltr']]);
  assert.deepEqual(draft, answer);

  // A quote in another direction keeps its own order, and does not turn the block around it.
  const { persian, english, streamed } = result.quotes;
  assert.deepEqual(persian, { sides: ['p right', 'p right', 'li right'], isolated: ['The price is fixed.', 'قیمت ثابت است.', 'Il prezzo è fisso!', 'قیمت ثابت است', 'Fixed.'], stops: ['right', 'left', 'right', null, 'right'], pills: 3 });
  assert.deepEqual(english, { sides: ['p left', 'p left'], isolated: ['قیمت ثابت است.', 'The price is fixed.', 'قیمت ثابت است.'], stops: ['left', 'right', 'left'], pills: 2 });
  assert.deepEqual({ ...streamed, pills: 3 }, persian);

  // A table in a summary is drawn like one in a Chat answer, and the rest of the summary as before.
  assert.deepEqual(result.summaryTable, {
    blocks: ['p', 'h2', 'p', 'table', 'p'],
    // HTML that is no text shaping stays words.
    cells: ['Owner', 'Task', 'Alice', '<img src=x onerror="window.__xss = 1"> Ship it', 'Bo', 'Call'],
    links: 1,
    images: 0,
    border: '1px',
    width: true,
    tablesWithoutOption: 0,
  });

  // Most letters decide, not the first one: "Speaker 3" and a long quote do not turn a Persian line.
  const { answer: speakers, summary: speakerSummary } = result.speakers;
  assert.deepEqual(speakers.starts, ['h2 right', 'li right', 'li right', 'li right', 'p right', 'li right', 'li left', 'p left', 'p left']);
  assert.deepEqual(speakers.isolated, ['Io preferisco il fornitore di Milano, perché consegna in tre settimane.', 'من میلان را ترجیح می‌دهم.', 'قیمت ثابت است']);
  assert.deepEqual(speakers.lists, ['rtl', 'rtl']);
  assert.equal(speakers.pills, 1);
  assert.deepEqual({ ...speakerSummary, pills: 1 }, speakers);

  assert.deepEqual(summary.blocks, [
    'h2 right', 'p right', 'li right', 'li left', 'li right', 'li right', 'p right', 'p right', 'p left',
  ]);
  assert.deepEqual(summary.lists, [['rtl', false, true], ['rtl', false, true]]);
  assert.deepEqual(summary.quotes, [[false, true]]);
  assert.equal(summary.headingSpacing, 'normal', 'spacing between letters breaks joined scripts');
});

test('recency uses calendar dates across daylight saving changes', () => {
  const previous = process.env.TZ;
  process.env.TZ = 'Europe/London';
  try {
    const groups = groupThreadsByRecency([{ id: 'before', updatedAt: '2026-03-29T12:00:00' }], new Date('2026-03-30T12:00:00'));
    assert.equal(groups[0].id, 'yesterday');
  } finally {
    if (previous === undefined) delete process.env.TZ; else process.env.TZ = previous;
  }
});


test('isScopeFiltered and buildAssistantNoticeView produce honest recovery actions across all three failure states', () => {
  assert.equal(isScopeFiltered({ type: 'all' }), false);
  assert.equal(isScopeFiltered({ type: 'selected_meetings', meetingIds: ['m1'] }), true);
  assert.equal(isScopeFiltered({ type: 'all', dateFrom: '2026-09-05' }), true);

  assert.equal(buildAssistantNoticeView({ status: 'answered', content: 'Ok' }), null);

  const noMatch = buildAssistantNoticeView(
    { status: 'no_matching_excerpts', searchedMeetingCount: 2, detectedDateFilter: '2026-09-05', scopeFiltered: true },
    { type: 'selected_meetings', meetingIds: ['m1', 'm2'], dateFrom: '2026-09-01' },
  );
  assert.equal(noMatch.variant, 'no_matching_excerpts');
  assert.equal(noMatch.title, 'Nothing found for 5 September 2026 in the current filter.');
  assert.equal(noMatch.detail, 'Searched 2 recordings');
  assert.deepEqual(noMatch.actions.map((a) => a.id), ['search_all', 'reset_filters', 'ask_without_recordings']);
  assert.equal(noMatch.showInspectedSources, false);

  const insufficient = buildAssistantNoticeView(
    {
      status: 'insufficient_evidence',
      searchedMeetingCount: 3,
      evidenceCount: 4,
      content: 'The recordings mention Q4 milestones, but not the final ship date.',
      inspectedSources: [{ meetingId: 'm1' }],
    },
    { type: 'all' },
  );
  assert.equal(insufficient.variant, 'insufficient_evidence');
  assert.match(insufficient.title, /Found 4 matching passages/);
  assert.equal(insufficient.explanation, 'The recordings mention Q4 milestones, but not the final ship date.');
  assert.deepEqual(insufficient.actions.map((a) => a.id), ['ask_without_recordings', 'retry']);
  assert.equal(insufficient.showInspectedSources, true);

  const verFail = buildAssistantNoticeView(
    { status: 'verification_failed', inspectedSources: [{ meetingId: 'm1' }] },
    { type: 'selected_meetings', meetingIds: ['m1'] },
  );
  assert.equal(verFail.variant, 'verification_failed');
  assert.deepEqual(verFail.actions.map((a) => a.id), ['retry', 'search_all']);
  assert.equal(verFail.showInspectedSources, true);

  // Unfiltered "All recordings" notice copy stays accurate across all 3 no_matching_excerpts variants.
  const unfilteredDefault = buildAssistantNoticeView(
    { status: 'no_matching_excerpts', searchedMeetingCount: 5, scopeFiltered: false },
    { type: 'all' },
  );
  assert.equal(unfilteredDefault.title, 'No matching passages found in your recordings.');

  const unfilteredDate = buildAssistantNoticeView(
    { status: 'no_matching_excerpts', searchedMeetingCount: 5, detectedDateFilter: '2026-09-05' },
    { type: 'all' },
  );
  assert.equal(unfilteredDate.title, 'Nothing found for 5 September 2026.');
  assert.equal(
    buildAssistantNoticeView({ status: 'no_matching_excerpts', searchedMeetingCount: 5, detectedDateFilter: 'May' }).title,
    'Nothing found for the dates in your question.',
  );

  const unfilteredEmpty = buildAssistantNoticeView(
    { status: 'no_matching_excerpts', searchedMeetingCount: 0, scopeFiltered: false },
    { type: 'all' },
  );
  assert.equal(unfilteredEmpty.title, 'No transcribed recordings yet.');
});

test('a note about a question without a match keeps its text when the scope of the chat changes', () => {
  const filter = { type: 'all', tags: ['call'] };
  const titles = (message) => [filter, { type: 'all' }, null].map((scope) => buildAssistantNoticeView({ status: 'no_matching_excerpts', ...message }, scope).title);
  const always = (title) => [title, title, title];
  assert.deepEqual(titles({ searchedMeetingCount: 0, scopeFiltered: true }), always('No recordings match the current filter.'));
  assert.deepEqual(titles({ searchedMeetingCount: 0, scopeFiltered: false }), always('No transcribed recordings yet.'));
  assert.deepEqual(titles({ searchedMeetingCount: 3, scopeFiltered: true }), always('No matching passages found in the selected recordings.'));
  // A message of an earlier version does not say whether there was a filter.
  assert.deepEqual(titles({ searchedMeetingCount: 0 }), always('No recordings with a transcript were searched.'));
  assert.deepEqual(titles({ searchedMeetingCount: 3 }), always('No matching passages found.'));
  // The buttons are for a new question, so they follow the scope of now.
  assert.deepEqual(buildAssistantNoticeView({ status: 'no_matching_excerpts', scopeFiltered: true }, { type: 'all' }).actions.map((a) => a.id), ['ask_without_recordings', 'retry']);
});

test('shouldShowChatProgressBanner and resolveNoticeActionScope handle post-stream phases and empty selected reset', () => {
  assert.equal(shouldShowChatProgressBanner({ sendVisible: false, streamingDraft: '', progress: { phase: 'verifying' } }), false);
  assert.equal(shouldShowChatProgressBanner({ sendVisible: true, streamingDraft: 'Partial draft', progress: { phase: 'streaming' } }), false);
  assert.equal(shouldShowChatProgressBanner({ sendVisible: true, streamingDraft: 'Partial draft', progress: { phase: 'verifying' } }), true);
  assert.equal(shouldShowChatProgressBanner({ sendVisible: true, streamingDraft: 'Partial draft', progress: { phase: 'citation-repair' } }), true);
  assert.equal(shouldShowChatProgressBanner({ sendVisible: true, streamingDraft: 'Partial draft', progress: { phase: 'json-repair' } }), true);

  assert.deepEqual(
    resolveNoticeActionScope('reset_filters', { type: 'selected_meetings', meetingIds: [], dateFrom: '2026-09-01', dateTo: '2026-09-30', tags: ['call'] }),
    { type: 'selected_meetings', meetingIds: [], dateFrom: null, dateTo: null, tags: [] },
  );
  assert.deepEqual(
    resolveNoticeActionScope('reset_filters', { type: 'selected_meetings', meetingIds: ['m1'], dateFrom: '2026-09-01', tags: ['meeting'] }),
    { type: 'selected_meetings', meetingIds: ['m1'], dateFrom: null, dateTo: null, tags: [] },
  );
  assert.deepEqual(
    resolveNoticeActionScope('reset_filters', { type: 'none', meetingIds: [], dateFrom: '2026-09-01', tags: ['call'] }),
    { type: 'none', meetingIds: [], dateFrom: null, dateTo: null, tags: [] },
  );
  assert.deepEqual(
    resolveNoticeActionScope('search_all', { type: 'selected_meetings', meetingIds: ['m1'], tags: ['call'] }),
    { type: 'all', meetingIds: [], dateFrom: null, dateTo: null, tags: [] },
  );
  assert.equal(resolveNoticeActionScope('retry', { type: 'all' }), null);
});

test('the label of a chat counts deleted recordings apart, and only once the list is known', () => {
  const map = new Map([['1', { id: 1, title: 'Architecture Sync' }], ['2', { id: 2, title: 'Standup' }]]);
  const label = (meetingIds, options = { isListKnown: true }, extra = {}) => formatChatScopeLabel({ type: 'selected_meetings', meetingIds, ...extra }, map, null, options);
  assert.equal(label(['1', '2', 'gone']), '2 recordings · 1 deleted');
  assert.equal(label(['1', 'gone', 'lost', 'gone']), '1 recording · 2 deleted', 'each recording counts once');
  assert.equal(label(['gone']), '0 recordings · 1 deleted');
  const damaged = formatChatScopeLabel({ type: 'selected_meetings', meetingIds: ['1', 'gone'] }, new Map([['1', {}]]), null, { isListKnown: true, isListDamaged: true });
  assert.equal(damaged, '1 recording · 1 not available right now');
  assert.equal(label(['gone', '1'], undefined, { dateFrom: '2026-11-01', tags: ['call'] }), '1 recording · 1 deleted · Phone / Support Call · From 2026-11-01');
  assert.equal(label([1]), '\u2068Architecture Sync\u2069');
  assert.equal(label([]), 'No recordings selected');
  assert.equal(label(['1', 'gone'], {}), '2 recordings');
  assert.equal(label(['gone'], {}), '1 recording');
  assert.equal(formatChatScopeLabel({ type: 'all', meetingIds: ['gone'] }, map, null, { isListKnown: true }), 'All recordings');
});

test('formatChatScopeLabel, isScopeFiltered, and buildAssistantNoticeView support scope.tags', () => {
  assert.equal(formatChatScopeLabel({ type: 'all', tags: ['call'] }), 'All recordings · Phone / Support Call');
  assert.equal(
    formatChatScopeLabel({ type: 'all', tags: ['voice-note'] }, null, (slug) => `Custom:${slug}`),
    'All recordings · Custom:voice-note',
  );
  assert.equal(
    formatChatScopeLabel({ type: 'all', tags: ['call', 'interview'], dateFrom: '2026-11-01', dateTo: '2026-11-30' }),
    'All recordings · 2 tags · 2026-11-01 – 2026-11-30',
  );

  assert.equal(isScopeFiltered({ type: 'all', tags: ['call'] }), true);
  assert.equal(isScopeFiltered({ type: 'all', tags: [] }), false);

  const noMatchWithTag = buildAssistantNoticeView(
    { status: 'no_matching_excerpts', searchedMeetingCount: 2 },
    { type: 'all', tags: ['call'] },
  );
  assert.deepEqual(noMatchWithTag.actions.map((a) => a.id), ['reset_filters', 'ask_without_recordings']);
});

test('general chat mode (scope.type = none) formats scope, starters, notice actions, and turn footer cleanly', () => {
  assert.equal(formatChatScopeLabel({ type: 'none' }), 'General chat · No recordings');
  assert.equal(
    formatChatScopeLabel({ type: 'none', tags: ['call'], dateFrom: '2026-11-01' }),
    'General chat · No recordings',
  );
  assert.equal(isScopeFiltered({ type: 'none' }), false);

  const generalStarters = buildStarterPrompts([], { type: 'none' });
  assert.equal(generalStarters.length, 3);
  assert.ok(generalStarters.every((p) => !/Record or import audio first/i.test(p)));

  assert.deepEqual(
    resolveNoticeActionScope('ask_without_recordings', { type: 'selected_meetings', meetingIds: ['m1'], tags: ['call'] }),
    { type: 'none', meetingIds: [], dateFrom: null, dateTo: null, tags: [] },
  );

  const generalFooter = formatAssistantTurnMeta(
    { chatMode: 'general', modelName: 'Qwen3.5 9B', searchedMeetingCount: 0, evidenceCount: 0 },
  );
  assert.equal(generalFooter, 'Qwen3.5 9B · General chat (no recordings)');
  assert.doesNotMatch(generalFooter, /Searched/i);

  const generalFooterWithId = formatAssistantTurnMeta(
    { chatMode: 'general', modelId: 'qwen-9b', searchedMeetingCount: 5 },
    (id) => (id === 'qwen-9b' ? 'Qwen3.5 9B' : id),
  );
  assert.equal(generalFooterWithId, 'Qwen3.5 9B · General chat (no recordings)');

  const groundedFooter = formatAssistantTurnMeta(
    { chatMode: 'grounded', modelName: 'Qwen3.5 9B', searchedMeetingCount: 2, evidenceCount: 3 },
  );
  assert.equal(groundedFooter, 'Qwen3.5 9B · Searched 2 recordings · 3 matching passages');
  assert.equal(
    formatAssistantTurnMeta({ modelName: 'Qwen3.5 9B', searchedMeetingCount: 0 }),
    'Qwen3.5 9B',
  );
});

test('formatScopeMeetingDate and formatScopeMeetingDateTooltip format compact and full timestamps safely', () => {
  const now = new Date(2026, 10, 22, 16, 0, 0);
  const sameYear = new Date(2026, 10, 22, 14, 30, 0).toISOString();
  const priorYear = new Date(2025, 11, 18, 9, 5, 0).toISOString();

  const shortSameYear = formatScopeMeetingDate(sameYear, now);
  assert.match(shortSameYear, /^Nov 22, \d{1,2}:\d{2}\s[AP]M$/);
  assert.doesNotMatch(shortSameYear, /2026/);

  const shortPriorYear = formatScopeMeetingDate(priorYear, now);
  assert.equal(shortPriorYear, 'Dec 18, 2025');

  const tooltip = formatScopeMeetingDateTooltip(priorYear);
  assert.match(tooltip, /^Dec 18, 2025, \d{1,2}:\d{2}\s[AP]M$/);

  assert.equal(formatScopeMeetingDate('', now), '');
  assert.equal(formatScopeMeetingDate(null, now), '');
  assert.equal(formatScopeMeetingDate('not-a-date', now), '');
  assert.equal(formatScopeMeetingDateTooltip('not-a-date'), '');
});

test('the dates of the scope list read as the platform writes them, in the time zone of the moment', async (t) => {
  const zone = process.env.TZ;
  t.after(() => { if (zone === undefined) delete process.env.TZ; else process.env.TZ = zone; });
  const now = new Date(Date.UTC(2026, 6, 1, 12));
  const day = { month: 'short', day: 'numeric' };
  const time = { hour: 'numeric', minute: '2-digit' };
  const dates = ['2026', '2025'].flatMap((year) => ['01', '03', '07', '11'].flatMap((month) => ['00:05', '09:30', '12:00', '23:59']
    .map((clock) => `${year}-${month}-10T${clock}:00.000Z`)));
  const seen = new Set();
  for (const name of ['UTC', 'Asia/Tokyo', 'America/New_York', 'UTC']) {
    process.env.TZ = name;
    await new Promise((resolve) => { setImmediate(resolve); });
    const written = dates.map((date) => [formatScopeMeetingDate(date, now), formatScopeMeetingDateTooltip(date)]);
    assert.deepEqual(written, dates.map((date) => [
      new Date(date).toLocaleString('en-US', date.startsWith('2026') ? { ...day, ...time } : { ...day, year: 'numeric' }),
      new Date(date).toLocaleString('en-US', { ...day, year: 'numeric', ...time }),
    ]), name);
    seen.add(written.join());
  }
  if (process.platform !== 'win32') assert.equal(seen.size, 3, 'the zones differ');
});

test('canSendChatInput rejects whitespace-only text and formatAssistantAnswerCopyText preserves line breaks with readable citations', () => {
  assert.equal(canSendChatInput(''), false);
  assert.equal(canSendChatInput('   \n\t  '), false);
  assert.equal(canSendChatInput('hello'), true);

  const copied = formatAssistantAnswerCopyText(
    'First point [E1].\n\nSecond point [E2].\n\n```js\nconst x = 1;\n```\n\nThird [E3].',
    [
      { evidenceId: 'E1', meetingTitle: 'Launch Sync', startSec: 65 },
      { evidenceId: 'E2', meetingTitle: 'Design Review', startSec: null, kind: 'summary' },
      { evidenceId: 'E3', meetingTitle: 'Retro', startSec: null, sourceType: 'summary' },
    ],
  );
  assert.equal(
    copied,
    'First point [Launch Sync · 01:05].\n\nSecond point [Design Review · Summary].\n\n```js\nconst x = 1;\n```\n\nThird [Retro · Summary].',
  );
});

test('Enter only sends, and only the button stops an answer', () => {
  const action = (trigger, state) => resolveChatSubmitAction({ trigger, ...state });
  assert.equal(action('enter', {}), 'send');
  assert.equal(action('enter', { sending: true }), null);
  assert.equal(action('enter', { repeat: true }), null);
  assert.equal(action('enter', { repeat: true, sending: true }), null);
  assert.equal(action('button', {}), 'send');
  assert.equal(action('button', { sending: true }), 'stop');
});

test('the unload message says what happened to the model', () => {
  assert.deepEqual(describeModelUnload({ unloaded: true }), { message: 'Model unloaded.', tone: 'success' });
  const deferred = describeModelUnload({ unloaded: false, deferred: true, busy: true });
  assert.equal(deferred.tone, 'info');
  assert.match(deferred.message, /will unload when the summary finishes/);
  const busy = describeModelUnload({ unloaded: false, busy: true });
  assert.equal(busy.tone, 'info');
  assert.match(busy.message, /^Couldn’t unload while.*try again/i);
  for (const result of [{ unloaded: false }, null]) assert.equal(describeModelUnload(result).tone, 'error');
});

test('a coded Chat failure gets advice written for Chat', () => {
  const overflow = describeChatFailure('SUMMARY_CONTEXT_OVERFLOW', { type: 'all' });
  assert.match(overflow, /shorter date range/);
  assert.match(overflow, /fewer recordings/);
  const general = describeChatFailure('SUMMARY_CONTEXT_OVERFLOW', { type: 'none' });
  assert.match(general, /new chat/);
  assert.doesNotMatch(general, /recording/);
  assert.match(describeChatFailure('SUMMARY_REQUEST_REJECTED'), /question.*Repair/);
  assert.match(describeChatFailure('SUMMARY_SERVER_ERROR'), /Ask again/);
  for (const code of ['SUMMARY_CONTEXT_OVERFLOW', 'SUMMARY_REQUEST_REJECTED', 'SUMMARY_SERVER_ERROR']) {
    assert.doesNotMatch(describeChatFailure(code, { type: 'all' }), /shorter part|too long|summar/i, code);
  }
  for (const code of ['SUMMARY_RUNTIME_REPAIR_REQUIRED', 'constructor', null, undefined]) assert.equal(describeChatFailure(code), '');
});

test('an answer cut at the length limit says so', () => {
  const answered = { status: 'answered', failureReason: 'length_limit', modelName: 'Qwen' };
  assert.equal(formatAssistantTurnMeta({ ...answered, chatMode: 'general' }), 'Qwen · General chat (no recordings) · Cut off at the length limit');
  assert.equal(formatAssistantTurnMeta({ ...answered, searchedMeetingCount: 1, evidenceCount: 2 }), 'Qwen · Searched 1 recording · 2 matching passages · Cut off at the length limit');
  const notice = buildAssistantNoticeView({ status: 'verification_failed', failureReason: 'length_limit' });
  assert.equal(notice.title, 'This answer reached the length limit.');
  assert.match(notice.detail, /shorter answer/);
  assert.equal(formatAssistantTurnMeta({ status: 'verification_failed', failureReason: 'length_limit' }), '');
});

test('buildSearchedPeriodView says which period was searched and offers the rest', () => {
  const view = (detectedDateFilter, scope = { type: 'all' }, extra = {}) => (
    buildSearchedPeriodView({ role: 'assistant', detectedDateFilter, ...extra }, scope)
  );
  for (const [stored, text] of [
    ['2026-12-01 – 2026-12-05', 'Searched 1 to 5 December 2026 only.'],
    ['2026-11-28 – 2026-12-03', 'Searched 28 November to 3 December 2026 only.'],
    ['2025-12-28 – 2026-01-03', 'Searched 28 December 2025 to 3 January 2026 only.'],
    ['2026-09-05', 'Searched 5 September 2026 only.'],
    ['2026-09-05 – 2026-09-05', 'Searched 5 September 2026 only.'],
    ['2026-09-05 / 2026-09-11', 'Searched 5 September 2026 and 11 September 2026 only.'],
    ['2026-09-01 – 2026-09-02 / 2026-09-05 / 2026-09-11', 'Searched 1 to 2 September 2026, 5 September 2026 and 11 September 2026 only.'],
    // An older chat stored at most 64 characters, and no day is guessed.
    ['2026-09-01 – 2026-09-02 / 2026-09', 'Searched only the dates in your question.'],
    ['2026-02-31', 'Searched only the dates in your question.'],
  ]) assert.deepEqual(view(stored), { text, actionLabel: 'Search everything' }, stored);

  // A filter the user set stays, so the button does not promise everything.
  for (const scope of [{ type: 'selected_meetings', meetingIds: ['m1'] }, { type: 'all', dateFrom: '2026-12-01' }, { type: 'all', tags: ['call'] }]) {
    assert.equal(view('2026-12-01', scope).actionLabel, 'Search without this period');
  }
  assert.equal(view('2026-12-01', { type: 'none' }).actionLabel, '', 'General chat searches nothing');
  assert.equal(view(''), null);
  assert.equal(view(undefined), null, 'an older chat without the field');
  assert.equal(view('2026-12-01', { type: 'all' }, { chatMode: 'general' }), null);
  assert.equal(buildSearchedPeriodView({ role: 'user', detectedDateFilter: '2026-12-01' }), null);
  assert.equal(buildSearchedPeriodView(null), null);
});

test('splitQuotedText finds the quotes, and the translation in brackets after one', () => {
  const isolated = (text) => {
    const parts = splitQuotedText(text);
    assert.equal(parts.map((part) => part.text).join(''), text);
    return parts.filter((part) => part.isolate).map((part) => part.text);
  };
  assert.deepEqual(isolated('He said "Il prezzo è fisso" (The price is fixed) (really).'), ['Il prezzo è fisso', 'The price is fixed']);
  assert.deepEqual(isolated('«یک» و “two”, „drei“, 「四」(four)'), ['یک', 'two', 'drei', '四', 'four']);
  assert.deepEqual(isolated('”två” och »tre» und »vier« and ‘we can’t’ (five) 『六』'), ['två', 'tre', 'vier', 'we can’t', 'five', '六']);
  assert.deepEqual(isolated('« un » et « deux »'), [' un ', ' deux ']);
  for (const plain of ['', 'No quote (here).', 'A 5" and a 6" screen', 'One " mark', '""', "It's Marco's", 'En 5” och en 6” skärm', 'the ‘90s style’', 'It’s Marco’s']) assert.deepEqual(isolated(plain), []);
  assert.deepEqual(splitQuotedText(null), []);
});

test('the hint about the model names it, and only for an answer that carries one', () => {
  const message = { role: 'assistant', modelName: 'Inkling 2 Mini' };
  assert.deepEqual(buildChatLanguageHintView({ ...message, languageHint: 'model_best_in_english' }), {
    hint: 'model_best_in_english', text: 'Inkling 2 Mini works best in English. Answers in other languages may be less accurate or mix in English.',
  });
  assert.equal(buildChatLanguageHintView({ role: 'assistant', languageHint: 'model_language_unstated' }).text,
    'This model may give less accurate answers outside English, or mix in English.');
  const recordings = (...hintLanguages) => buildChatLanguageHintView({ role: 'assistant', languageHint: 'recordings_in_other_language', hintLanguages })?.text;
  assert.equal(recordings('it'), 'These recordings are mostly in Italian. Asking in Italian may find more.');
  assert.equal(recordings('fa', 'de'), 'These recordings are mostly in Persian and German. Asking in those languages may find more.');
  assert.equal(recordings(), undefined);
  for (const other of [message, { ...message, languageHint: 'x' }, { ...message, languageHint: 'constructor' }, null]) assert.equal(buildChatLanguageHintView(other), null);
});

test('a narrowed question says how many of the recordings were read', () => {
  const answered = { status: 'answered', chatMode: 'grounded', evidenceCount: 1 };
  const notice = (message) => buildAssistantNoticeView({ status: 'no_matching_excerpts', ...message }).detail;
  const narrowed = { searchedMeetingCount: 2, scopeMeetingCount: 7 };
  assert.equal(formatAssistantTurnMeta({ ...answered, ...narrowed }), 'Read 2 of 7 recordings · 1 matching passage');
  assert.equal(notice(narrowed), 'Read 2 of 7 recordings');
  // Everything was searched, and an answer saved before the total was kept.
  for (const whole of [{ searchedMeetingCount: 7, scopeMeetingCount: 7 }, { searchedMeetingCount: 7 }]) {
    assert.equal(formatAssistantTurnMeta({ ...answered, ...whole }), 'Searched 7 recordings · 1 matching passage');
    assert.equal(notice(whole), 'Searched 7 recordings');
  }
});
