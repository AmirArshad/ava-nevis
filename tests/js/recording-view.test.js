'use strict';

/**
 * The open recording in the real page: what it offers, and that going to another page and back loses nothing.
 * Single steps are tested in the files of their feature; only here everything is on one page with one player.
 */

const { before, test } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const path = require('node:path');
const { createElectronTestLaunch } = require('./electron-test-helpers');

let seen;

before(async () => {
  const launch = createElectronTestLaunch(path.join(__dirname, 'recording-view-fixture.js'), { prefix: 'avanevis-recording-view-' });
  try {
    const output = await new Promise((resolve, reject) => {
      const child = spawn(launch.electronBinary, launch.args, { env: launch.env, windowsHide: true });
      const timer = setTimeout(() => child.kill(), 90000);
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (chunk) => { stdout += chunk; });
      child.stderr.on('data', (chunk) => { stderr += chunk; });
      child.on('error', reject);
      child.on('close', () => {
        clearTimeout(timer);
        if (stdout.includes('RECORDING_VIEW_RESULT ')) resolve(stdout);
        else reject(new Error(`No result.\n${stderr}\n${stdout}`));
      });
    });
    seen = JSON.parse(output.split('RECORDING_VIEW_RESULT ')[1]);
  } finally {
    launch.cleanup();
  }
  assert.equal(seen.error, undefined);
});

function journey(name) {
  assert.equal(seen[name].error, undefined, seen[name].error);
  return seen[name];
}

test('an open recording offers everything that can be done with it, openly or in its menu, on Home as in History', () => {
  const all = journey('whatItOffers');
  const top = (tag) => ['Rename recording', tag, 'Transcribed with Parakeet'];
  const player = ['Previous segment', 'Play', 'Next segment', 'Playback position', 'Playback speed', 'Volume'];
  const line = ['Transcript', 'Summary', 'Copy', 'Ask in Chat', 'More actions'];
  const tail = ['Export transcript…'];
  const onHome = (open) => [open[0], 'Open in History', ...open.slice(1)];
  const speakers = ['Edit name for Speaker 1', 'Edit name for Speaker 2', 'Name speakers'];
  const same = (id, expected) => {
    for (const tab of ['transcript', 'summary']) {
      assert.deepEqual(all[id].inHistory[tab], expected[tab], `${id} ${tab} in History`);
      assert.deepEqual(all[id].onHome[tab], { open: onHome(expected[tab].open), menu: expected[tab].menu }, `${id} ${tab} on Home`);
    }
  };

  const withSummary = ['Rename', 'Add tag', ...tail, 'Save summary…', 'Regenerate summary', 'Delete'];
  const open = [...top('Add tag ▾'), ...player, ...line];
  same('r1', {
    transcript: { open: [...open, ...speakers], menu: withSummary },
    summary: { open, menu: withSummary },
  });
  const without = ['Rename', 'Add tag', ...tail, 'Delete'];
  same('r2', {
    transcript: { open: [...open, ...speakers], menu: without },
    summary: { open: [...open, 'Generate summary'], menu: without },
  });
  // No transcript: the way to one stands where it will be, and only there. Nothing to export.
  for (const where of ['inHistory', 'onHome']) {
    const { transcript, summary } = all.r3[where];
    assert.ok(transcript.open.includes('Retry transcription') || transcript.open.includes('Transcribe'), transcript.open.join());
    assert.ok(!summary.open.some((name) => /transcri(be|ption)$/i.test(name)), summary.open.join());
    assert.deepEqual(transcript.menu, ['Rename', 'Add tag', 'Delete']);
    assert.deepEqual(summary.menu, ['Rename', 'Add tag', 'Delete']);
  }
  // A kept transcript: transcribing again is in the menu, in History only.
  assert.deepEqual(all.r4.inHistory.transcript.menu, ['Rename', 'Add tag', ...tail, 'Retry transcription', 'Delete']);
  assert.deepEqual(all.r4.onHome.transcript.menu, ['Rename', 'Add tag', ...tail, 'Delete']);
  for (const where of ['inHistory', 'onHome']) {
    assert.ok(!all.r4[where].transcript.open.includes('Retry transcription'), `r4 ${where}`);
  }
});

test('the menu works by keyboard, closes with whatever takes its place, and Escape then closes the recording on Home', () => {
  assert.deepEqual(journey('menuByKeyboard'), {
    opensWith: [[true, 'Rename', 'true'], [true, 'Rename', 'true'], [true, 'Rename', 'true']],
    moves: ['Add tag', 'Export transcript…', 'Delete', 'Rename', 'Delete', 'Rename', 'Delete'],
    escaped: { open: false, focus: true, prevented: true, reached: 0, recording: 'r2' },
    tabbed: { open: false, focus: true },
    clickedOutside: false, afterPage: false, afterRecording: false,
  });
});

