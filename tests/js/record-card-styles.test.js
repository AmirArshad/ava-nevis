'use strict';

/** The look of the status chip and of the mute buttons on the Record card, from the style sheets as they load. */

const test = require('node:test');
const assert = require('node:assert/strict');
const { getStyle } = require('./style-cascade-helpers');

const chip = { tag: 'div', classes: ['recording-status'] };
const dot = (...classes) => ({ tag: 'div', id: 'status-indicator', classes: ['status-indicator', ...classes], parent: chip });
const words = (...classes) => ({ tag: 'span', id: 'status-text', classes: [], parent: chip, previous: dot(...classes) });

test('the dot and the words of the chip are amber and still while no audio is recorded, and only then', () => {
  assert.equal(getStyle(dot('recording', 'no-audio')).background, 'var(--amber)');
  assert.equal(getStyle({ ...dot('recording', 'no-audio'), pseudo: 'after' }).content, 'none', 'the pulse is gone');
  assert.equal(getStyle(words('recording', 'no-audio')).color, 'var(--amber)');

  assert.equal(getStyle(dot('recording')).background, 'var(--crimson)');
  assert.equal(getStyle({ ...dot('recording'), pseudo: 'after' }).content, '""');
  assert.equal(getStyle(dot('recording', 'muted')).background, '#f59e0b');
  assert.equal(getStyle(dot()).background, 'var(--text-quaternary)');
  for (const classes of [[], ['recording'], ['recording', 'muted']]) assert.equal(getStyle(words(...classes)).color, undefined);
  assert.equal(getStyle(chip).color, 'var(--text-secondary)');
});
