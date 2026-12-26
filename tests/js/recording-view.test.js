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

test('an open recording offers everything that can be done with it, on Home as in History', () => {
  const { onHome, ...inHistory } = journey('whatItOffers');
  assert.deepEqual(onHome.filter((name) => name !== 'Open in History'), [...inHistory.always, ...inHistory.summary]);
  assert.equal(onHome.length, inHistory.always.length + inHistory.summary.length + 1);
  assert.deepEqual(inHistory, {
    always: [
      'Rename recording', 'Add tag ▾', 'Transcribed with Parakeet', 'Ask in Chat', 'Delete',
      'Previous segment', 'Play', 'Next segment', 'Playback position', 'Playback speed', 'Volume', 'Transcript', 'Summary',
    ],
    transcript: ['Generate summary', 'Copy', 'Export (TXT, MD, SRT, VTT)', 'Hide names'],
    summary: ['Regenerate summary', 'Copy', 'Save'],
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
