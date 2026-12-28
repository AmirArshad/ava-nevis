'use strict';

/** Saving the names of speakers in the open recording: what is sent, and what is said about a name that is not stored. */

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadRendererPage, plain, settle } = require('./renderer-page-helpers');
const { parseTranscriptMarkdownSegments } = require('../../src/renderer/history-detail-helpers');

const MEETING = {
  id: '7', title: 'Standup', transcriptionStatus: 'completed', transcriptionResult: { attemptId: 'attempt-1' },
  transcript: '**[00:00 - 00:02]** **Speaker 1:**\nHi.\n\n**[00:02 - 00:04]** **Speaker 2:**\nYes.\n',
};
const LOST = 'Could not save the name for Speaker 1. Press Enter to try again or Escape to restore it.';

/** The panel of a recording. `saves` holds each call; `answer` stores the names or refuses them. */
function panel(stored = {}) {
  const names = { ...stored };
  const saves = [];
  const alerts = [];
  const withNames = () => ({ ...MEETING, ai: { diarization: { status: 'completed', speakerNames: { ...names } } } });
  const loaded = loadRendererPage({
    globals: { crypto: globalThis.crypto, TextEncoder, Event },
    electronAPI: { updateMeeting: (id, change) => new Promise((resolve, reject) => { saves.push({ change: plain(change), resolve, reject }); }) },
  });
  const { page, set, run, byId } = loaded;
  page.document.dispatchEvent = () => {};
  page.showRecordingAlert = (text) => { alerts.push(text); };
  set({ meetings: [withNames()], currentMeetingId: '7' });
  const draw = () => page.renderHistorySpeakers(withNames(), parseTranscriptMarkdownSegments(MEETING.transcript));
  draw();
  page.openHistorySpeakerPanel();
  const until = async (done) => { for (let turn = 0; turn < 50 && !done(); turn += 1) await settle(); };
  // The transcript hash is made on another thread, which can take a while on a busy computer.
  const untilSaved = async (count) => { for (const end = Date.now() + 10000; saves.length <= count && Date.now() < end;) await settle(); };
  const field = (speaker) => run('historySpeakers').fields.get(speaker);
  return {
    ...loaded, names, saves, alerts, draw, field, until,
    status: () => [byId('history-speaker-status').textContent, byId('history-speaker-status').classList.contains('is-error')],
    async enter(speaker, name) {
      field(speaker).value = name;
      field(speaker).fire('keydown', { key: 'Enter' });
      const count = saves.length;
      await untilSaved(count);
    },
    async answer(index, ok) {
      if (ok) {
        Object.assign(names, saves[index].change.speakerNames);
        saves[index].resolve(withNames());
      } else saves[index].reject(new Error('locked'));
      await settle(); await settle();
    },
  };
}

test('a name that could not be saved stays told while another name saves, and when the recording is left', async () => {
  const { page, run, byId, enter, answer, status, alerts, field, names } = panel();
  await enter('Speaker 1', 'Sara');
  await answer(0, false);
  assert.deepEqual(status(), [LOST, true]);
  await enter('Speaker 2', 'Omid');
  assert.deepEqual(status(), [LOST, true], 'also while the other one is saved');
  await answer(1, true);
  assert.deepEqual(status(), [LOST, true]);
  field('Speaker 2').value = 'x';
  field('Speaker 2').fire('keydown', { key: 'Escape' });
  assert.deepEqual([field('Speaker 2').value, status()], ['Omid', [LOST, true]], 'Escape in another field does not forget it');
  assert.deepEqual([field('Speaker 1').value, names], ['Sara', { 'Speaker 2': 'Omid' }]);

  run('meetings').push({ id: '8', title: 'Other' });
  byId('audio-player').load = () => {};
  page.refreshMeetingDetails = async () => {};
  await page.selectMeeting('8');
  assert.deepEqual(alerts, ['Could not save the name “Sara” for Speaker 1 in “Standup”. Open the recording and enter it again.']);
});

test('a second try that saves the name, or Escape in its field, ends the error', async () => {
  const { page, run, enter, answer, status, alerts, field } = panel();
  await enter('Speaker 1', 'Sara');
  await answer(0, false);
  await enter('Speaker 1', 'Sara');
  await answer(1, true);
  assert.deepEqual(status(), ['Speaker name saved.', false]);
  await enter('Speaker 1', 'Mina');
  await answer(2, false);
  field('Speaker 1').fire('keydown', { key: 'Escape' });
  assert.deepEqual([field('Speaker 1').value, status()], ['Sara', ['', false]]);
  run('historySpeakers').reportLostNames();
  page.clearHistorySpeakers();
  assert.deepEqual(alerts, []);
});

