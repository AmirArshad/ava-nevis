'use strict';

// More cases for model-update-renderer-fixture.js (--more): what a model's removal and the stored choice depend on.

module.exports = ({ js, wait, until, start, opened, title, see, press, tick, state, quiet, key, old, persian, BIG, SMALL }) => {
  const TINY = 'tinyasr-fa';
  /** The window, the line on Home, the disk and the settings together. */
  const look = async () => {
    const [view, { disk, settings }] = [await see(), await state()];
    return { ...view, rows: (view.rows || []).map((row) => ({ ...row, words: row.words.join(' | ') })), installed: disk.installed, calls: disk.calls, settings };
  };
  const ended = async () => {
    await until('!isModelUpdateRunning()');
    await wait(150);
  };
  const downloading = () => until(`Boolean(document.querySelector('.model-update-progress-text'))`);
  const release = () => js('window.electronAPI.fake.release()');
  /** A run before was cut off after the choice was stored: the old model waits for its removal. */
  const leftOver = (more = {}) => ({ settings: old(BIG, { languageModels: {}, usualLanguage: 'fa', lastAppVersion: '0.5.5', modelUpdateReview: 'later', modelUpdateRemovals: [BIG] }), installed: [BIG], ...more });
  const englishAndPersian = (more = {}) => ({ settings: old(BIG, { recordingLanguages: ['en', 'fa'], ...more }), installed: [BIG, 'cpu'], hang: [TINY] });
  const chooseModel = (code, modelId) => js(`saveLanguageChange(window.languageChoiceHelpers.setLanguageModel(getLanguagePreferences(), '${code}', '${modelId}', getLanguageContext()))`);
  const pressRow = (label) => js(`[...document.querySelectorAll('.model-update-row button')].find((button) => button.textContent === '${label}').click()`);
  const answerRemove = () => js(`document.querySelector('.question-dialog [data-answer="remove"]').click()`);
  return {
    /** The replacement needs Repair, or is gone, or goes while a later row still runs. */
    async replacementNotReady() {
      const seen = {};
      await start(leftOver({ broken: [TINY], fail: [TINY] }));
      await opened();
      seen.broken = { first: await look() };
      await tick(`repair:${TINY}`);
      seen.broken.unticked = await look();
      await tick(`repair:${TINY}`);
      await press('start');
      await ended();
      seen.broken.end = await look();

      await start(leftOver());
      await opened();
      seen.gone = { first: await look() };
      const row = `missing:${TINY}`;
      if (seen.gone.first.rows.some(({ key: name }) => name === row)) {
        await tick(row);
        seen.gone.unticked = await look();
        await tick(row);
      }
      await press('start');
      await ended();
      seen.gone.end = await look();

      await start(persian({ broken: ['speakers'], hang: ['speakers'] }));
      await opened();
      await press('start');
      await until(`window.electronAPI.fake.disk().calls.includes('repair speakers')`);
      await js(`removeLanguageModel('${TINY}')`);
      await release();
      await ended();
      seen.during = await look();
      return seen;
    },
    async pickOnRecord() {
      await start(englishAndPersian({ transcriptionLanguage: 'en' }));
      await opened();
      await press('start');
      await downloading();
      await press('Hide');
      await js(`pickRecordLanguage('fa')`);
      await release();
      await ended();
      return js('[getRecordLanguage(), getTranscriptionModel().modelId]');
    },
    async startChosenMeanwhile() {
      await start(englishAndPersian({ transcriptionLanguage: 'auto' }));
      await opened();
      await press('start');
      await downloading();
      await press('Hide');
      await js(`(() => {
        const select = document.querySelector('#languages-start select');
        select.value = 'fa';
        select.dispatchEvent(new Event('change', { bubbles: true }));
      })()`);
      await release();
      await ended();
      return look();
    },
    /** Another model chosen on the languages page, then the next update. */
    async chosenByHand() {
      await start({ settings: old(SMALL, { recordingLanguages: ['zh'], transcriptionLanguage: 'zh', lastAppVersion: '0.5.6' }), installed: [SMALL, BIG] });
      await quiet();
      await chooseModel('zh', BIG);
      const stored = (await state()).settings;
      await start({ version: '0.5.7' }, { keep: true });
      await quiet();
      return { stored, next: await look() };
    },
    async writeFails() {
      const seen = {};
      for (const write of ['fails', 'hangs']) {
        await start(persian({ write }));
        await opened();
        await press('start');
        await ended();
        seen[write] = await look();
        await start({ settings: {} }, { keep: true });
        await opened();
        seen[write].next = await look();
      }
      // The same run of the app: the old model alone is left, and the settings still cannot be written.
      await start(leftOver({ installed: [BIG, TINY], write: 'fails' }));
      await opened();
      await press('start');
      await ended();
      seen.alone = await look();
      await start(persian({ write: 'fails' }));
      await opened();
      await press('start');
      await ended();
      await js(`window.electronAPI.fake.live.write = ''`);
      await press('Retry TinyASR Persian');
      await ended();
      seen.retried = await look();
      return seen;
    },
    async vocabulary() {
      await start(persian({ settings: old(BIG, { qwen3Asr: { modelId: BIG, contextTerms: 'metformin, HbA1c' } }) }));
      await opened();
      const first = await look();
      await tick(`better:${TINY}`);
      return [first, await look()];
    },
    /** The status of the add-ons fails, so not every state is known. */
    async downloadedAgain() {
      await start(leftOver({ installed: [BIG, TINY], rejects: ['ai'] }));
      await quiet();
      await js(`removeLanguageModel('${BIG}')`);
      const removed = (await state()).settings.modelUpdateRemovals;
      await js(`setupQwen3AsrModel('${BIG}')`);
      await start({}, { keep: true });
      await quiet();
      return { removed, next: await look() };
    },
    async statusFails() {
      const seen = {};
      for (const engine of ['tinyasr', 'qwen3-asr']) {
        await start(persian({ rejects: [engine], broken: ['speakers'] }));
        await opened();
        await press('start');
        await ended();
        const first = await look();
        await js('closeModelUpdateWindow()');
        await start({}, { keep: true });
        await quiet();
        await js(`document.getElementById('model-update-card-btn').click()`);
        seen[engine] = { first, next: await look() };
      }
      return seen;
    },
    async removeSummaries() {
      await start({ settings: old(BIG, { languageModels: {}, usualLanguage: 'fa' }), installed: [TINY], broken: ['qwen3.5-9b', 'gemma-4-12b', 'qwen3.5-4b'] });
      await opened();
      await pressRow('Remove');
      await wait();
      await answerRemove();
      await wait(400);
      return look();
    },
    async removeDuringSetup() {
      const seen = {};
      for (const [part, broken] of [['summary', ['speakers']], ['diarization', ['qwen3.5-9b']]]) {
        await start({ settings: old(BIG, { languageModels: {}, usualLanguage: 'fa' }), installed: [TINY], broken });
        await opened();
        await js(`setAiAddonProgressState('${part}', { active: true, terminal: false, error: false, percent: 10, message: '' })`);
        await pressRow('Remove');
        await wait();
        await answerRemove();
        await wait(300);
        seen[part] = [(await state()).disk.calls, await js(`document.body.innerText.includes(SETUP_BLOCKED_MESSAGE)`)];
      }
      return seen;
    },
    async repairedInSettings() {
      await start({ gpu: true, settings: { onboardingCompleted: true, activeEngine: 'parakeet', recordingLanguages: ['en'], transcriptionLanguage: 'auto' }, installed: ['cpu'], broken: ['cuda'] });
      await opened();
      await press('Later');
      const later = (await see()).line;
      await js(`chooseParakeetAdapter('cuda-1', parakeetEngineStatus.availableAdapters)`);
      await wait(200);
      await js(`setupParakeetEngine('repair', { skipConfirm: true })`);
      await js(`chooseParakeetAdapter('cpu-1', parakeetEngineStatus.availableAdapters)`);
      await wait(200);
      const back = (await see()).line;
      // Something outside this page changed the files: the window reads the states again when it opens.
      await js(`window.electronAPI.fake.disk().broken.push('speakers', 'cuda'); window.electronAPI.fake.disk().installed = ['cpu']; openModelUpdateWindow()`);
      await wait(300);
      return { later, back, opened: await look() };
    },
    async pressBeforeReopening() {
      const seen = {};
      const begin = async () => {
        await start(persian({ broken: ['speakers'] }));
        await opened();
        await tick(`better:${TINY}`);
        await js(`window.electronAPI.fake.live.holdSpace = true`);
        await press('start');
      };
      const answer = async () => {
        await js(`window.electronAPI.fake.live.holdSpace = false`);
        await release();
        await wait(300);
        return look();
      };
      await begin();
      // The first read of the free space is held too, and it is the one of the press that is let go.
      await js(`window.electronAPI.fake.live.holdSpace = false`);
      await press('Later');
      await js(`openModelUpdateWindow()`);
      seen.reopened = await answer();
      await begin();
      await tick('speakers');
      seen.unticked = await answer();
      return seen;
    },
    async stoppedAfterFailure() {
      await start(persian({ settings: old(BIG, { languageModels: {}, usualLanguage: 'fa' }), installed: [], broken: [TINY, 'speakers', 'qwen3.5-9b'], fail: [TINY], hang: ['speakers'] }));
      await opened();
      await press('start');
      await until(`window.electronAPI.fake.disk().calls.includes('repair speakers')`);
      await press('Stop after this update');
      await release();
      await ended();
      const stopped = await look();
      await js(`window.electronAPI.fake.live.fail = []`);
      await press(stopped.buttons.at(-1)[0]);
      await ended();
      return { stopped, end: await look() };
    },
    /** The state of a model changes while the question about it stands. */
    async repairedBehindQuestion() {
      await start({ settings: old(BIG, { languageModels: {}, usualLanguage: 'fa' }), installed: [TINY], broken: ['speakers'] });
      await opened();
      await pressRow('Remove');
      await wait();
      await js(`(() => { const disk = window.electronAPI.fake.disk(); disk.broken = []; disk.installed.push('speakers'); })()`);
      await answerRemove();
      await wait(400);
      const speakers = (await state()).disk.calls;

      await start({ settings: old(BIG, { languageModels: {}, usualLanguage: 'fa' }), installed: [], broken: [TINY] });
      await opened();
      await pressRow('Remove');
      await wait();
      const question = await js(`document.querySelector('.question-dialog').innerText`);
      await js(`(() => { const disk = window.electronAPI.fake.disk(); disk.broken = []; disk.installed = ['${TINY}']; })()`);
      await answerRemove();
      await wait(400);
      return { question, speakers, ...(await look()) };
    },
  };
};
