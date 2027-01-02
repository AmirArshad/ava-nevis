'use strict';

/**
 * "Increase contrast" of the system in the real page: every text, icon, line of a control and focus ring on the main
 * screens, at rest, pointed at, pressed, focused and disabled. See tests/fixtures/electron/more-contrast.js.
 */

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const path = require('node:path');
const test = require('node:test');
const { createElectronTestLaunch } = require('./electron-test-helpers');

async function measure(signal, look, extraArgs = []) {
  const launch = createElectronTestLaunch(path.resolve(__dirname, '../fixtures/electron/more-contrast.js'), { prefix: 'avanevis-more-contrast-', extraArgs: ['--mute-audio', `--look=${look}`, ...extraArgs] });
  try {
    const output = await new Promise((resolve, reject) => {
      const child = spawn(launch.electronBinary, launch.args, { env: launch.env, windowsHide: true });
      signal.addEventListener('abort', () => child.kill('SIGKILL'), { once: true });
      let text = '';
      child.stdout.on('data', (chunk) => { text += chunk; });
      child.stderr.on('data', (chunk) => { text += chunk; });
      child.on('error', reject);
      child.on('close', () => resolve(text));
    });
    const line = output.split(/\r?\n/).find((item) => item.startsWith('MORE_CONTRAST '));
    assert.ok(line, `the page gave no result:\n${output}`);
    const result = JSON.parse(line.slice('MORE_CONTRAST '.length));
    assert.equal(result.error, undefined, result.error);
    return result;
  } finally {
    launch.cleanup();
  }
}

test('with more contrast everything on the main screens reaches its contrast, in both looks', { timeout: 180000 }, async (t) => {
  const looks = ['dark', 'light'];
  const results = await Promise.all(looks.map((look) => measure(t.signal, look)));
  for (const [index, look] of looks.entries()) {
    const { measured, traces } = results[index];
    await t.test(`${look}: text 7 to 1, large text, icons, lines of controls and focus rings 4.5 to 1`, () => {
      for (const [kind, least] of [['text', 10000], ['icon', 3000], ['border', 1000], ['ring', 1000]]) {
        const count = measured.filter((item) => item[2] === kind).length;
        assert.ok(count > least, `only ${count} of ${kind}`);
      }
      const low = measured.filter(([, , , , , ratio, wanted]) => ratio < wanted);
      assert.deepEqual([...new Set(low.map(([screen, state, kind, element, words, ratio]) => `${screen}, ${state}: ${kind} ${element} "${words}" ${ratio}`))].slice(0, 20), []);
    });
    await t.test(`${look}: the traces take the colours again when the setting changes while the app is open`, () => {
      const [more, normal, again] = traces;
      assert.match(more, /; 1$/);
      assert.match(normal, /; 0$/);
      assert.equal(again, more);
    });
  }
});

test('a contrast theme of Windows still shows what is chosen, switched on and filled, also when it is pointed at', { timeout: 120000 }, async (t) => {
  const results = await Promise.all(['dark', 'light'].map((look) => measure(t.signal, look, ['--forced'])));
  for (const { chosen } of results) {
    assert.equal(new Set(chosen.map(([selector]) => selector)).size, 14, 'each kind was in sight');
    assert.deepEqual([...new Set(chosen.filter(([, , isRight]) => !isRight).map(([selector, state]) => `${selector}, ${state}`))], []);
  }
  // Windows showed a white ground when the theme ended in an open app (`2027-01-02`).
  const [dark, light] = ['rgb(16, 18, 20)', 'rgb(236, 239, 244)'];
  assert.deepEqual(results.map(({ grounds }) => grounds), [[dark, light], [light, dark]], 'the page paints its ground after the theme, in the look of the moment');
});
