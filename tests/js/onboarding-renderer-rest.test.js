'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { runOnboardingPage } = require('./onboarding-renderer-run');

test('what to record, add-ons and the two ways on, by the cases of the brief', { timeout: 240000 }, async (t) => {
  const result = await runOnboardingPage(t, 'rest');
  assert.deepEqual(result.errors, []);
  const { audio, addons, both, unable } = result;
  assert.deepEqual([audio.step.title, audio.step.count, audio.step.buttons], ['What to record', 'Step 3 of 5', ['Back', 'Continue']]);
  assert.deepEqual([audio.mic, audio.test, audio.source, audio.unnamed], [true, true, true, []], 'by keyboard');
  assert.deepEqual(audio.sources.map(([shown, , mic]) => [shown, mic]), [['mic-and-desktop', true], ['mic-only', true], ['desktop-only', false], ['mic-only', true]], 'with the arrows');
  for (const [shown, stored] of audio.sources.slice(1)) assert.equal(stored, shown);
  assert.deepEqual(audio.rate, ['USB microphone', '48,000 Hz']);

  assert.deepEqual(addons.first.boxes, [['Speaker Identification', false, false], ['Summaries & Chat', false, false]]);
  assert.match(addons.first.text, /Separates voices so you can name speakers in the transcript\./);
  assert.match(addons.first.text, /33 MB[\s\S]*5\.68 GB/);
  assert.deepEqual([addons.step.buttons, addons.first.total], [['Back', 'Continue'], '']);
  assert.deepEqual([addons.tabbed, addons.tabbedNext], [true, true], 'by keyboard');
  assert.deepEqual([addons.chosen.buttons, addons.chosen.total], [['Back', 'Skip for now', 'Download and continue'], '5.71 GB']);
  assert.deepEqual(addons.unnamed, []);

  assert.deepEqual(both.calls, ['diarization', 'summary'], 'main runs them one after the other');
  assert.deepEqual([both.step.id, both.step.buttons], ['finish', ['Back', 'Finish']]);
  assert.equal(both.finish.note, 'Speech models for English and Persian haven’t been downloaded yet. Your selected add-ons are downloading. You can record now and set up transcription later from the Record tab or in Settings. No microphone selected. Choose one on the Record tab.');
  assert.deepEqual(both.back.boxes, [['Speaker Identification', true, true], ['Summaries & Chat', true, true]]);
  assert.deepEqual(both.back.buttons, ['Back', 'Continue']);

  assert.deepEqual(result.addonFailed.calls, ['diarization', 'summary'], 'one failure stops nothing');
  assert.match(result.addonFailed.finish.note, /Speaker Identification setup failed\. Try again in Settings > AI Add-ons\./);
  assert.deepEqual(result.addonFailed.back.buttons, ['Back', 'Continue']);
  assert.equal(result.addonFailed.back.boxes[0][2], false, 'the failed one can be chosen again');

  assert.deepEqual(unable.boxes.map((box) => box.slice(1)), [[false, true], [false, true]]);
  assert.match(unable.text, /Unavailable on this computer\. .*NVIDIA/);
  assert.deepEqual(unable.buttons, ['Back', 'Continue']);
  assert.deepEqual(result.macAddons.boxes.map((box) => box.slice(1)), [[false, false], [false, false]]);

  const { ready, missing } = result;
  assert.deepEqual([ready.step.title, ready.step.buttons, ready.note], ['What would you like to do?', ['Back', 'Finish'], '']);
  assert.deepEqual(ready.lines, ['English', 'AvaNevis detects the language automatically (Auto-detect).', 'USB microphone and desktop audio', 'Transcription · Parakeet v3']);
  assert.deepEqual(ready.unnamed, []);
  assert.deepEqual(missing.lines.slice(0, 2), ['English and Persian', 'New recordings default to English.']);
  assert.equal(missing.note, 'Speech models for English and Persian haven’t been downloaded yet. You can record now and set up transcription later from the Record tab or in Settings. No microphone selected. Choose one on the Record tab.');
  for (const step of [audio, addons, ready]) assert.deepEqual(step.widths, { narrow: [], 'text 125%': [], 'narrow 125%': [] });
  assert.deepEqual(result.started, { reached: true, closed: true, tab: 'record-tab', state: 'idle', focus: result.started.focus });
  assert.doesNotMatch(result.started.focus, /BUTTON|BODY/);
  assert.deepEqual(result.cut, ['settings', 'addons', 'finish']);
  assert.deepEqual(result.later3, [[true, 'settings'], [true, 'addons'], [true, 'finish']]);
});
