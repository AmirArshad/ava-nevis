'use strict';

/** History of the fake page with Recently Deleted, and a stand-in for main that keeps the deleted recordings. */

const { loadRendererPage, plain, settle } = require('./renderer-page-helpers');

const entry = (token, fields = {}) => ({
  token, recordingId: `id-${token}`, title: `Title ${token}`, recordedAtIso: '2026-12-14T09:30:00', durationSeconds: 126,
  deletedAtIso: '2026-12-20T10:00:00Z', daysLeft: 12, due: false, sizeBytes: 620, fileCount: 3, hasTranscript: true, hasSummary: false, ...fields,
});
const broken = (token) => ({ token, reason: 'damaged', sizeBytes: null });
const list = (entries, unreadable = []) => ({ success: true, retentionDays: 30, totalBytes: 900, entries, unreadable });
const recording = (id) => ({ id, title: `Title ${id}`, date: '2026-12-14T09:30:00', audioPath: `C:\\r\\${id}.opus`, transcriptionStatus: 'completed' });

/** A promise that the test ends itself. */
function defer() {
  const deferred = {};
  deferred.promise = new Promise((resolve, reject) => Object.assign(deferred, { resolve, reject }));
  return deferred;
}

/** History with the view open. `main` answers from `main.reply` and does what was asked, unless a test says otherwise. */
async function open({
  entries = [], unreadable = [], reply = list(entries, unreadable), meetings = [], isOpen = true, electronAPI = {}, readScript,
} = {}) {
  const main = { reply, meetings, calls: [], toasts: [], listed: 0, historyReads: 0, answers: {}, threads: [] };
  const answer = (name, usual) => async (...args) => {
    main.calls.push([name, ...plain(args)]);
    const given = main.answers[name];
    return given ? given(...args) : usual(...args);
  };
  const take = (tokens) => { main.reply = { ...main.reply, entries: main.reply.entries.filter(({ token }) => !tokens.includes(token)) }; };
  const loaded = loadRendererPage({
    readScript,
    // Short waits end at once, and a message stays open.
    globals: { Event, setTimeout: (run, time) => (time <= 400 ? setImmediate(run) : 0) },
    electronAPI: {
      listMeetings: async () => { main.historyReads += 1; return main.meetings; },
      getMeeting: async (id) => main.meetings.find((meeting) => meeting.id === id),
      buildFileUrl: (file) => `file:///${file}`,
      scanRecordings: async () => ({ added: 0 }),
      listRecentlyDeleted: async () => {
        main.listed += 1;
        if (main.answers.list) return main.answers.list();
        if (main.reply instanceof Error) throw main.reply;
        return main.reply;
      },
      restoreRecentlyDeleted: answer('restore', ({ token }) => {
        const { title } = main.reply.entries.find((item) => item.token === token);
        take([token]);
        return { success: true, token, meetingId: `id-${token}`, idChanged: false, filesRenamed: false, title };
      }),
      deleteRecentlyDeleted: answer('delete', ({ token }) => { take([token]); return { success: true, token, filesLeft: 0 }; }),
      deleteAllRecentlyDeleted: answer('deleteAll', ({ tokens }) => {
        take(tokens);
        return { success: true, deleted: tokens, missing: [], failed: [], filesLeft: 0 };
      }),
      deleteMeeting: answer('move', (id) => {
        const { title } = main.meetings.find((meeting) => meeting.id === id);
        main.meetings = main.meetings.filter((meeting) => meeting.id !== id);
        main.reply = { ...main.reply, entries: [entry(`t${id}`, { recordingId: id, title }), ...main.reply.entries] };
        return { success: true, movedToRecentlyDeleted: true, filesLeft: 0, filesKept: 0, filesShared: 0 };
      }),
      listChatThreads: async () => ({ threads: main.threads }),
      ...electronAPI,
    },
  });
  const { page, byId, document } = loaded;
  const { showAppToast } = page;
  page.showAppToast = (message, variant, time, more) => {
    const toast = { message, variant, time, details: more?.details || '', open: true };
    main.toasts.push(toast);
    const close = showAppToast(message, variant, time, more);
    return () => { toast.open = false; close(); };
  };
  byId('history-tab').classList.add('active');
  document.dispatchEvent = () => true;
  const sidebar = document.createElement('div');
  const search = document.createElement('div');
  search.className = 'sidebar-search';
  search.append(byId('meeting-search'));
  sidebar.append(search, byId('history-tag-filter-bar'), byId('selection-toolbar'), byId('meeting-list'));
  byId('history-tab').append(sidebar);
  document.querySelectorAll = (selector) => byId('meeting-list').querySelectorAll(selector);
  Object.assign(byId('audio-player'), { load() {}, pause() {} });
  await page.loadMeetingHistory();
  main.historyReads = 0;
  const pane = document.querySelector('.history-content');
  const all = (selector) => pane.querySelectorAll(selector);
  const buttons = (label) => all('button').filter((item) => item.textContent === label && !item.hidden);
  const dialog = () => document.body.querySelector('.question-dialog');
  const opened = {
    ...loaded, main, pane, all, dialog, sidebar,
    historyRow: () => sidebar.querySelector('.recently-deleted-link'),
    view: () => pane.querySelector('.recently-deleted'),
    titles: () => all('.recently-deleted-title').map((item) => item.textContent),
    facts: () => all('.recently-deleted-facts').map((item) => item.textContent),
    note: () => pane.querySelector('.recently-deleted-note'),
    button: (label, place = 0) => buttons(label)[place],
    named: (name) => all('button').find((item) => item.getAttribute('aria-label') === name),
    focus: () => { const { activeElement } = document; return activeElement.getAttribute('aria-label') || activeElement.textContent; },
    press: async (button) => { button.focus(); button.click(); await settle(); },
    answer: async (id) => { dialog().querySelectorAll('button').find((item) => item.dataset.answer === id).click(); await settle(); await settle(); },
    row: (id) => byId('meeting-list').querySelector(`.meeting-item[data-id="${id}"]`),
    /** The messages that can be read now: the open error, and what stands under it. */
    shown: () => byId('app-toast').querySelectorAll('.is-shown').map((card) => card.querySelector('.app-toast-text').textContent),
    said: () => main.toasts.map(({ variant, message }) => [variant, message]),
  };
  if (isOpen) { void page.openRecentlyDeleted(); await settle(); }
  return opened;
}

module.exports = { broken, defer, entry, list, open, recording };
