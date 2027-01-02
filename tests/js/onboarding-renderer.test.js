'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { runOnboardingPage } = require('./onboarding-renderer-run');

test('languages and downloads of the first set-up, by the cases of its brief', { timeout: 240000 }, async (t) => {
  const result = await runOnboardingPage(t, 'first');
  assert.deepEqual(result.errors, []);

  const { persian } = result;
  assert.deepEqual([persian.first.count, persian.first.title, persian.focus], ['Step 1 of 5', 'Welcome to AvaNevis', 'Welcome to AvaNevis']);
  assert.equal(persian.announced, 'Step 1 of 5: Welcome to AvaNevis');
  assert.deepEqual([persian.search, persian.ticked, persian.onward, persian.button], [true, true, true, true], 'all by keyboard');
  assert.equal(persian.downloadFocus, 'Download files for your transcript');
  assert.deepEqual(persian.downloads.models, ['Persian, Download needed']);
  assert.deepEqual([persian.downloads.cardCheck, persian.downloads.runsOn, persian.downloads.total], [false, [], '38 MB']);
  assert.deepEqual(persian.downloads.buttons, ['Back', 'Skip for now', 'Download']);
  assert.deepEqual([persian.stored.recordingLanguages, persian.stored.usualLanguage, persian.stored.transcriptionLanguage], [['fa'], 'fa', 'fa']);
  assert.deepEqual(persian.done.buttons, ['Back', 'Continue']);
  assert.deepEqual(persian.done.models, ['Persian, Installed']);
  assert.deepEqual(persian.setups.map((item) => item.id), ['tinyasr-fa']);
  assert.equal(persian.last.id, 'finish');
  assert.deepEqual([persian.finished.onboardingCompleted, persian.finished.onboardingOpenStep], [true, '']);
  assert.deepEqual(persian.again, [true, true], 'a finished set-up is not seen again');

  assert.deepEqual(result.two.languages, ['2 selected', false, 'en']);
  assert.equal(result.two.noMatch, 'No languages found.');
  assert.deepEqual(result.two.downloads.models, ['English, Download needed', 'Persian, Download needed']);
  assert.deepEqual([result.two.downloads.runsOn, result.two.downloads.total], [['Download details · Processor'], '707 MB']);
  assert.deepEqual(result.two.list, { sideways: 0, listBorder: '0px', frame: '1px', frameScrolls: false });
  assert.deepEqual([result.two.listNarrow, result.two.listWidths], [[0, 0], { narrow: [], 'text 125%': [], 'narrow 125%': [] }]);
  for (const { content, button, later } of [result.two.listEdges, result.two.edges]) {
    assert.ok(Math.abs(content - button) <= 0.5 && Math.abs(later - button) <= 0.5, `right edges: ${content}, ${button}, ${later}`);
  }
  assert.deepEqual(result.two.unnamed, []);
  assert.deepEqual(result.two.widths, { narrow: [], 'text 125%': [], 'narrow 125%': [] });

  assert.deepEqual(result.nvidia.step.runsOn, ['Download details · NVIDIA graphics card']);
  assert.deepEqual(result.nvidia.setups.map((item) => item.adapterId), ['cuda-1'], 'never the processor where the card was chosen');

  assert.deepEqual(result.oldDriver.inSight, { scrolls: true, total: true, free: true });
  assert.deepEqual([result.oldDriver.step.cardCheck, result.oldDriver.step.runsOn], [true, []]);
  assert.match(result.oldDriver.box, /Transcription also works on the processor\.[\s\S]*update the NVIDIA driver to 580\.65\.06 or newer/);

  assert.deepEqual(result.mandarinDirect.models, ['Chinese, Download needed']);
  assert.deepEqual(result.mandarinStore.models, ['Chinese, Download needed']);
  assert.deepEqual([result.mac.runsOn, result.mac.cardCheck], [[], false]);

  const { failed } = result;
  assert.equal(failed.after.buttons.at(-1), 'Try again');
  assert.deepEqual(failed.after.models, ['English, Installed', 'Japanese, Installed', 'Persian, Download failed']);
  assert.match(failed.line, /^Couldn’t (?:download|set up) Persian\. /);
  assert.deepEqual(failed.tried, ['parakeet-tdt-0.6b-v3', 'tinyasr-ja', 'tinyasr-fa'], 'one failure stops nothing');
  assert.deepEqual(failed.retried.slice(3), ['tinyasr-fa']);
  assert.equal(failed.without, 'settings');
  assert.deepEqual(result.offline.buttons, ['Back', 'Skip for now', 'Try again']);

  assert.deepEqual([result.space.line, result.space.free], ['Only 8 MB free. Free up 1.2 GB, then check again.', '8 MB free on this computer']);
  assert.deepEqual(result.space.after.buttons, ['Back', 'Skip for now', 'Check again']);
  assert.deepEqual(result.space.setups, []);
  assert.equal(result.space.without, 'settings');

  const { left } = result;
  assert.deepEqual(left.running.buttons, ['Back', 'Pause', 'Continue']);
  assert.match(left.progress, /You can carry on\. This downloads in the background\./);
  assert.deepEqual(left.before, ['', null, null], 'a pause costs nothing, so nothing warns of it');
  assert.deepEqual(left.paused.described, [null, left.paused.line]);
  for (const [size, { moved, seen, wide }] of Object.entries(left.places)) assert.deepEqual([moved < 0.5, seen, wide], [true, true, false], size);
  assert.equal(left.card, true);
  assert.deepEqual([left.stored.onboardingOpenStep, left.stored.onboardingCompleted, left.stored.onboardingDownloadStarted], ['downloads', true, true]);
  assert.deepEqual([left.resumeReached.id, left.resumeReached.buttons], ['downloads', ['Back', 'Pause', 'Continue']]);
  assert.deepEqual(left.paused.step.buttons, ['Back', 'Skip for now', 'Resume']);
  assert.equal(left.paused.line, 'Paused. Resume where you left off.');

  assert.deepEqual([result.restart.card, result.restart.wizard], [true, false]);
  assert.equal(result.restart.step.buttons.at(-1), 'Resume');
  assert.equal(result.restart.line, 'Your progress was saved. Resume where you left off.');
  assert.deepEqual(result.restart.setups, [], 'nothing starts by itself');

  assert.equal(result.later.recordingLanguages, undefined, 'nothing was changed');
  assert.equal(result.later.onboardingCompleted, true);
  assert.deepEqual([result.rerun.ticked, result.rerun.usual], [['en', 'fa'], 'fa']);
  assert.deepEqual(result.rerun.stored.recordingLanguages, ['fa']);
  assert.deepEqual(result.rerun.setups, []);
});
