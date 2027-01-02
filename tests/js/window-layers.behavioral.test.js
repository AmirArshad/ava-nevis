'use strict';

/**
 * Messages and the downloads list over the windows of the page, on the real page with real keys and
 * presses: what can be reached, what Escape closes, where the focus goes and what is read out.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const path = require('node:path');
const { createElectronTestLaunch } = require('./electron-test-helpers');

function runPage(t) {
  const launch = createElectronTestLaunch(path.join(__dirname, 'window-layers-fixture.js'), { prefix: 'avanevis-window-layers-' });
  t.after(() => launch.cleanup());
  return new Promise((resolve, reject) => {
    const child = spawn(launch.electronBinary, launch.args, { env: launch.env, windowsHide: true, signal: t.signal });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', (code) => {
      const line = stdout.split(/\r?\n/).find((text) => text.startsWith('WINDOW_LAYERS_RESULT '));
      if (!line) reject(new Error(`exit ${code}\n${stderr}${stdout}`));
      else resolve(JSON.parse(line.slice('WINDOW_LAYERS_RESULT '.length)));
    });
  });
}

test('messages and the downloads list work over windows and stand as before without one', { timeout: 120000 }, async (t) => {
  const result = await runPage(t);
  assert.equal(result.error, undefined);
  const has = (stops, ...names) => names.filter((name) => !stops.includes(name));

  await t.test('without a window the list stands by its button, also after a resize', () => {
    for (const place of [result.wide, result.resized]) {
      assert.ok(Math.abs(place.rightOfList - place.rightOfButton) < 1, JSON.stringify(place));
      assert.ok(Math.abs(place.gap - 8) < 1.5, JSON.stringify(place));
    }
    assert.notEqual(result.wide.width, result.resized.width);
  });

  await t.test('without a window Tab goes from the button through the list and on', () => {
    const { afterButton, intoList, backOut, through } = result.keyboardWithoutWindow;
    assert.deepEqual([intoList, backOut], [['downloads-popover-close'], ['downloads-indicator-trigger']]);
    assert.equal(through.at(-1), afterButton, through.join(', '));
  });

  await t.test('over Import they can be pressed, reached by Tab and read', () => {
    assert.deepEqual(result.hit, [true, true]);
    assert.deepEqual(has(result.importStops, 'Dismiss message', 'Details', 'downloads-popover-close', 'import-audio-submit', 'import-audio-cancel'), []);
    assert.equal(result.importStops.includes('body'), false, result.importStops.join(', '));
    assert.deepEqual(result.accessibility, { alert: true, behind: false });
    assert.equal(result.sameRegions, true);
  });

  await t.test('Escape closes the list, then what has the focus', () => {
    const { escapeWithList: list, escapeInMessage: message, escapeInWindow: window } = result;
    assert.deepEqual([list.list, list.importOpen, list.focusIn, Boolean(list.message)], [false, true, 'import-audio-modal', true]);
    assert.deepEqual([message.message, message.importOpen, message.focusIn], ['', true, 'import-audio-modal']);
    assert.deepEqual([window.importOpen, Boolean(window.message)], [false, true]);
  });

  await t.test('closing by mouse leaves the focus in the window', () => {
    assert.deepEqual([result.closedList.list, result.closedList.focusIn], [false, 'import-audio-modal']);
    assert.deepEqual([result.dismissed.message, result.dismissed.focusIn], ['', 'import-audio-modal']);
  });

  await t.test('a question over Import reaches them too, and both unlock in order', () => {
    assert.deepEqual(has(result.questionStops, 'Keep', 'Replace', 'Dismiss message'), []);
    assert.deepEqual([result.afterQuestion.questionOpen, result.afterQuestion.importOpen], [false, true]);
    assert.deepEqual([result.windowUsable, result.unlocked], [true, true]);
  });

  await t.test('the recovery question waits until Import has closed', () => {
    assert.deepEqual([result.recoveryOverImport, result.recoveryAfterImport], [false, true]);
  });

  await t.test('of windows over one another the newest can be used, then the one that is left', () => {
    const only = (id) => ({ top: id, pageLocked: true, free: [id] });
    const none = { top: 'page', pageLocked: false, free: [] };
    const IMPORT = 'import-audio-modal';
    const ASKED = 'parakeet-pre-record-modal';
    assert.deepEqual(result.orders.importOverSetUpQuestion, [only(IMPORT), only(ASKED)]);
    assert.equal(result.orders.focusStays, true);
    assert.deepEqual(result.orders.setUpOverSetUpQuestion, [only('onboarding-wizard-modal'), only(ASKED), none]);
    assert.deepEqual(result.orders.lowerFirst, [only('question'), none]);
    assert.deepEqual(result.orders.importOverRecovery, [only('recording-recovery-modal'), only(IMPORT), only('recording-recovery-modal'), none]);
  });

  await t.test('over Retranscribe everything can be reached, and Escape closes one thing at a time', () => {
    const only = (id) => ({ top: id, pageLocked: true, free: [id] });
    assert.deepEqual(result.orders.retranscribe, [only('retranscribe-window'), only('question'), only('retranscribe-window'), { top: 'page', pageLocked: false, free: [] }]);
    assert.deepEqual(has(result.retranscribeStops, 'Dismiss message', 'downloads-popover-close', 'retranscribe-close', 'retranscribe-language'), []);
    assert.equal(result.retranscribeStops.includes('body'), false, result.retranscribeStops.join(', '));
    assert.match(result.retranscribeKeys[0], /^parakeet-tdt-0\.6b-v3 radio$/);
    assert.match(result.retranscribeKeys[1], /^tinyasr-\S+ radio$/, 'an arrow key takes the next model and keeps the focus');
    const names = result.retranscribeNames;
    for (const name of [/^dialog: Retranscribe \| Lantern workshop · .*18 minutes 42 seconds/, /^combobox: Language/, /^radiogroup: Model/,
      /^radio: Parakeet v3 Recommended Recognizes 25 European languages automatically/]) assert.ok(names.some((text) => name.test(text)), `${name}\n${names.join('\n')}`);
    assert.deepEqual(result.retranscribeFocus, ['retranscribe-close', 'downloads-indicator-trigger']);
  });

  await t.test('a long message over setup leaves Next free', () => {
    assert.deepEqual(result.nextIsFree, [true, true, true]);
  });

  await t.test('nothing in the list leads to the locked page', () => {
    assert.equal(result.settingsLink, '0 none');
  });

  await t.test('a press beside setup closes only an open list', () => {
    assert.deepEqual([result.pressBeside.list, result.pressBeside.wizardOpen, result.pressBeside.focusIn], [false, true, 'onboarding-wizard-modal']);
    assert.deepEqual(has(result.wizardStops, 'Dismiss message', 'onboarding-wizard-skip-btn'), []);
    assert.equal(result.pressBesideAgain.wizardOpen, false);
    assert.deepEqual(result.lostRelease, [false, true, false], 'a press whose release got lost swallows no later one');
  });
});
