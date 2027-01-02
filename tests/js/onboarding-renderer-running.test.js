'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { runOnboardingPage } = require('./onboarding-renderer-run');

test('step 2 is left while it downloads: the last step says what comes, what waits and what failed', { timeout: 240000 }, async (t) => {
  const result = await runOnboardingPage(t, 'running');
  assert.deepEqual(result.errors, []);
  const noMic = 'No microphone selected. Choose one on the Record tab.';

  const { on } = result;
  assert.deepEqual(on.step.buttons, ['Back', 'Pause', 'Continue']);
  assert.deepEqual([on.reached, on.audio], [true, 'settings'], 'by keyboard');
  assert.deepEqual(on.addonCalls, ['diarization'], 'an add-on is taken while a model downloads');
  assert.deepEqual(on.last, { note: [`Downloading speech models for English and Persian. You can record now, and import files once downloads finish. ${noMic}`], problems: [], retry: '' });
  assert.equal(on.back.step.id, 'downloads');
  assert.match(on.back.progress, /You can continue setup while this downloads in the background\./);
  assert.deepEqual(on.done, { note: [noMic], problems: [], retry: '' }, 'it changes by itself');

  assert.doesNotMatch(on.heard, /Downloading|Waiting/, 'nor does a screen reader find the old state');

  const { lost } = result;
  assert.equal(lost.problems.length, 1);
  assert.match(lost.problems[0], /^Couldn’t download English\. Check your connection and try again\.$/);
  assert.equal(lost.retry, 'Try again');
  assert.deepEqual(lost.unnamed, []);
  assert.deepEqual(lost.said.filter((text) => text.includes(lost.problems[0])), [lost.problems[0]], 'announced once, also after leaving and coming back');
  assert.equal(lost.reached, true);
  assert.deepEqual([lost.after.problems, lost.after.retry, lost.after.focus], [[], '', 'What would you like to do?']);
  assert.equal(lost.after.tried.filter((id) => id === 'parakeet-tdt-0.6b-v3').length, 2);

  assert.match(result.full.problems[0], /^Couldn’t download English\. Not enough free space on this computer\./);
  assert.equal(result.full.retry, 'Check again');
  assert.deepEqual(result.stopped, { note: [noMic], problems: ['Download for English and Persian is paused.'], retry: 'Resume' });
  assert.deepEqual([result.cutOff.id, result.cutOff.setups], ['settings', []], 'nothing starts by itself');
  assert.deepEqual(result.cutOff.last, result.stopped);

  const { changed } = result;
  assert.deepEqual(changed.step.models, ['Japanese, Download needed', 'Persian, Waiting', 'Parakeet v3, Downloading']);
  assert.deepEqual(changed.step.buttons, ['Back', 'Pause', 'Download', 'Continue']);
  assert.deepEqual(changed.added.buttons, ['Back', 'Pause', 'Continue']);
  assert.deepEqual(changed.ended.tried, ['parakeet-tdt-0.6b-v3', 'tinyasr-fa', 'tinyasr-ja']);
  assert.deepEqual(changed.ended.step.buttons, ['Back', 'Continue']);
  assert.equal(changed.ended.stored.onboardingDownloadStarted, false, 'nothing is left of the download that was asked for');

  assert.equal(result.quit.card, false);
  assert.equal(result.quit.stored.onboardingCompleted, true);
  assert.ok(result.quit.installed.includes('parakeet-tdt-0.6b-v3'));
});
