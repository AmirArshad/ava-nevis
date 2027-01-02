'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { runOnboardingPage } = require('./onboarding-renderer-run');

let shared = null;
const run = (t) => (shared ||= runOnboardingPage(t, 'rest'));

test('audio, add-ons and ready to record, by the cases of the brief', { timeout: 240000 }, async (t) => {
  const result = await run(t);
  assert.deepEqual(result.errors, []);
  const { audio, addons, both, unable } = result;
  assert.deepEqual([audio.step.title, audio.step.count, audio.step.buttons], ['Audio', 'Step 3 of 5', ['Back', 'Continue']]);
  assert.deepEqual([audio.mic, audio.test, audio.what, audio.unnamed], [true, true, true, []]);

  assert.deepEqual(addons.first.boxes, [['Speaker Identification', false, false], ['Summaries & Chat', false, false]]);
  assert.match(addons.first.text, /Separates voices so you can name speakers\./);
  assert.match(addons.first.text, /33 MB[\s\S]*5\.68 GB/);
  assert.deepEqual([addons.step.buttons, addons.first.total], [['Back', 'Continue'], '']);
  assert.deepEqual([addons.tabbed, addons.tabbedNext], [true, true], 'by keyboard');
  assert.deepEqual([addons.chosen.buttons, addons.chosen.total], [['Back', 'Download and continue'], '5.71 GB']);
  assert.deepEqual(addons.unnamed, []);

  assert.deepEqual(both.calls, ['diarization', 'summary'], 'main runs them one after the other');
  assert.deepEqual([both.step.id, both.step.buttons], ['finish', ['Back', 'Finish']]);
  assert.equal(both.finish.note, 'Not downloaded: Parakeet v3, TinyASR Persian.\nYou can record audio now. Set up transcription on Record or in Settings to transcribe.\nDownloads continue in the background. Check progress in Downloads.');
  assert.deepEqual(both.back.boxes, [['Speaker Identification', true, true], ['Summaries & Chat', true, true]]);
  assert.deepEqual(both.back.buttons, ['Back', 'Continue']);

  assert.deepEqual(result.addonFailed.calls, ['diarization', 'summary'], 'one failure stops nothing');
  assert.match(result.addonFailed.finish.note, /Speaker Identification setup failed\. Try again in Settings > AI Add-ons\./);
  assert.deepEqual(result.addonFailed.back.buttons, ['Back', 'Continue']);
  assert.equal(result.addonFailed.back.boxes[0][2], false, 'the failed one can be chosen again');

  assert.deepEqual(unable.boxes.map((box) => box.slice(1)), [[false, true], [false, true]]);
  assert.match(unable.text, /NVIDIA/);
  assert.deepEqual(unable.buttons, ['Back', 'Continue']);
  assert.deepEqual(result.macAddons.boxes.map((box) => box.slice(1)), [[false, false], [false, false]]);

  const { ready, missing } = result;
  assert.deepEqual([ready.step.title, ready.step.buttons, ready.note], ['Ready to record', ['Back', 'Finish'], '']);
  assert.deepEqual(ready.lines, ['English', 'Auto-detect is on.', 'Test microphone and desktop audio']);
  assert.deepEqual(ready.unnamed, []);
  assert.deepEqual(missing.lines.slice(0, 2), ['English, Persian', 'New recordings start in English.']);
  assert.equal(missing.note, 'Not downloaded: Parakeet v3, TinyASR Persian.\nYou can record audio now. Set up transcription on Record or in Settings to transcribe.');
  for (const step of [audio, addons, ready]) assert.deepEqual(step.widths, { narrow: [], 'text 125%': [], 'narrow 125%': [] });
  assert.deepEqual(result.cut, ['settings', 'addons', 'finish']);
  assert.deepEqual(result.later3, [[true, 'settings'], [true, 'addons'], [true, 'finish']]);
});

test('step 2 is left while it downloads: the last step says what comes, what waits and what failed', { timeout: 240000 }, async (t) => {
  const result = await run(t);
  assert.deepEqual(result.errors, []);
  const later = 'You can record audio now. Set up transcription on Record or in Settings to transcribe.';
  const going = 'Downloads continue in the background. Check progress in Downloads.';

  const { on } = result;
  assert.deepEqual(on.step.buttons, ['Back', 'Pause', 'Continue']);
  assert.deepEqual([on.reached, on.audio], [true, 'settings'], 'by keyboard');
  assert.deepEqual(on.addonCalls, ['diarization'], 'an add-on is taken while a model downloads');
  assert.deepEqual(on.last, { note: ['Still downloading: Parakeet v3, TinyASR Persian.', going], problems: [], retry: false });
  assert.equal(on.back.step.id, 'downloads');
  assert.match(on.back.progress, /You can carry on\. This downloads in the background\./);
  assert.deepEqual(on.done, { note: [], problems: [], retry: false }, 'it changes by itself');

  assert.doesNotMatch(on.heard, /Downloading|Waiting/, 'nor does a screen reader find the old state');

  const { lost } = result;
  assert.equal(lost.problems.length, 1);
  assert.match(lost.problems[0], /^Parakeet v3: .*connect/);
  assert.equal(lost.retry, true);
  assert.deepEqual(lost.unnamed, []);
  assert.deepEqual(lost.said.filter((text) => text.includes(lost.problems[0])), [lost.problems[0]], 'announced once, also after leaving and coming back');
  assert.equal(lost.reached, true);
  assert.deepEqual([lost.after.problems, lost.after.retry, lost.after.focus], [[], false, 'Ready to record']);
  assert.equal(lost.after.tried.filter((id) => id === 'parakeet-tdt-0.6b-v3').length, 2);

  assert.match(result.full.problems[0], /^Parakeet v3: Not enough free space on this computer\./);
  assert.equal(result.full.retry, true);
  assert.deepEqual(result.stopped, { note: ['Download paused: Parakeet v3, TinyASR Persian.', later], problems: [], retry: false });
  assert.deepEqual([result.cutOff.id, result.cutOff.setups], ['settings', []], 'nothing starts by itself');
  assert.deepEqual(result.cutOff.last.note, ['Download paused: Parakeet v3, TinyASR Persian.', later]);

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
