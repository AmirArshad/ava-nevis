'use strict';

// The line under a summary and under an answer of Chat that says an AI wrote it.

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadRendererPage, settle } = require('./renderer-page-helpers');

const AI_LINE = 'Written by AI. It can be wrong, so check important details against the recording.';
const DOCTOR_LINE = 'For health questions, ask your doctor.';
const ALL = { type: 'all', meetingIds: [], dateFrom: null, dateTo: null, tags: [] };

function open() {
  const copied = [];
  const loaded = loadRendererPage();
  loaded.page.navigator.clipboard = { writeText: async (text) => { copied.push(text); } };
  return { ...loaded, copied };
}

const notesIn = (element) => element.querySelectorAll('.ai-note').map((note) => note.textContent);

test('every summary has the line, also an old one, and one of an appointment names the doctor', () => {
  const { page, byId } = open();
  for (const [summary, expected] of [
    [{ template: 'call', modelId: 'm' }, AI_LINE],
    [undefined, AI_LINE],
    [{}, AI_LINE],
    [{ template: 'appointment' }, `${AI_LINE} ${DOCTOR_LINE}`],
    // The tag was changed to Appointment after the summary was made.
    [{ template: 'meeting', tag: 'appointment' }, AI_LINE],
  ]) {
    page.renderSummaryMarkdown('Take the pills.', { meeting: { id: '7', tag: 'appointment', ai: { summary } } });
    assert.deepEqual(notesIn(byId('meeting-summary')), [expected]);
  }
  page.renderSummaryMarkdown('');
  assert.deepEqual(notesIn(byId('meeting-summary')), []);
});

test('a copied summary does not have the line', async () => {
  const { page, run, byId, copied } = open();
  page.setupSummaryActions();
  run("currentMeetingId = '7'");
  page.renderSummaryMarkdown('Take the pills.', { meeting: { id: '7', ai: { summary: { template: 'appointment' } } } });
  byId('copy-summary-btn').click();
  await settle();
  assert.equal(copied.length, 1);
  assert.match(copied[0], /Take the pills\./);
  assert.doesNotMatch(copied[0], /Written by AI|doctor/);
});

test('an answer has the line, and what the app itself says has none', async () => {
  const { page, run, byId, copied } = open();
  const say = (id, status, content, extra = {}) => ({ id, role: 'assistant', status, content, citations: [], ...extra });
  const messages = [
    say('1', 'answered', 'Ship it.'),
    say('2', 'answered', 'A joke.', { chatMode: 'general' }),
    say('3', 'insufficient_evidence', 'The recordings name no date.', { evidenceCount: 2 }),
    say('4', 'insufficient_evidence', 'Not enough matching information in the selected transcripts or summaries to answer that.'),
    say('5', 'insufficient_evidence', ''),
    say('6', 'no_matching_excerpts', 'No matching excerpts were found in the selected recordings for that question.'),
    say('7', 'verification_failed', ''),
  ];
  run(`chatState.activeThread = ${JSON.stringify({ id: 'a', scope: ALL, messages })}`);
  run("chatState.streamingDraft = 'Half an answer'");
  page.renderChatStream();
  const turns = byId('chat-messages').querySelectorAll('.chat-turn-assistant');
  assert.deepEqual(turns.map(notesIn), [[AI_LINE], [AI_LINE], [AI_LINE], [], [], [], []]);
  turns[0].querySelector('.chat-copy-answer-btn').click();
  await settle();
  assert.deepEqual(copied, ['Ship it.']);
});