test('Rename and Change tag in the menu use the title field and the tags of the facts row', () => {
  assert.deepEqual(journey('renameAndTagFromTheMenu'), {
    renaming: [true, 'Recording 2', false], focus: 'meeting-tag-btn', second: 'Change tag',
  });
});

test('a delete question or an export window that is closed gives the focus back to the menu button', () => {
  assert.deepEqual(journey('closedQuestions'), { afterDelete: 'recording-menu-btn', afterExport: 'recording-menu-btn', kept: true });
});

test('there is one Copy, and it copies the text of the open tab', () => {
  assert.deepEqual(journey('copyingTheOpenTab'), { counts: [1, 1], summary: true, transcript: true });
});

test('the speaker names are closed until "Name speakers", and stay open over another page', () => {
  assert.deepEqual(journey('openingTheNames'), {
    closed: [false, 'Name speakers', 'false'], open: [true, 'Hide names', 'true'],
    kept: [true, 'Hide names', 'true'], again: [false, 'Name speakers', 'false'],
  });
});

test('"Retry transcription" from the menu says above the transcript that it runs, and is not offered again meanwhile', () => {
  assert.deepEqual(journey('retryingFromTheMenu'), {
    shown: [true, true, 'Transcribing…'], menu: ['Rename', 'Add tag', 'Export transcript…', 'Delete'], focus: 'Rename',
  });
});

test('a summary that is made again from the menu has its Cancel in the Summary tab while it runs', () => {
  assert.deepEqual(journey('regeneratingFromTheMenu'), {
    before: false,
    asked: [true, true, 'Summarizing…'],
    running: [true, 'Summarizing…', false],
    menu: ['Rename', 'Add tag', 'Export transcript…', 'Delete'],
    after: false, focus: 'history-summary-tab-btn',
  });
});

test('a row of Home opens its recording there, on the summary if it has one, and Escape closes what is open step by step', () => {
  assert.deepEqual(journey('openingOnHome'), {
    none: [false, false],
    opened: { page: 'record-tab', focus: 'meeting-title', summary: true, rowMarked: 1, withoutSummary: true },
    places: [30, 30, 30, 30], readAgain: 0, factsFirst: [false, true],
    closed: [false, false], focus: 'r2', inHistory: 0,
  });
});

test('"Open in History" shows the same recording there and is not offered there', () => {
  assert.deepEqual(journey('linkToHistory'), { page: 'history-tab', open: 'r2', focus: 'meeting-title', link: false });
});

test('a recording that plays on Home can be deleted there, and its view goes with it', () => {
  assert.deepEqual(journey('deletingOnHome'), { page: 'record-tab', view: false, paused: true, row: false });
});

test('while Recently Deleted stands in History, Home shows and steps through the recording, and History is silent', () => {
  assert.deepEqual(journey('behindRecentlyDeleted'), { onHome: true, plays: true, behind: false, paused: true });
});

test('a summary that ends after its recording was closed opens nothing', () => {
  assert.deepEqual(journey('summaryAfterClosing'), { page: 'record-tab', open: null });
});

test('the sound, its speed and the marks go on while the person is on other pages, and nothing is read again', () => {
  assert.deepEqual(journey('playing'), {
    away: ['record', 'history', 'chat', 'record', 'settings', 'history'].map((tab) => [tab, false]),
    pauses: 0, rate: 2, sameText: true, marks: true, readOnce: 1,
  });
});

test('looking through both pages keeps the place and what was open, and changes nothing that is stored', () => {
  const { otherCalls, ...view } = journey('readingWithoutAnEdit');
  assert.deepEqual(view, { place: true, engineOpen: true, namesKept: true, summaryOpen: true, same: true });
  assert.deepEqual(otherCalls.filter((name) => !/^(get|check|list)/.test(name)), []);
});

test('a title that is half typed when the person leaves is saved once', () => {
  assert.deepEqual(journey('renaming'), {
    saved: [['r2', { title: 'Hedge and beds' }]], title: 'Hedge and beds', row: 'Hedge and beds',
  });
});

test('a speaker name that is half typed when the person leaves is saved for the text that was shown, in the same colour', () => {
  assert.deepEqual(journey('namingSpeakers'), {
    saved: [['r2', { 'Speaker 1': 'Maya Chen' }]], checked: true, name: 'Maya Chen', sameColour: true, half: 'Maya Chen',
  });
});

test('a summary goes on while the person is on another page and stands there afterwards', () => {
  assert.deepEqual(journey('makingASummary'), { running: true, summary: 'The hedge comes first.', summaryOpen: true });
});
