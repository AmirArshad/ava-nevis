'use strict';

/** What Chat and the recording tags say when something fails: plain words, the raw text in the log and behind Details. */

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadRendererPage, settle } = require('./renderer-page-helpers');

const fromMain = (channel, text) => new Error(`Error invoking remote method '${channel}': Error: ${text}`);
const PYTHON = 'Traceback (most recent call last):\n  File "C:\\Users\\Robin\\AvaNevis\\backend\\chat.py", line 9\nRuntimeError: boom';
const SHOWN = 'Traceback (most recent call last):\n  File "~\\AvaNevis\\backend\\chat.py", line 9\nRuntimeError: boom';
const fails = (channel, text = PYTHON) => async () => { throw fromMain(channel, text); };

function open(api = {}) {
  const said = { toasts: [], log: [] };
  const listeners = {};
  const listen = (name) => (callback) => { listeners[name] = callback; return () => {}; };
  const view = loadRendererPage({
    electronAPI: {
      listChatThreads: async () => ({ threads: [] }),
      onHistoryQaModelState: listen('model'),
      onHistoryQaProgress: listen('progress'),
      ...api,
    },
  });
  view.page.showAppToast = (message, variant, _time, more) => { said.toasts.push([variant, message, more?.details || '']); return () => {}; };
  view.page.addLog = (message) => { said.log.push(message); };
  return { ...view, said, listeners, state: () => view.run('chatState') };
}

const only = (view) => { assert.equal(view.said.toasts.length, 1, JSON.stringify(view.said.toasts)); return view.said.toasts.pop(); };

test('a chat that cannot be read, deleted or re-scoped is told in a sentence of its own', async () => {
  const view = open({
    getChatThread: fails('get-chat-thread'), deleteChatThread: fails('delete-chat-thread'),
    updateChatThreadScope: fails('update-chat-thread-scope'),
  });
  view.page.confirm = () => true;
  await view.page.selectChatThread('t1');
  assert.deepEqual(only(view), ['error', 'This chat could not be loaded. Try again.', SHOWN]);
  assert.ok(view.said.log.includes(`This chat could not be loaded. Try again. (${SHOWN})`));

  await view.page.deleteChatThreadWithConfirm('t1', 'Title');
  assert.deepEqual(only(view), ['error', 'This chat could not be deleted. Try again.', SHOWN]);

  view.state().activeThread = { id: 't1', messages: [], scope: { type: 'all' } };
  await view.page.applyChatScope({ type: 'none' });
  assert.deepEqual(only(view), ['error', 'The recordings that this chat searches could not be changed. Try again.', SHOWN]);
});

/** Gives the chat t1 a new name in the list, as with Enter. */
async function rename(view) {
  Object.assign(view.state(), { threads: [{ id: 't1', title: 'Old', updatedAt: '2026-12-20T10:00:00Z' }], editingThreadId: 't1' });
  view.page.renderChatThreadSidebar();
  const form = view.byId('chat-thread-list').querySelector('.chat-thread-rename-form');
  form.querySelector('.chat-thread-rename-input').value = 'New';
  form.fire('submit');
  await settle();
  return view.byId('chat-thread-list').querySelector('.chat-thread-item-title')?.textContent;
}

test('a chat that cannot be renamed says so in plain words and keeps its old name', async () => {
  for (const [raw, sentence, details] of [
    [PYTHON, 'This chat could not be renamed. Try again.', SHOWN],
    ['ENOSPC: no space left on device, write', 'The disk is full. Free some space, then try again.', 'ENOSPC: no space left on device, write'],
    ["EPERM: operation not permitted, rename 'a'", 'A file could not be opened. Close other programs that may use it, then try again.',
      "EPERM: operation not permitted, rename 'a'"],
    ["ENOENT: no such file or directory, open 'a'", 'A file that Chat needs was not found. Restart AvaNevis, then try again.',
      "ENOENT: no such file or directory, open 'a'"],
  ]) {
    const view = open({ renameChatThread: fails('rename-chat-thread', raw) });
    assert.equal(await rename(view), 'Old');
    assert.deepEqual(only(view), ['error', sentence, details]);
    assert.ok(view.said.log.includes(`${sentence} (${details})`));
  }
});

