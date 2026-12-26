'use strict';

/**
 * The lines of the Record card that are built in script: where they stand, that an empty line
 * holds nothing, that a line with the same words is left alone, and who hears of a new state.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadRendererPage } = require('./renderer-page-helpers');

/** A page with a Record card as index.html has it: head, controls, Activity. */
function open() {
  const loaded = loadRendererPage();
  const { document, page } = loaded;
  const card = document.querySelector('.recording-section');
  for (const name of ['button-icon', 'button-text']) {
    const part = document.createElement('span');
    part.className = name;
    document.getElementById('record-btn').append(part);
  }
  const controls = document.createElement('div');
  controls.className = 'recording-controls-row';
  const headRight = document.querySelector('.recording-header-right');
  headRight.className = 'recording-header-right';
  const tag = document.createElement('div');
  tag.className = 'recording-tag-anchor';
  headRight.append(tag);
  card.append(headRight, controls, document.getElementById('home-activity'));
  return { ...loaded, card, controls, headRight, lines: () => page.ensureRecordCardLines() };
}

test('the lines stand between the controls and Activity, in one order, and the time left leads the head', () => {
  const { card, headRight, lines } = open();
  const built = lines();
  const container = card.children[2];
  assert.deepEqual(card.children.map((child) => child.className || child.id), [
    'recording-header-right', 'recording-controls-row', 'record-card-lines', 'home-activity',
  ]);
  assert.deepEqual(container.children, [built.sourceLoss, built.storage, built.result, built.nextStop]);
  assert.deepEqual(container.children.map((line) => [line.className, line.getAttribute('role')]), [
    ['record-card-line record-source-loss', 'alert'],
    ['record-card-line record-storage-notice', 'alert'],
    ['record-card-line record-result', 'status'],
    ['record-card-line record-next-stop', null],
  ]);
  assert.equal(headRight.children[0], built.timeLeft);
  assert.deepEqual([built.timeLeft.className, built.timeLeft.getAttribute('role')], ['recording-time-left', null]);
  // Every line starts empty, and a second call builds nothing new.
  assert.deepEqual(Object.values(built).map((line) => line.childNodes.length), [0, 0, 0, 0, 0]);
  assert.equal(lines(), built);
  assert.equal(card.children.length, 4);
});

test('a line takes words or nodes, and nothing empties it', () => {
  const { document, page, lines } = open();
  const built = lines();
  page.setRecordCardLine('sourceLoss', 'No microphone audio is arriving.');
  assert.equal(built.sourceLoss.textContent, 'No microphone audio is arriving.');

  const text = document.createElement('span');
  text.textContent = 'Recording saved';
  const button = document.createElement('button');
  page.setRecordCardLine('result', [text, button]);
  assert.deepEqual(built.result.children, [text, button]);

  for (const nothing of [null, undefined, '', []]) {
    page.setRecordCardLine('sourceLoss', 'No microphone audio is arriving.');
    page.setRecordCardLine('sourceLoss', nothing);
    assert.equal(built.sourceLoss.childNodes.length, 0);
  }
  page.setRecordCardLine('result', null);
  assert.equal(built.result.childNodes.length, 0);
  assert.throws(() => page.setRecordCardLine('elsewhere', 'words'), /Unknown Record card line/);
});

test('the same words again leave the line untouched, so that they are announced once', () => {
  const { page, lines } = open();
  const built = lines();
  page.setRecordCardLine('storage', 'Storage is almost full.');
  const first = built.storage.childNodes[0];
  page.setRecordCardLine('storage', 'Storage is almost full.');
  assert.equal(built.storage.childNodes[0], first);
  page.setRecordCardLine('storage', 'Storage is almost full. About 4 minutes left.');
  assert.notEqual(built.storage.childNodes[0], first);
  assert.equal(built.storage.textContent, 'Storage is almost full. About 4 minutes left.');
});

test('setRecordingState tells every listener the state before and after, and one that fails stops nothing', () => {
  const { page, run } = open();
  const heard = [];
  page.onRecordingStateChange(() => { throw new Error('a listener failed'); });
  page.onRecordingStateChange((state, previous) => { heard.push([previous, state, run('recordingState')]); });
  page.setRecordingState('starting');
  page.setRecordingState('recording');
  page.setRecordingState('recording');
  page.setRecordingState('idle');
  assert.deepEqual(heard, [
    ['idle', 'starting', 'starting'], ['starting', 'recording', 'recording'],
    ['recording', 'recording', 'recording'], ['recording', 'idle', 'idle'],
  ]);
});
