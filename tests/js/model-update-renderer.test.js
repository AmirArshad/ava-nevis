'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const path = require('node:path');
const { createElectronTestLaunch } = require('./electron-test-helpers');

const BIG = 'qwen3-asr-1.7b';
const SMALL = 'qwen3-asr-0.6b';
const keys = (view) => (view.rows || []).map((row) => row.key);
const buttons = (view) => view.buttons.map(([label]) => label);

let shared = null;
const run = (t) => (shared ||= launchPage(t));

async function launchPage(t) {
  const launch = createElectronTestLaunch(path.join(__dirname, 'model-update-renderer-fixture.js'), { prefix: 'avanevis-model-update-' });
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
  return JSON.parse(line.slice('MODEL_UPDATE_RESULT '.length));
}

test('"Update your models" after an update, on the real page', { timeout: 300000 }, async (t) => {
  const result = await run(t);

  await t.test('Persian on either size of Qwen3-ASR moves to TinyASR, and the old model goes last', () => {
    assert.deepEqual(result.errors, []);
    for (const size of [SMALL, BIG]) {
      const { first, done, disk, settings, after, second } = result.sizes[size];
      assert.deepEqual([keys(first), first.focus], [['better:tinyasr-fa', `old:${size}`], 'model-update-title']);
      assert.deepEqual(disk.calls, ['install tinyasr-fa', 'settings written', 'settings written', `remove ${size}`]);
      assert.deepEqual([settings.languageModels, settings.lastAppVersion, settings.modelUpdateReview, settings.modelUpdateRemovals], [{}, '0.5.6', '', []]);
      assert.deepEqual([done.title, buttons(done), after, second], ['Updates complete', ['Done'], { open: false, line: '' }, { open: false, line: '' }]);
    }
  });

  await t.test('everything that v0.5.4 can leave, and shared software once', () => {
    const { first, unticked, done, unnamed, boxNames, widths } = result.full;
    assert.deepEqual(keys(first), ['better:parakeet-tdt-0.6b-v3', 'better:tinyasr-fa', 'speakers', 'summary-runtime', `old:${BIG}`]);
    assert.ok(first.rows[0].words.includes('Auto-detect will be turned off. New recordings default to English.'));
    assert.match(first.total, /763 MB\s+1\.27 GB free space needed · 50 GB available/);
    assert.deepEqual([unnamed, boxNames[1], widths], [0, 'TinyASR Persian', { 1280: [], 800: [], narrow: [], 'text-125': [], 'narrow-125': [] }]);
    const words = Object.fromEntries(unticked.rows.map((row) => [row.key, row.words]));
    assert.ok(words['better:tinyasr-fa'].includes('Keep Qwen3-ASR 1.7B for Persian.'));
    assert.ok(words.speakers.includes('Repair will be offered again.'));
    assert.deepEqual([unticked.rows.at(-1).words.at(-1), unticked.rows.at(-1).disabled, buttons(unticked)], ['Still needed for Persian.', true, ['Later', 'Update 2 selected']]);
    assert.deepEqual(done.disk.calls, ['repair cpu', 'settings written', 'install tinyasr-fa', 'settings written', 'repair speakers', 'repair qwen3.5-9b', 'settings written', `remove ${BIG}`]);
  });

  await t.test('ended at any step, Persian still has a model that works, and the next start lists the rest', () => {
    const old = [[BIG, true], { fa: BIG }, ['better:tinyasr-fa', `old:${BIG}`]];
    const expected = {
      'setup tinyasr-fa': old, checked: old, stored: [['tinyasr-fa', true], {}, [`old:${BIG}`]], removed: [['tinyasr-fa', true], {}, []],
      'setup cpu': [['tinyasr-fa', true], {}, ['repair:parakeet-tdt-0.6b-v3', `old:${BIG}`]],
    };
    for (const [stopAt, [works, languageModels, left]] of Object.entries(expected)) {
      const { cut, next, end, ...found } = result.breaks[stopAt];
      assert.deepEqual([found.works, cut.settings.languageModels, keys(next)], [works, languageModels, left], stopAt);
      assert.deepEqual([end.settings.languageModels, end.settings.modelUpdateRemovals, end.disk.installed.includes(BIG)], [{}, [], false], stopAt);
    }
  });

  await t.test('no space, a failure, and "Stop after this update"', () => {
    const { noSpace, failed, retried, running, stopping, stopped } = result;
    assert.match(noSpace.total, /Not enough free space on this computer\. 1\.21 GB needed · 8 MB free\./);
    assert.deepEqual([noSpace.calls, buttons(noSpace)], [[], ['Later', 'Try again']]);
    assert.deepEqual([failed.title, failed.intro, buttons(failed)], ['One update failed', 'Your current model still works for Persian.', ['Later', 'Retry TinyASR Persian']]);
    assert.deepEqual([failed.disk.installed, failed.settings.languageModels], [[BIG, 'cpu'], { fa: BIG }], 'the rest is done, the old model and choice stay');
    assert.deepEqual([retried.disk.installed, retried.settings.languageModels], [['cpu', 'tinyasr-fa'], {}]);
    assert.deepEqual(result.titles, ['Update paused', 'Updates paused', 'One update failed', 'Model couldn’t be removed']);
    assert.deepEqual(result.paused, [
      ['Resume Speaker Identification to finish.', 'Resume Speaker Identification', 60],
      ['Retry Speaker Identification to finish.', 'Retry Speaker Identification', 60],
    ]);
    assert.deepEqual([buttons(running), buttons(stopping), stopping.buttons[1][1]], [['Hide', 'Stop after this update'], ['Hide', 'Stopping after this update…'], true]);
    assert.deepEqual([keys(stopped), stopped.disk.calls], [['repair:parakeet-tdt-0.6b-v3', `old:${BIG}`], ['install tinyasr-fa', 'settings written', 'settings written']], 'what was started, then the choice');
  });

  await t.test('a job or a recording while the window is open, or before it', () => {
    for (const view of [result.job, result.refused]) {
      assert.deepEqual([view.disk.installed, view.settings.modelUpdateRemovals, view.settings.languageModels], [[BIG, 'tinyasr-fa'], [BIG], {}]);
    }
    assert.match(result.job.body, /Qwen3-ASR 1\.7B wasn’t removed\. A recording, transcription, summary or Chat answer is running/);
    assert.equal(result.job.line, 'Transcription or Summaries & Chat needs attention. | Review updates');
    assert.deepEqual(result.waiting, [false, true]);
    assert.deepEqual(result.recording, [{ open: false, line: 'Updating your models… | Show progress' }, false, ['tinyasr-fa']]);
  });

  await t.test('turned down, later, Remove, and the last row', () => {
    assert.deepEqual([buttons(result.none), result.none.buttons[1][1]], [['Later', 'Update selected'], true]);
    assert.match(result.none.total, /0 MB\s+Select at least one update to continue\./);
    assert.deepEqual([result.declined.settings.declinedLanguageModels, result.declined.disk.calls], [{ fa: 'tinyasr-fa' }, []]);
    for (const view of [result.declined, result.declinedAgain]) assert.deepEqual([view.open, view.line], [false, '']);
    for (const view of [result.later, result.laterAgain]) assert.deepEqual([view.open, view.line], [false, 'Transcription or Summaries & Chat needs attention. | Review updates']);
    assert.match(result.question, /^Remove Parakeet v3 from this computer\?/);
    assert.deepEqual([result.questionCancelled, result.questionBusy], [[3, []], []], 'nothing goes while a job runs');
    assert.deepEqual(result.removed, [['better:tinyasr-fa', `old:${BIG}`], ['remove cpu']]);
    assert.deepEqual([result.lastRow.title, result.lastRow.line], ['Everything is up to date', '']);
  });

  await t.test('which starts open it', () => {
    const seen = Object.fromEntries(Object.entries(result.starts).map(([name, view]) => [name, [view.open, view.setup, ...view.stored, view.line]]));
    assert.deepEqual(seen, {
      'new install': [false, true, '0.5.6', null, ''],
      'unfinished set-up': [true, false, '0.5.6', 'waiting', ''],
      'put off': [true, false, '0.5.6', 'waiting', ''],
      'set-up open': [false, true, '0.5.6', null, ''],
      'put off, model missing': [false, false, '0.5.6', 'waiting', ''],
      'nothing to do': [false, false, '0.5.6', '', ''],
      'same version': [false, false, '0.5.6', null, ''],
      store: [true, false, '0.5.6', 'waiting', ''],
      'not known': [false, false, '0.5.6', 'waiting', ''],
      nvidia: [true, false, '0.5.6', 'waiting', ''],
    });
    assert.deepEqual([keys(result.starts.store), keys(result.starts.nvidia), result.starts.nvidia.calls], [['repair:parakeet-tdt-0.6b-v3'], ['parakeet:cuda-1'], ['repair cuda']]);
  });
});
