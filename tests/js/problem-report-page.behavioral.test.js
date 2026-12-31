'use strict';

// "Report" under a summary and under a finished answer, and the two windows behind it.

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadRendererPage, plain, settle } = require('./renderer-page-helpers');

const ALL = { type: 'all', meetingIds: [], dateFrom: null, dateTo: null, tags: [] };

function open({ answer = async () => ({ opened: true }), clipboard } = {}) {
  const asked = [];
  const copied = [];
  const toasts = [];
  const loaded = loadRendererPage({ electronAPI: { openProblemReport: async (...args) => { asked.push(plain(args)); return answer(); } } });
  loaded.page.showAppToast = (message, tone) => toasts.push([message, tone]);
  loaded.page.navigator.clipboard = { writeText: clipboard || (async (text) => { copied.push(text); }) };
  const dialog = () => loaded.document.body.querySelector('.question-dialog');
  return {
    ...loaded, asked, copied, toasts, dialog,
    says: () => dialog() && [dialog().querySelector('h2').textContent, ...dialog().querySelectorAll('p').map((line) => line.textContent)],
    buttons: () => dialog().querySelectorAll('button').map((button) => button.textContent),
    press: async (label) => { dialog().querySelectorAll('button').find((button) => button.textContent === label).click(); await settle(); },
  };
}

const reportsIn = (element) => element.querySelectorAll('.report-link');

test('every summary has Report under it, and an empty place has none', () => {
  const { page, byId } = open();
  page.renderSummaryMarkdown('## Decisions\n\nShip it.', { meeting: { id: '7', ai: { summary: { modelId: 'gemma-4-12b' } } } });
  assert.deepEqual(reportsIn(byId('meeting-summary')).map((link) => [link.textContent, link.type]), [['Report', 'button']]);
  assert.equal(byId('meeting-summary').children.at(-1).querySelectorAll('.report-link').length, 1, 'it stands at the end');
  page.renderSummaryMarkdown('');
  assert.equal(reportsIn(byId('meeting-summary')).length, 0);
});

test('every finished answer has Report, and a notice or an answer that is still written has none', () => {
  const { page, run, byId, asked } = open();
  const answered = (id, extra = {}) => ({ id, role: 'assistant', status: 'answered', content: 'Ship it.', citations: [], modelId: 'gemma-4-12b', ...extra });
  run(`chatState.activeThread = ${JSON.stringify({ id: 'a', scope: ALL, messages: [
    { id: '1', role: 'user', content: 'What?' }, answered('2'), { id: '3', role: 'user', content: 'And?' }, answered('4', { chatMode: 'general', modelId: null }),
    { id: '5', role: 'user', content: 'Who?' }, { id: '6', role: 'assistant', status: 'no_matching_excerpts', content: '', citations: [] },
  ] })}`);
  run("chatState.streamingDraft = 'Half an answer'");
  page.renderChatStream();
  const turns = byId('chat-messages').querySelectorAll('.chat-turn-assistant');
  assert.deepEqual(turns.map((turn) => reportsIn(turn).length), [1, 1, 0]);
  assert.deepEqual(asked, []);
});

test('the window says what the email holds, and only then the draft opens, with the model alone', async () => {
  const { page, byId, asked, says, buttons, press, dialog, document } = open();
  page.renderSummaryMarkdown('Ship it.', { meeting: { id: '7', title: 'Secret', ai: { summary: { modelId: 'gemma-4-12b' } } } });
  const [link] = reportsIn(byId('meeting-summary'));
  link.focus();
  link.click();
  assert.deepEqual(says(), [
    'Report a problem', 'AvaNevis will open a draft to support@avanevis.com.',
    'It includes the app version, your operating system and the model used. No audio or recording text is included.',
    'You can review the email before sending it.',
  ]);
  assert.deepEqual([buttons(), asked], [['Cancel', 'Open email'], []]);
  await press('Cancel');
  assert.deepEqual([dialog(), asked, document.activeElement === link], [null, [], true]);
  link.click();
  await press('Open email');
  assert.deepEqual([dialog(), asked, document.activeElement === link], [null, [[{ modelId: 'gemma-4-12b' }]], true]);
});

test('without a mail program the second window has the address, and Copy address says that it was copied', async () => {
  for (const answer of [async () => ({ opened: false }), async () => { throw new Error('gone'); }]) {
    const { page, says, buttons, press, dialog, copied, document } = open({ answer });
    void page.reportProblem('gemma-4-12b');
    await press('Open email');
    assert.deepEqual(says(), ['No email app found', 'Copy the address and write to us from your email account.', 'support@avanevis.com']);
    assert.deepEqual(buttons(), ['Close', 'Copy address']);
    await press('Copy address');
    assert.deepEqual([copied, buttons(), dialog().querySelector('[role="status"]').textContent], [['support@avanevis.com'], ['Close'], 'Address copied']);
    assert.equal(document.activeElement.textContent, 'Close');
    await press('Close');
    assert.equal(dialog(), null);
  }
});

test('an address that could not be copied stays on the page with its button', async () => {
  const { page, buttons, press, toasts } = open({ answer: async () => ({ opened: false }), clipboard: async () => { throw new Error('no'); } });
  void page.reportProblem(null);
  await press('Open email');
  await press('Copy address');
  assert.deepEqual([buttons(), toasts], [['Close', 'Copy address'], [['Couldn’t copy the address.', 'error']]]);
});