test('several names that could not be saved are told in one message, also when the panel is drawn again', async () => {
  const both = 'Could not save these speaker names in “Standup”: Speaker 1 “Sara”, Speaker 2 (no name). Open the recording and enter them again.';
  const { enter, answer, draw, alerts, status } = panel({ 'Speaker 2': 'Omid' });
  await enter('Speaker 1', 'Sara');
  await enter('Speaker 2', '');
  await answer(0, false);
  await answer(1, false);
  assert.match(status()[0], /for Speaker 1, Speaker 2\./);
  draw();
  assert.deepEqual([alerts, status()], [[both], ['', false]]);

  // The saves end only after their panel is gone.
  await enter('Speaker 1', 'Sara');
  await enter('Speaker 2', '');
  draw();
  await answer(2, false);
  assert.equal(alerts.length, 1, 'the other one is still on its way');
  await answer(3, false);
  assert.deepEqual([alerts, status()], [[both, both], ['', false]]);

  // One failed before and the other one after.
  await enter('Speaker 1', 'Sara');
  await enter('Speaker 2', '');
  await answer(4, false);
  draw();
  assert.equal(alerts.length, 2, 'the other one is still on its way');
  await answer(5, false);
  assert.deepEqual([alerts, status()], [[both, both, both], ['', false]]);
});

test('Escape during a save shows the name that is being stored', async () => {
  const { enter, answer, field, status, names } = panel({ 'Speaker 1': 'Sara' });
  await enter('Speaker 1', 'Mina');
  field('Speaker 1').value = 'Mina K';
  field('Speaker 1').fire('keydown', { key: 'Escape' });
  assert.deepEqual([field('Speaker 1').value, status()], ['Mina', ['Saving speaker name…', false]]);
  await answer(0, true);
  assert.deepEqual([field('Speaker 1').value, names['Speaker 1'], status()], ['Mina', 'Mina', ['Speaker name saved.', false]]);
});

test('a name is saved alone, for the transcript and the attempt that were shown', async () => {
  const { enter, saves } = panel({ 'Speaker 2': 'Mina' });
  await enter('Speaker 1', 'Omid');
  assert.deepEqual([saves[0].change.speakerNames, saves[0].change.expectedTranscriptionAttemptId], [{ 'Speaker 1': 'Omid' }, 'attempt-1']);
  assert.match(saves[0].change.expectedSourceTranscriptHash, /^sha256:/);
});

test('Enter that ends a word of an input method saves no half name', async () => {
  const { field, saves, until } = panel();
  field('Speaker 1').value = 'に';
  field('Speaker 1').fire('keydown', { key: 'Enter', isComposing: true });
  await until(() => saves.length);
  assert.deepEqual(saves, []);
});

test('a name that is stored after the panel was drawn again is in the new panel', async () => {
  const view = panel({ 'Speaker 2': 'Omid' });
  const { enter, answer, draw, field, status, saves, until } = view;
  await enter('Speaker 1', 'Sara');
  draw();
  assert.equal(field('Speaker 1').value, 'Sara', 'what was typed stays');
  const unnamed = () => view.byId('history-speaker-unnamed').textContent;
  assert.equal(unnamed(), '1 without a name');
  await answer(0, true);
  assert.deepEqual([field('Speaker 1').value, field('Speaker 2').value, status()], ['Sara', 'Omid', ['', false]]);
  assert.equal(unnamed(), '');
  field('Speaker 1').value = 'x';
  field('Speaker 1').fire('keydown', { key: 'Escape' });
  assert.equal(field('Speaker 1').value, 'Sara', 'Escape restores what is stored');
  field('Speaker 1').fire('blur', {});
  await until(() => saves.length > 1);
  assert.equal(saves.length, 1, 'and there is nothing to store');
});

test('a name that is stored late does not touch what was typed or failed in the new panel', async () => {
  const view = panel();
  const { enter, answer, draw, field, status, saves } = view;
  await enter('Speaker 1', 'Sara');
  draw();
  field('Speaker 1').value = 'typing';
  await answer(0, true);
  assert.equal(field('Speaker 1').value, 'typing');
  field('Speaker 1').fire('keydown', { key: 'Escape' });
  assert.equal(field('Speaker 1').value, 'Sara');

  // A newer name is on its way in the new panel, and then it fails.
  await enter('Speaker 1', 'Mina');
  draw();
  await enter('Speaker 1', 'Omid');
  await answer(1, true);
  assert.deepEqual([field('Speaker 1').value, saves.length], ['Omid', 3]);
  await answer(2, false);
  assert.deepEqual([field('Speaker 1').value, status()], ['Omid', [LOST, true]]);
  field('Speaker 1').fire('keydown', { key: 'Escape' });
  assert.equal(field('Speaker 1').value, 'Mina');
});

