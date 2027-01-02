'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const path = require('node:path');
const { createElectronTestLaunch } = require('./electron-test-helpers');

const BIG = 'qwen3-asr-1.7b';
const SMALL = 'qwen3-asr-0.6b';
const TINY = 'tinyasr-fa';
const keys = (view) => view.rows.map((row) => row.key);
const wordsOf = (view, key) => view.rows.find((row) => row.key === key)?.words || '';

async function launchCases(t) {
  const launch = createElectronTestLaunch(path.join(__dirname, 'model-update-renderer-fixture.js'), { prefix: 'avanevis-model-update-', extraArgs: ['--more'] });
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

test('what a removal and the stored choice depend on, on the real page', { timeout: 300000 }, async (t) => {
  const result = await launchCases(t);
  await t.test('no case broke off', () => assert.deepEqual(result.errors, []));

  await t.test('an old model stays while the one that replaced it is not ready', () => {
    const { broken, gone, during } = result.replacementNotReady;
    const kept = 'Qwen3-ASR 1.7B was kept. TinyASR Persian is not ready.';
    for (const view of [broken.end, during]) {
      assert.deepEqual([view.installed.includes(BIG), view.settings.modelUpdateRemovals], [true, [BIG]]);
      assert.ok(view.body.includes(kept), view.body);
    }
    assert.match(wordsOf(broken.first, `old:${BIG}`), /Only removed after TinyASR Persian is ready\.$/);
    for (const view of [broken.unticked, gone.unticked]) {
      const removal = view.rows.at(-1);
      assert.deepEqual([removal.checked, removal.disabled], [false, true]);
      assert.match(removal.words, /Kept until TinyASR Persian is ready\.$/);
    }
    assert.deepEqual(keys(gone.first), [`missing:${TINY}`, `old:${BIG}`]);
    assert.match(gone.first.rows[0].words, /38 MB \| Needed for Persian\. It is not on this computer\./);
    assert.match(gone.unticked.rows[0].words, /The download will be offered again\./);
    assert.deepEqual([gone.end.installed, gone.end.title], [[TINY], 'Updates complete'], 'the download comes first, then the old model goes');
  });

  await t.test('nothing asks for the Repair of a model that the hidden update replaces', () => {
    const { before, during, asked, after, failed, title } = result.repairBannerMeanwhile;
    assert.deepEqual([before, during, after, failed], ['Repair Persian · 1.01 GB', '', '', 'Repair Persian · 1.01 GB']);
    assert.deepEqual(asked, ['Speech files are updating', 'Show progress']);
    assert.deepEqual(title, [true, 'rgba(0, 0, 0, 0)'], 'the title that gets the focus by itself has the quiet mark');
  });

  await t.test('a language picked on Record stays when a download ends', () => {
    assert.deepEqual(result.pickOnRecord, ['fa', TINY]);
  });

  await t.test('a start language chosen while the update runs stays', () => {
    const { settings } = result.startChosenMeanwhile;
    assert.deepEqual([settings.transcriptionLanguage, settings.languageModels, settings.keptAuto], ['fa', {}, undefined]);
  });

  await t.test('a model that no language needs any more is not downloaded, and one that was chosen by hand is', () => {
    const { removed, keptOld, chosen } = result.notNeededMeanwhile;
    for (const { during, end } of [removed, keptOld]) {
      assert.deepEqual(end.calls.filter((call) => call.startsWith('install')), ['install cpu']);
      assert.match(wordsOf(during, `better:${TINY}`), /Not needed any more, so it was not downloaded\./);
      assert.doesNotMatch(wordsOf(during, `better:${TINY}`), /Finished|Failed|Cancelled/);
      assert.match(during.live, /Not needed: TinyASR Persian/);
    }
    assert.deepEqual([removed.end.installed, removed.end.title], [['cpu', 'speakers'], 'Updates complete'], 'the old model goes, because nothing uses it');
    assert.ok(keptOld.end.installed.includes(BIG), 'a language uses it');
    assert.deepEqual(chosen.end.calls.filter((call) => call.startsWith('install')), ['install cpu', `install ${TINY}`]);
    assert.match(wordsOf(chosen.during, `better:${TINY}`), /Finished/);
  });

  await t.test('a model chosen by hand is not offered to be replaced at the next update', () => {
    const { stored, next } = result.chosenByHand;
    assert.deepEqual([stored.languageModels, stored.declinedLanguageModels], [{ zh: BIG }, { zh: SMALL }]);
    assert.deepEqual([next.open, next.line, next.settings.lastAppVersion], [false, '', '0.5.7']);
  });

  await t.test('a write of the settings that fails or never answers removes nothing', () => {
    const { fails, hangs, alone, retried } = result.writeFails;
    for (const view of [fails, hangs]) {
      assert.deepEqual([view.installed, view.settings.modelUpdateRemovals, view.title], [[BIG, TINY], [BIG], 'One update failed']);
      assert.match(wordsOf(view, `better:${TINY}`), /TinyASR Persian is ready, but the change may not be saved yet, so Qwen3-ASR 1\.7B was kept\. Try again\./);
      assert.deepEqual(keys(view.next), [`old:${BIG}`], 'the next start lists the rest');
    }
    assert.deepEqual([alone.installed, alone.title], [[BIG, TINY], 'Model was kept']);
    assert.match(alone.body, /Qwen3-ASR 1\.7B was kept\. Your settings could not be saved\. Try again\./);
    assert.deepEqual([retried.installed, retried.title], [[TINY], 'Updates complete']);
  });

  await t.test('the row says that the vocabulary of Qwen3-ASR is not used any more', () => {
    const [first, unticked] = result.vocabulary.map((view) => wordsOf(view, `better:${TINY}`).includes('Your custom vocabulary is not used with TinyASR.'));
    assert.deepEqual([first, unticked], [true, false]);
  });

  await t.test('an old model that was removed and downloaded again is not offered for removal', () => {
    const { removed, next } = result.downloadedAgain;
    assert.deepEqual([removed, next.open, next.line, next.installed], [[], false, '', [TINY, BIG]]);
  });

  await t.test('no better model is offered while its state or the one of the old model cannot be read', () => {
    for (const { first, next } of Object.values(result.statusFails)) {
      assert.deepEqual([first.calls, first.settings.languageModels], [['repair speakers'], { fa: BIG }]);
      assert.deepEqual(keys(next), [`better:${TINY}`, `old:${BIG}`], 'the review stays open');
    }
  });

  await t.test('Remove takes all outdated summary models, the main one last', () => {
    const { calls, title } = result.removeSummaries;
    assert.deepEqual([calls, title], [['remove gemma-4-12b', 'remove qwen3.5-4b', 'remove qwen3.5-9b'], 'Everything is up to date']);
  });

  await t.test('Remove of an add-on is refused while either add-on is being set up', () => {
    assert.deepEqual(result.removeDuringSetup, { summary: [[], true], diarization: [[], true] });
  });

  await t.test('a Parakeet version repaired in Settings is not listed any more', () => {
    const { later, back, opened } = result.repairedInSettings;
    assert.deepEqual([later, back], ['Transcription or Summaries & Chat needs attention. | Review updates', '']);
    assert.deepEqual(keys(opened), ['parakeet:cuda-1', 'speakers'], 'the window reads the states again when it opens');
  });

  await t.test('a press counts only for the window and the ticks it was made with', () => {
    const { reopened, unticked } = result.pressBeforeReopening;
    assert.deepEqual([reopened.open, reopened.calls, unticked.open, unticked.calls], [true, [], true, []]);
  });

  await t.test('stopped after a failure, the updates that never started are named', () => {
    const { stopped, end } = result.stoppedAfterFailure;
    assert.deepEqual([stopped.title, stopped.buttons.map(([label]) => label)], ['One update failed', ['Later', 'Retry updates']]);
    assert.match(stopped.total, /Summaries & Chat was not started\. Retry them to finish\.$/);
    assert.match(wordsOf(stopped, 'summary-runtime'), /Not started/);
    assert.deepEqual([end.title, end.calls.filter((name) => name === 'repair speakers').length], ['Updates complete', 1]);
  });

  await t.test('Remove names the languages that lose their model, and reads the state again after the answer', () => {
    const { question, speakers, calls, installed } = result.repairedBehindQuestion;
    assert.match(question, /Persian can’t be transcribed until you download a model for it again\./);
    assert.deepEqual([speakers, calls, installed], [[], [], [TINY]]);
  });
});
