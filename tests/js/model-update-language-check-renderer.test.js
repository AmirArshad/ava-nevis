'use strict';

// "Update your models" when only the files of the language check are not there: the row, the window around it, and when
// the window comes. The real page over a scripted main.

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const path = require('node:path');
const { createElectronTestLaunch } = require('./electron-test-helpers');

const CHECK = 'language-check';
const HOME = 'The language check can be downloaded. | Review updates';
const keys = (view) => view.rows.map((row) => row.key);
const labels = (view) => view.buttons.map(([label]) => label);

async function launchCase(t, name) {
  const launch = createElectronTestLaunch(path.join(__dirname, 'model-update-renderer-fixture.js'), { prefix: 'avanevis-model-update-', extraArgs: ['--more', `--only=${name}`] });
  t.after(() => launch.cleanup());
  const output = await new Promise((resolve) => {
    const child = spawn(launch.electronBinary, launch.args, { env: launch.env, windowsHide: true });
    t.signal.addEventListener('abort', () => child.kill(), { once: true });
    let text = '';
    child.stdout.on('data', (chunk) => { text += chunk; });
    child.stderr.on('data', (chunk) => { text += chunk; });
    child.on('close', () => resolve(text));
  });
  const line = output.split(/\r?\n/).find((item) => item.startsWith('MODEL_UPDATE_RESULT '));
  assert.ok(line, `the run gave no result:\n${output}`);
  const result = JSON.parse(line.slice('MODEL_UPDATE_RESULT '.length));
  assert.deepEqual(result.errors, []);
  return result[name];
}

test('the language check alone in "Update your models"', { timeout: 300000, concurrency: true }, async (t) => {
  await Promise.all([
    t.test('its row, from the press to the end, "Later", a cut, a failure and too little space', { concurrency: true }, async (st) => {
      const seen = await launchCase(st, 'languageCheckAlone');
      const { first, details, unticked } = seen;
      assert.deepEqual([keys(first), first.title, labels(first)], [[CHECK], 'Update your models', ['Later', 'Update']]);
      assert.equal(first.rows[0].words, 'Language check | 5.8 MB | Can warn you when a recording does not sound like the language you chose. | Details');
      assert.match(first.total, /5\.8 MB\s+15 MB free space needed · 50 GB free on this computer/);
      assert.match(details, /Language check: 5,800,000 bytes, 1 file/);
      assert.deepEqual(seen.widths, { 1280: [], 800: [], narrow: [], 'text-125': [], 'narrow-125': [] });
      assert.match(unticked.rows[0].words, /Not offered again\. It comes with the next model that you download or repair\./);
      assert.deepEqual(unticked.buttons.at(-1), ['Update selected', true]);
      assert.deepEqual([seen.done.title, labels(seen.done), seen.done.calls], ['Updates complete', ['Done'], ['install language-detector']]);
      for (const view of [seen.after, seen.second]) assert.deepEqual([view.open, view.line, view.settings.modelUpdateReview], [false, '', '']);

      for (const view of [seen.later, seen.laterAgain]) assert.deepEqual([view.open, view.line, view.settings.declinedLanguageModels], [false, HOME, undefined]);
      assert.deepEqual(keys(seen.nextUpdate), [CHECK]);
      for (const view of [seen.declined, seen.updateAfter]) assert.deepEqual([view.open, view.line, view.settings.declinedLanguageCheck], [false, '', true]);
      assert.deepEqual([seen.broughtAlong.line, seen.broughtAlong.calls], ['', ['repair cpu']], 'a set-up in Settings brings the files too');

      assert.match(seen.running.rows[0].words, /Downloading the language check · 43%/);
      assert.deepEqual([seen.hidden.open, seen.hidden.line, seen.setupList], [false, 'Updating your models… | Show progress', []]);
      assert.deepEqual(keys(seen.cut), [CHECK], 'ended in the middle, the next start offers it again');

      assert.deepEqual([seen.failed.title, labels(seen.failed)], ['One update failed', ['Later', 'Retry Language check']]);
      assert.match(seen.failed.rows[0].words, /The language check was not set up\. The download server could not be reached\./);
      assert.equal(seen.retried.title, 'Updates complete');
      assert.match(seen.noSpace.total, /Not enough free space on this computer\. 15 MB needed · 8 MB free\./);
      assert.deepEqual([labels(seen.noSpace), seen.noSpace.calls], [['Later', 'Try again'], []]);
    }),
    t.test('when the window comes, and when it does not', { concurrency: true }, async (st) => {
      const { taken, other, ...seen } = await launchCase(st, 'languageCheckMoment');
      assert.deepEqual(seen, {
        // Open while it runs, and after it has ended.
        recording: [false, true], transcription: [false, true], summary: [false, true], window: [false, true],
        // That set-up brought the files.
        setup: [false, false],
        'first set-up': [false, '', null], 'new install': [false, '', null], 'no model': [false, '', ''], 'same version': [false, '', null],
        'no program': [false, '', ''], 'not readable': [false, '', 'waiting'], 'status fails': [false, '', 'waiting'],
        store: [true, '', 'waiting'], damaged: [true, '', 'waiting'],
      });
      assert.deepEqual(taken, [false, []], 'a recording takes the window away');
      const [withRepair, without, line] = other;
      assert.deepEqual([keys(withRepair), keys(without)], [['repair:tinyasr-ar'], ['repair:tinyasr-ar', CHECK]]);
      assert.match(without.total, /5\.8 MB\s+15 MB free space needed/);
      assert.equal(line, 'Transcription or Summaries & Chat needs attention. | Review updates');
    }),
  ]);
});
