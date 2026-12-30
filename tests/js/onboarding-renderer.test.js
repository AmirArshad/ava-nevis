'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const path = require('node:path');
const { createElectronTestLaunch } = require('./electron-test-helpers');

let shared = null;
const run = (t) => (shared ||= launchPage(t));

async function launchPage(t) {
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
  assert.equal(both.finish.note, 'Not downloaded: Parakeet v3, TinyASR Persian.\nYou can record audio now. Download your models in Settings > Transcription to transcribe.\nDownloads continue in the background. Check progress in Downloads.');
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
  assert.equal(missing.note, 'Not downloaded: Parakeet v3, TinyASR Persian.\nYou can record audio now. Download your models in Settings > Transcription to transcribe.');
  for (const step of [audio, addons, ready]) assert.deepEqual(step.widths, { narrow: [], 'text 125%': [], 'narrow 125%': [] });
  assert.deepEqual(result.cut, ['settings', 'addons', 'finish']);
  assert.deepEqual(result.later3, [[true, 'settings'], [true, 'addons'], [true, 'finish']]);
});

test('step 2 is left while it downloads: the last step says what comes, what waits and what failed', { timeout: 240000 }, async (t) => {
  const result = await run(t);
  assert.deepEqual(result.errors, []);
  const later = 'You can record audio now. Download your models in Settings > Transcription to transcribe.';
  const going = 'Downloads continue in the background. Check progress in Downloads.';

  const { on } = result;
  assert.deepEqual(on.step.buttons, ['Back', 'Pause', 'Continue']);
  assert.deepEqual([on.reached, on.audio], [true, 'settings'], 'by keyboard');
  assert.deepEqual(on.addonCalls, ['diarization'], 'an add-on is taken while a model downloads');
  assert.deepEqual(on.last, { note: ['Still downloading: Parakeet v3, TinyASR Persian.', going], problems: [], retry: false });
  assert.equal(on.back.step.id, 'downloads');
  assert.match(on.back.progress, /Parakeet v3/);
  assert.deepEqual(on.done, { note: [], problems: [], retry: false }, 'it changes by itself');

  const { lost } = result;
  assert.equal(lost.problems.length, 1);
  assert.match(lost.problems[0], /^Parakeet v3: .*connect/);
  assert.equal(lost.retry, true);
  assert.deepEqual(lost.unnamed, []);
  assert.equal(lost.said.length, 1, 'announced once, also after leaving and coming back');
  assert.equal(lost.said[0], lost.problems[0]);
  assert.equal(lost.reached, true);
  assert.deepEqual([lost.after.problems, lost.after.retry, lost.after.focus], [[], false, 'Ready to record']);
  assert.equal(lost.after.tried.filter((id) => id === 'parakeet-tdt-0.6b-v3').length, 2);

  assert.match(result.full.problems[0], /^Parakeet v3: Not enough free space on this device\./);
  assert.equal(result.full.retry, true);
  assert.deepEqual(result.stopped, { note: ['Download paused: Parakeet v3, TinyASR Persian.', later], problems: [], retry: false });
  assert.deepEqual([result.cutOff.id, result.cutOff.setups], ['settings', []], 'nothing starts by itself');
  assert.deepEqual(result.cutOff.last.note, ['Download paused: Parakeet v3, TinyASR Persian.', later]);

  const { changed } = result;
  assert.deepEqual(changed.step.models, ['TinyASR Japanese, Download needed', 'TinyASR Persian, Waiting', 'Parakeet v3, Downloading']);
  assert.deepEqual(changed.step.buttons, ['Back', 'Pause', 'Download', 'Continue']);
  assert.deepEqual(changed.added.buttons, ['Back', 'Pause', 'Continue']);
  assert.deepEqual(changed.ended.tried, ['parakeet-tdt-0.6b-v3', 'tinyasr-fa', 'tinyasr-ja']);
  assert.deepEqual(changed.ended.step.buttons, ['Back', 'Continue']);
  assert.equal(changed.ended.stored.onboardingDownloadStarted, false, 'nothing is left of the download that was asked for');

  assert.equal(result.quit.card, false);
  assert.equal(result.quit.stored.onboardingCompleted, true);
  assert.ok(result.quit.installed.includes('parakeet-tdt-0.6b-v3'));
});
