'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { runOnboardingPage } = require('./onboarding-renderer-run');

let shared = null;
const run = (t) => (shared ||= runOnboardingPage(t, 'first'));

test('languages and downloads of the first set-up, by the cases of its brief', { timeout: 240000 }, async (t) => {
  const result = await run(t);
  assert.deepEqual(result.errors, []);

  const { persian } = result;
  assert.deepEqual([persian.first.count, persian.first.title, persian.focus], ['Step 1 of 5', 'Languages', 'Languages']);
  assert.equal(persian.announced, 'Step 1 of 5: Languages');
  assert.deepEqual([persian.search, persian.ticked, persian.onward, persian.button], [true, true, true, true], 'all by keyboard');
  assert.equal(persian.downloadFocus, 'What we’ll download and why');
  assert.deepEqual(persian.downloads.models, ['TinyASR Persian, Download needed']);
  assert.deepEqual([persian.downloads.cardCheck, persian.downloads.runsOn, persian.downloads.total], [false, [], '38 MB']);
  assert.deepEqual(persian.downloads.buttons, ['Back', 'Continue without downloading', 'Download']);
  assert.deepEqual([persian.stored.recordingLanguages, persian.stored.usualLanguage, persian.stored.transcriptionLanguage], [['fa'], 'fa', 'fa']);
  assert.deepEqual(persian.done.buttons, ['Back', 'Continue']);
  assert.deepEqual(persian.done.models, ['TinyASR Persian, Installed']);
  assert.deepEqual(persian.setups.map((item) => item.id), ['tinyasr-fa']);
  assert.equal(persian.last.id, 'finish');
  assert.deepEqual([persian.finished.onboardingCompleted, persian.finished.onboardingOpenStep], [true, '']);
  assert.deepEqual(persian.again, [true, true], 'a finished set-up is not seen again');

  assert.deepEqual(result.two.languages, ['2 selected', false, 'en']);
  assert.equal(result.two.noMatch, 'No languages found.');
  assert.deepEqual(result.two.downloads.models, ['Parakeet v3, Download needed', 'TinyASR Persian, Download needed']);
  assert.deepEqual([result.two.downloads.runsOn, result.two.downloads.total], [['Runs on: processor'], '707 MB']);
  assert.deepEqual(result.two.list, { sideways: 0, listBorder: '0px', frame: '1px', frameScrolls: false });
  assert.deepEqual([result.two.listNarrow, result.two.listWidths], [[0, 0], { narrow: [], 'text 125%': [], 'narrow 125%': [] }]);
  for (const { content, button, later } of [result.two.listEdges, result.two.edges]) {
    assert.ok(Math.abs(content - button) <= 0.5 && Math.abs(later - button) <= 0.5, `right edges: ${content}, ${button}, ${later}`);
  }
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
  assert.deepEqual(failed.after.models, ['Parakeet v3, Installed', 'TinyASR Japanese, Installed', 'TinyASR Persian, Download failed']);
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
  assert.deepEqual(left.running.buttons, ['Back', 'Pause', 'Continue']);
  assert.match(left.progress, /Parakeet v3/);
  const beforePause = 'If you pause, the current model starts again from the beginning.';
  assert.deepEqual(left.before, [beforePause, beforePause, null], 'shown, and read with the button');
  assert.deepEqual(left.paused.described, [null, left.paused.line]);
  for (const [size, { moved, seen, wide }] of Object.entries(left.places)) assert.deepEqual([moved, seen, wide], [0, true, false], size);
  assert.equal(left.card, true);
  assert.deepEqual([left.stored.onboardingOpenStep, left.stored.onboardingCompleted, left.stored.onboardingDownloadStarted], ['downloads', true, true]);
  assert.deepEqual([left.resumeReached.id, left.resumeReached.buttons], ['downloads', ['Back', 'Pause', 'Continue']]);
  assert.deepEqual(left.paused.step.buttons, ['Back', 'Continue without downloading', 'Resume download']);
  assert.equal(left.paused.line, 'Download paused. Finished models and your choices are saved. An unfinished model starts again from the beginning.');

  assert.deepEqual([result.restart.card, result.restart.wizard], [true, false]);
  assert.equal(result.restart.step.buttons.at(-1), 'Resume download');
  assert.equal(result.restart.line, 'Download paused. Finished models and your choices are saved. An unfinished model starts again from the beginning.');
  assert.deepEqual(result.restart.setups, [], 'nothing starts by itself');

  assert.equal(result.later.recordingLanguages, undefined, 'nothing was changed');
  assert.equal(result.later.onboardingCompleted, true);
  assert.deepEqual([result.rerun.ticked, result.rerun.usual], [['en', 'fa'], 'fa']);
  assert.deepEqual(result.rerun.stored.recordingLanguages, ['fa']);
  assert.deepEqual(result.rerun.setups, []);
});

test('step 2: shared files once, damaged and unchecked models, an other model and Resume', { timeout: 240000 }, async (t) => {
  const result = await run(t);
  assert.deepEqual(result.errors, []);
  assert.deepEqual([result.shared.total, result.shared.sizes], ['74 MB', ['38 MB', '36 MB']], 'the voice detection is counted once');
  assert.deepEqual(result.shared.lines, ['TinyASR files are missing or damaged. The download repairs them.']);
  assert.deepEqual(result.shared.setups, [['tinyasr-ja', 'install'], ['tinyasr-fa', 'repair']]);
  assert.match(result.unknown.text, /AvaNevis could not check TinyASR\./);
  assert.deepEqual([result.unknown.total, result.unknown.buttons], ['', ['Back', 'Continue']]);
  assert.deepEqual(result.extra.models, ['Qwen3-ASR 0.6B, Downloading']);
  assert.deepEqual(result.extra.buttons, ['Back', 'Pause', 'Continue']);
  assert.deepEqual(result.resumed.step.buttons, ['Back', 'Pause', 'Continue']);
  assert.equal(result.resumed.setups.filter((id) => id === 'qwen3-asr-0.6b').length, 2);
});
