'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const path = require('node:path');
const { promisify } = require('node:util');
const { createElectronTestLaunch } = require('./electron-test-helpers');

// Text size and window height, in this order. 1.44 is "Zoom in" twice; the strip came once the window was made lower.
const SIZES = [[1.44, 700], [1.44, 800], [1.44, 877], [1.2, 700], [1.5, 800], [1.65, 877], [1.728, 700], [1, 800]];

let measured = null;
/** One start of the page for all tests. */
function measure() {
  measured ??= (async () => {
    const launch = createElectronTestLaunch(path.join(__dirname, 'text-place-renderer-fixture.js'), { prefix: 'avanevis-text-place-' });
    try {
      const { stdout } = await promisify(execFile)(launch.electronBinary, launch.args, {
        env: { ...launch.env, AVANEVIS_TEST_SIZES: JSON.stringify(SIZES) }, windowsHide: true, timeout: 50_000,
      }).catch((error) => error);
      const answer = /TEXT_PLACE_RESULT (.*)/.exec(stdout || '');
      assert.ok(answer, 'the page answered');
      const result = JSON.parse(answer[1]);
      assert.equal(result.error, undefined);
      return result;
    } finally {
      launch.cleanup();
    }
  })();
  return measured;
}

test('the words of a button stand in its middle, also in a font whose letters stand low in their line', { timeout: 60_000 }, async () => {
  const { buttons } = await measure();
  for (const [name, { low }] of Object.entries(buttons)) assert.ok(Math.abs(low) <= 0.75, `${name}: ${low.toFixed(2)} px below the middle`);
  // As high as the line and the padding were before: 16.25 + 2 x 7, 14.4 + 2 x 6 and the borders.
  const heights = { normal: 32.25, small: 28.4, primary: 28.4, kept: 34, attention: 28.4, manageModels: 18.4 };
  for (const [name, height] of Object.entries(heights)) assert.ok(Math.abs(buttons[name].height - height) <= 0.6, `${name}: ${buttons[name].height} px high`);
});

test('no text shows below the pinned "Show all changes" row, whatever the text size', { timeout: 60_000 }, async () => {
  const { notes } = await measure();
  assert.equal(notes.length, SIZES.length);
  for (const { zoom, height, above, below } of notes) {
    assert.ok(above > 0, `the notes are painted above the row at ${zoom} and ${height}`);
    assert.equal(below, 0, `rows of text below it at ${zoom} and ${height}`);
  }
});
