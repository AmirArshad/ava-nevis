'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { formatShortLength, formatSpokenLength } = require('../../src/renderer/formatters');
const { loadRendererPage } = require('./renderer-page-helpers');

test('a length is short in the list and has its units for a screen reader', () => {
  const shown = ['0:00', '', '0:45', '24:16', '48:55', '59:40', '62:03', '1:02:03', 'odd'];
  assert.deepEqual(shown.map(formatShortLength), ['', '', '45 s', '24 min', '49 min', '1 h 00', '1 h 02', '1 h 02', '']);
  assert.deepEqual(shown.map(formatSpokenLength), ['', '', '45 seconds', '24 minutes 16 seconds', '48 minutes 55 seconds',
    '59 minutes 40 seconds', '1 hour 2 minutes 3 seconds', '1 hour 2 minutes 3 seconds', '']);
});

/** The entries of the touch menu of a row, as they are handed to it. */
function menuOf(row) {
  const { page, set } = loadRendererPage();
  const asked = [];
  set({ meetings: [{ id: '7', title: 'Standup', transcriptionStatus: row.status === 'failed' ? 'failed' : 'completed' }] });
  page.openRecordingRowMenu = (_, entries) => asked.push(...entries);
  for (const name of ['retryActivityTranscription', 'cancelActivityTranscription', 'deleteMeetingHandler']) page[name] = (id) => asked.push(`${name} ${id}`);
  const item = page.createActivityRow({ key: '7', meetingId: '7', title: 'Standup', chip: '', pacingDetail: '', actions: [], status: 'completed', ...row });
  item.querySelector('.recording-row-more').click();
  return asked;
}

test('the touch menu offers what the row offers, with what a retry uses under it', () => {
  const failed = menuOf({ status: 'failed', chip: 'Couldn’t transcribe', actions: ['retry'], pacingDetail: 'Uses Parakeet v3.' });
  assert.deepEqual(failed.map(({ label, note }) => [label, note]), [['Retry', 'Uses Parakeet v3.'], ['Choose another model', undefined], ['Rename', undefined], ['Delete', undefined]]);
  failed[0].run();
  failed[3].run();
  assert.deepEqual(failed.slice(4), ['retryActivityTranscription 7', 'deleteMeetingHandler 7']);
  const running = menuOf({ status: 'active', chip: 'Transcribing', actions: ['cancel'] });
  assert.deepEqual(running.map(({ label }) => label), ['Cancel']);
});
