'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const path = require('node:path');
const { createElectronTestLaunch } = require('./electron-test-helpers');

async function run(t) {
  // A throwaway profile: never the default Electron user data folder.
  const launch = createElectronTestLaunch(path.join(__dirname, 'onboarding-renderer-fixture.js'), { prefix: 'avanevis-onboarding-' });
  t.after(() => launch.cleanup());
  const output = await new Promise((resolve) => {
    const child = spawn(launch.electronBinary, launch.args, { env: launch.env, windowsHide: true });
    t.signal.addEventListener('abort', () => child.kill(), { once: true });
    let text = '';
    child.stdout.on('data', (chunk) => { text += chunk; });
    child.stderr.on('data', (chunk) => { text += chunk; });
    child.on('close', () => resolve(text));
  });
  const line = output.split(/\r?\n/).find((item) => item.startsWith('ONBOARDING_RESULT '));
  assert.ok(line, `the run gave no result:\n${output}`);
  return JSON.parse(line.slice('ONBOARDING_RESULT '.length));
}

test('languages and downloads of the first set-up, by the cases of its brief', { timeout: 120000 }, async (t) => {
  const result = await run(t);
  assert.deepEqual(result.errors, []);

  const { persian } = result;
  assert.deepEqual([persian.first.count, persian.first.title, persian.focus], ['Step 1 of 5', 'Languages', 'Languages']);
  assert.equal(persian.announced, 'Step 1 of 5: Languages');
  assert.deepEqual([persian.search, persian.ticked, persian.onward, persian.button], [true, true, true, true], 'all by keyboard');
  assert.equal(persian.downloadFocus, 'What we’ll download and why');
  assert.deepEqual(persian.downloads.models, ['TinyASR Persian, Download needed']);
  assert.deepEqual([persian.downloads.cardCheck, persian.downloads.runsOn, persian.downloads.total], [false, [], '38 MB']);
  assert.deepEqual(persian.downloads.buttons, ['Back', 'Continue without downloading', 'Download all']);
  assert.deepEqual([persian.stored.recordingLanguages, persian.stored.usualLanguage, persian.stored.transcriptionLanguage], [['fa'], 'fa', 'fa']);
  assert.deepEqual(persian.done.buttons, ['Back', 'Continue']);
  assert.deepEqual(persian.done.models, ['TinyASR Persian, In use']);
  assert.deepEqual(persian.setups.map((item) => item.id), ['tinyasr-fa']);
  assert.equal(persian.last.id, 'finish');
  assert.deepEqual([persian.finished.onboardingCompleted, persian.finished.onboardingOpenStep], [true, '']);
  assert.deepEqual(persian.again, [true, true], 'a finished set-up is not seen again');

  assert.deepEqual(result.two.languages, ['2 selected', false, 'en']);
  assert.equal(result.two.noMatch, 'No languages found.');
  assert.deepEqual(result.two.downloads.models, ['Parakeet v3, Download needed', 'TinyASR Persian, Download needed']);
  assert.deepEqual([result.two.downloads.runsOn, result.two.downloads.total], [['Runs on: processor'], '707 MB']);
  assert.deepEqual(result.two.unnamed, []);
  assert.deepEqual(result.two.widths, { narrow: [], 'text 125%': [], 'narrow 125%': [] });

  assert.deepEqual(result.nvidia.step.runsOn, ['Runs on: NVIDIA card']);
  assert.deepEqual(result.nvidia.setups.map((item) => item.adapterId), ['cuda-1'], 'never the processor where the card was chosen');

  assert.deepEqual([result.oldDriver.step.cardCheck, result.oldDriver.step.runsOn], [true, []]);
  assert.match(result.oldDriver.box, /driver 580\.65\.06 or newer/);

  assert.deepEqual(result.mandarinDirect.models, ['Qwen3-ASR 0.6B, Download needed']);
  assert.deepEqual(result.mandarinStore.models, ['TinyASR Chinese, Download needed']);
  assert.deepEqual([result.mac.runsOn, result.mac.cardCheck], [[], false]);

  const { failed } = result;
  assert.equal(failed.after.buttons.at(-1), 'Retry TinyASR Persian');
  assert.deepEqual(failed.after.models, ['Parakeet v3, In use', 'TinyASR Japanese, In use', 'TinyASR Persian, Download failed']);
  assert.match(failed.line, /connection|network/i);
  assert.deepEqual(failed.tried, ['parakeet-tdt-0.6b-v3', 'tinyasr-ja', 'tinyasr-fa'], 'one failure stops nothing');
  assert.deepEqual(failed.retried.slice(3), ['tinyasr-fa']);
  assert.equal(failed.without, 'settings');
  assert.deepEqual(result.offline.buttons, ['Back', 'Continue without downloading', 'Retry downloads']);

  assert.equal(result.space.line, 'Not enough free space on this device. 1.21 GB needed · 8 MB free.');
  assert.deepEqual(result.space.after.buttons, ['Back', 'Continue without downloading', 'Try again']);
  assert.deepEqual(result.space.setups, []);
  assert.equal(result.space.without, 'settings');

  const { left } = result;
  assert.deepEqual(left.running.buttons, ['Pause']);
  assert.match(left.progress, /Parakeet v3/);
  assert.equal(left.card, true);
  assert.deepEqual([left.stored.onboardingOpenStep, left.stored.onboardingCompleted, left.stored.onboardingDownloadStarted], ['downloads', true, true]);
  assert.deepEqual([left.resumeReached.id, left.resumeReached.buttons], ['downloads', ['Pause']]);
  assert.deepEqual(left.paused.step.buttons, ['Back', 'Continue without downloading', 'Resume download']);
  assert.equal(left.paused.line, 'Download paused. Your choices are saved.');

  assert.deepEqual([result.restart.card, result.restart.wizard], [true, false]);
  assert.equal(result.restart.step.buttons.at(-1), 'Resume download');
  assert.equal(result.restart.line, 'Download paused. Your choices are saved.');
  assert.deepEqual(result.restart.setups, [], 'nothing starts by itself');

  assert.equal(result.later.recordingLanguages, undefined, 'nothing was changed');
  assert.equal(result.later.onboardingCompleted, true);
  assert.deepEqual([result.rerun.ticked, result.rerun.usual], [['en', 'fa'], 'fa']);
  assert.deepEqual(result.rerun.stored.recordingLanguages, ['fa']);
  assert.deepEqual(result.rerun.setups, []);
});
