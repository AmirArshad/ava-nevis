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
  const until = async (done) => { for (let turn = 0; turn < 50 && !done(); turn += 1) await settle(); };
  const field = (speaker) => run('historySpeakers').fields.get(speaker);
  return {
    ...loaded, names, saves, alerts, draw, field, until,
    status: () => [byId('history-speaker-status').textContent, byId('history-speaker-status').classList.contains('is-error')],
    async enter(speaker, name) {
      field(speaker).value = name;
      field(speaker).fire('keydown', { key: 'Enter' });
      const count = saves.length;
      await until(() => saves.length > count);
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

test('an answer that comes after the panel changed does not touch the new panel', async () => {
  const { enter, answer, draw, status, field, run } = panel();
  await enter('Speaker 1', 'Sara');
  draw();
  field('Speaker 1').value = 'typing';
  await answer(0, true);
  assert.deepEqual([field('Speaker 1').value, status(), plain(run('historySpeakers').names)], ['typing', ['', false], {}]);
});