test('a chat that was renamed is not said to have failed when only the list cannot be read again', async () => {
  const view = open({ renameChatThread: async () => ({ thread: {} }), listChatThreads: fails('list-chat-threads') });
  await rename(view);
  assert.deepEqual(only(view), ['error', 'The list of chats could not be refreshed. Open Chat again to reload it.', SHOWN]);
});

test('a full disk, a denied file and a missing file have their sentence in Chat', async () => {
  for (const [raw, sentence] of [
    ['[Errno 28] No space left on device', 'The disk is full. Free some space, then try again.'],
    ["EPERM: operation not permitted, unlink 'a'", 'A file could not be opened. Close other programs that may use it, then try again.'],
    ["ENOENT: no such file or directory, open 'a'", 'A file that Chat needs was not found. Restart AvaNevis, then try again.'],
  ]) {
    const view = open({ getChatThread: fails('get-chat-thread', raw) });
    await view.page.selectChatThread('t1');
    assert.deepEqual(only(view), ['error', sentence, raw]);
  }
});

test('a question that fails does not show the raw text, and keeps what main refuses in plain words', async () => {
  let text = PYTHON;
  const view = open({ askHistory: async () => { throw fromMain('ask-history', text); } });
  await view.page.sendChatQuestionText('What was decided?');
  await settle();
  assert.deepEqual(only(view), ['error', 'Chat could not answer. Ask again.', SHOWN]);

  for (text of [
    'A recording used for this answer changed. Please ask again.',
    'A chat can use at most 5,000 selected recordings. Choose fewer, or choose all recordings.',
  ]) {
    await view.page.sendChatQuestionText('What was decided?');
    await settle();
    assert.deepEqual(only(view), ['error', text, '']);
  }
});

test('the error that the progress of a question carries is not shown while it waits', async () => {
  let fail;
  const view = open({ askHistory: () => new Promise((_, reject) => { fail = reject; }) });
  view.page.setupChatWorkspace();
  const sending = view.page.sendChatQuestionText('What was decided?');
  await settle();
  view.listeners.progress({ phase: 'error', message: PYTHON });
  assert.doesNotMatch(view.byId('chat-progress-text').textContent, /Traceback/);
  assert.doesNotMatch(String(view.state().progress?.message), /Traceback/);
  fail(fromMain('ask-history', PYTHON));
  await sending;
});

test('a tag that cannot be saved says so in plain words', async () => {
  for (const [raw, sentence, details] of [
    [PYTHON, 'The tag could not be changed. Try again.', SHOWN],
    ['[Errno 28] No space left on device', 'The disk is full. Free some space, then change the tag again.', '[Errno 28] No space left on device'],
    ["[WinError 32] in use: 'a'", 'The tag could not be saved. Close other programs that may use the list of recordings, then try again.', "[WinError 32] in use: 'a'"],
    ["ENOENT: no such file, open 'a'", 'The tag could not be saved, because a file was not found. Refresh History, then try again.', "ENOENT: no such file, open 'a'"],
  ]) {
    const view = open({ updateMeeting: fails('update-meeting', raw) });
    await view.page.commitMeetingTagChange('1', 'other');
    assert.deepEqual(only(view), ['error', sentence, details]);
    assert.ok(view.said.log.includes(`${sentence} (${details})`));
  }
});

test('after two quick tag changes of which the second fails, the page shows the tag that is stored', async () => {
  const stored = { id: '1', title: 'A', tag: 'meeting', transcriptionStatus: 'completed' };
  const answers = [];
  const view = open({
    updateMeeting: (id, { tag }) => new Promise((resolve, reject) => { answers.push({ tag, resolve, reject }); }),
    listMeetings: async () => [{ ...stored }],
  });
  view.set({ meetings: [{ ...stored }], currentMeetingId: '1' });
  const changes = ['lecture', 'interview'].map((tag) => view.page.commitMeetingTagChange('1', tag));
  stored.tag = 'lecture';
  answers[0].resolve({ ...stored });
  answers[1].reject(fromMain('update-meeting', PYTHON));
  await Promise.all(changes);
  await settle();
  assert.deepEqual([view.run('meetings')[0].tag, view.byId('meeting-tag-btn-label').textContent], ['lecture', 'Lecture / Study']);
  assert.equal(view.said.toasts.length, 1);
});
