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
  assert.equal(getStyle(dot('recording', 'muted')).background, 'var(--warn)');
  assert.equal(getStyle(dot()).background, 'var(--text-quaternary)');
  for (const classes of [[], ['recording'], ['recording', 'muted']]) assert.equal(getStyle(words(...classes)).color, undefined);
  assert.equal(getStyle(chip).color, 'var(--text-secondary)');
});

const card = { tag: 'div', id: 'audio-visualizer', classes: ['audio-visualizer'] };
/** A mute button as the page builds it, with its icon and its label. */
function muteButton(...classes) {
  const track = { tag: 'div', classes: ['visualizer-track'], parent: card };
  const button = {
    tag: 'button', classes: ['track-label', 'track-mute-btn', ...classes], parent: track,
    states: ['is-unavailable', 'is-pending'].some((name) => classes.includes(name)) ? [':disabled'] : [],
  };
  const icon = (name) => ({ tag: 'svg', classes: [name], parent: button });
  return {
    button: getStyle(button),
    icons: ['icon-unmuted', 'icon-muted'].map((name) => getStyle(icon(name)).display),
    label: getStyle({ tag: 'span', classes: ['track-mute-action'], parent: button }),
  };
}

test('the label of a source that is not available can be read whole', () => {
  const { button, icons, label } = muteButton('is-unavailable');
  assert.deepEqual([button.color, button.opacity], ['var(--text-secondary)', '1'], 'dimmed once, by its color');
  assert.deepEqual(icons, ['none', 'none'], 'the label has the room of the icon');
  // In a wider font it goes on in a second line, for which the button grows.
  assert.deepEqual([button['white-space'], label['white-space'], button.height], ['normal', undefined, 'auto']);
  assert.equal(button.cursor, 'not-allowed');
});

test('the mute buttons that can be used, are muted or wait look as before', () => {
  const look = (...classes) => {
    const { button, icons } = muteButton(...classes);
    return [button.color, button.opacity, button['white-space'], ...icons];
  };
  assert.deepEqual(look(), ['var(--text-secondary)', undefined, 'nowrap', undefined, 'none']);
  assert.deepEqual(look('is-muted'), ['var(--crimson)', undefined, 'nowrap', 'none', 'block']);
  assert.deepEqual(look('is-pending'), ['var(--text-secondary)', 'var(--faded-strength, 0.7)', 'nowrap', undefined, 'none']);
});