test('a failure in the new panel stays when an older name is stored', async () => {
  const { enter, answer, draw, field, status } = panel({ 'Speaker 1': 'Sara' });
  await enter('Speaker 1', 'Mina');
  draw();
  await enter('Speaker 1', 'Omid');
  await answer(1, false);
  field('Speaker 1').value = 'Sara';
  await answer(0, true);
  assert.deepEqual([field('Speaker 1').value, status()], ['Sara', [LOST, true]]);
});

test('a name that is stored late does not go to another recording or another transcript', async () => {
  for (const other of [{ id: '8' }, { transcriptionResult: { attemptId: 'attempt-2' } }]) {
    const { page, enter, answer, field, run } = panel();
    await enter('Speaker 1', 'Sara');
    page.renderHistorySpeakers({ ...MEETING, ...other }, parseTranscriptMarkdownSegments(MEETING.transcript));
    await answer(0, true);
    assert.deepEqual([field('Speaker 1').value, plain(run('historySpeakers').names)], ['', {}]);
  }
});

test('the button counts the speakers, and closing the panel stores a typed name also when no field tells that it was left', async () => {
  const { byId, field, saves, answer, page, run, until, status } = panel();
  const [button, box] = [byId('history-speaker-toggle'), byId('history-speaker-bar')];
  assert.deepEqual([byId('history-speaker-count').textContent, byId('history-speaker-unnamed').textContent], ['2 speakers', '2 without a name']);
  assert.deepEqual([button.hidden, button.getAttribute('aria-expanded'), box.hidden], [false, 'true', false]);
  field('Speaker 1').value = '  Sara ';
  button.click();
  assert.deepEqual([button.getAttribute('aria-expanded'), box.hidden], ['false', true]);
  await until(() => saves.length);
  assert.deepEqual(saves.map(({ change }) => change.speakerNames), [{ 'Speaker 1': 'Sara' }]);
  await answer(0, true);
  assert.equal(byId('history-speaker-unnamed').textContent, '1 without a name');
  button.click();
  assert.deepEqual([box.hidden, status()], [false, ['', false]], 'the word about the last save is not there again');
  page.activateHistoryDetailTab('summary');
  assert.equal(button.hidden, true, 'the summary has no speakers');
  page.activateHistoryDetailTab('transcript');
  assert.equal(button.hidden, false);
  run('clearHistorySpeakers()');
  assert.equal(button.hidden, true);
});

test('a name that cannot be stored after the panel closed is told once, and waits in its field', async () => {
  const { byId, field, saves, answer, until, alerts, status } = panel();
  const button = byId('history-speaker-toggle');
  field('Speaker 1').value = 'Sara';
  button.click();
  await until(() => saves.length);
  await answer(0, false);
  assert.deepEqual(alerts, ['Could not save the name “Sara” for Speaker 1 in “Standup”. Open the recording and enter it again.']);
  button.click();
  assert.deepEqual([field('Speaker 1').value, status()], ['Sara', [LOST, true]]);
  // Closing tries once more, and a second failure is said again.
  button.click();
  await until(() => saves.length > 1);
  await answer(1, false);
  assert.equal(alerts.length, 2);
});

test('Escape takes back what was typed first, then closes the panel and gives the focus back', async () => {
  const view = panel({ 'Speaker 1': 'Sara' });
  const { byId, field, saves, document } = view;
  const [button, box] = [byId('history-speaker-toggle'), byId('history-speaker-bar')];
  field('Speaker 1').value = 'Sar';
  assert.equal(field('Speaker 1').fire('keydown', { key: 'Escape' }).stopped, true);
  assert.deepEqual([field('Speaker 1').value, box.hidden], ['Sara', false]);
  const second = field('Speaker 1').fire('keydown', { key: 'Escape' });
  assert.equal(second.stopped, false);
  assert.equal(box.fire('keydown', { key: 'Escape' }).stopped, true);
  assert.deepEqual([box.hidden, document.activeElement === button, saves.length], [true, true, 0]);
});

test('a transcript that is drawn again while a name is typed keeps the panel and the field open', async () => {
  const { byId, field, saves, answer, draw, until, document } = panel();
  document.activeElement = field('Speaker 1');
  field('Speaker 1').value = 'Sa';
  draw();
  assert.equal(byId('history-speaker-bar').hidden, false);
  assert.equal(document.activeElement, field('Speaker 1'));
  await until(() => saves.length);
  await answer(0, true);
  assert.equal(field('Speaker 1').value, 'Sa');
});
