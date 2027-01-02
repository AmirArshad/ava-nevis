'use strict';

// More cases for model-update-renderer-fixture.js (--more): what a model's removal and the stored choice depend on.

module.exports = ({ js, wait, until, start, opened, title, see, press, tick, state, quiet, key, old, persian, picture, widths, withFocus, BIG, SMALL }) => {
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
    /** The model in use needs a Repair, and the hidden window is about to replace it. */
    async repairBannerMeanwhile() {
      const banner = () => js(`(() => {
        const box = document.getElementById('parakeet-setup-banner');
        return getComputedStyle(box).display === 'none' ? '' : document.getElementById('parakeet-setup-banner-title').textContent;
      })()`);
      const seen = {};
      await start({ settings: old(SMALL), broken: [SMALL], hang: [TINY] });
      await opened();
      seen.before = await banner();
      // The hidden window has no focus of its own.
      seen.title = await withFocus(`(() => {
        const title = document.getElementById('model-update-title');
        const { outlineColor } = getComputedStyle(title);
        return [title.matches(':focus-visible'), outlineColor];
      })()`);
      await press('start');
      await downloading();
      await press('Hide');
      seen.during = await banner();
      seen.asked = await js(`(async () => {
        const answer = promptParakeetBeforeRecording(getParakeetRecordStatus());
        const words = [document.getElementById('parakeet-pre-record-title').textContent, document.getElementById('parakeet-pre-record-setup-btn').textContent];
        document.getElementById('parakeet-pre-record-cancel-btn').click();
        await answer;
        return words;
      })()`);
      await release();
      await ended();
      seen.after = await banner();

      await start({ settings: old(SMALL), broken: [SMALL], fail: [TINY] });
      await opened();
      await press('start');
      await ended();
      seen.failed = await banner();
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
    /** Persian goes, or gets its old model back by hand, while the model for English is downloaded. */
    async notNeededMeanwhile() {
      const seen = {};
      const changes = {
        removed: () => js(`saveLanguageChange(window.languageChoiceHelpers.setChosenLanguages(getLanguagePreferences(), ['en'], getLanguageContext()))`),
        keptOld: () => chooseModel('fa', BIG),
        chosen: () => chooseModel('fa', TINY),
      };
      for (const [name, change] of Object.entries(changes)) {
        await start({ ...englishAndPersian({ transcriptionLanguage: 'en' }), installed: [BIG], broken: ['speakers'], hang: ['cpu', 'speakers'] });
        await opened();
        await press('start');
        await downloading();
        await change();
        await release();
        await until(`window.electronAPI.fake.disk().calls.includes('repair speakers')`);
        const during = await look();
        await release();
        await ended();
        seen[name] = { during, end: await look() };
      }
      return seen;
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
    /** Every model is fine, and only the files of the language check are not there. */
    async languageCheckAlone() {
      const CHECK = 'language-detector';
      const settings = { onboardingCompleted: true, activeEngine: 'parakeet', recordingLanguages: ['en'], transcriptionLanguage: 'en' };
      const only = (more = {}) => ({ settings, installed: ['cpu'], languageCheck: 'not-installed', ...more });
      const again = async (scenario = {}) => { await start(scenario, { keep: true }); await quiet(); return look(); };
      const seen = {};
      await start(only());
      await opened();
      await until(`document.getElementById('model-update-total').innerText.includes('available')`);
      seen.first = await look();
      seen.details = await js(`(() => { const item = document.querySelector('.model-update-row details'); item.open = true; return item.innerText; })()`);
      seen.widths = await widths('language-check');
      await tick('language-check');
      seen.unticked = await look();
      await tick('language-check');
      await press('start');
      await ended();
      seen.done = await look();
      await picture('language-check-done');
      await press('Done');
      seen.after = await look();
      seen.second = await again();

      await start(only());
      await opened();
      await press('Later');
      seen.later = await look();
      await picture('language-check-home');
      seen.laterAgain = await again();
      seen.nextUpdate = await again({ version: '0.5.7' });
      await tick('language-check');
      await press('Later');
      seen.declined = await look();
      seen.updateAfter = await again({ version: '0.5.8' });

      await start(only());
      await opened();
      // A set-up in Settings brings the files too.
      await press('Later');
      await js(`setupParakeetEngine('repair', { skipConfirm: true })`);
      await wait(200);
      seen.broughtAlong = await look();

      await start(only({ hang: [CHECK] }));
      await opened();
      await press('start');
      await downloading();
      await until(`document.querySelector('.model-update-progress-text')?.textContent.includes('43%')`);
      seen.running = await look();
      await picture('language-check-running');
      await press('Hide');
      seen.hidden = await look();
      seen.setupList = await js(`describeSetupDownloads().models.map((item) => item.modelId)`);
      seen.cut = await again();

      await start(only({ fail: [CHECK] }));
      await opened();
      await press('start');
      await ended();
      seen.failed = await look();
      await picture('language-check-failed');
      await js(`window.electronAPI.fake.live.fail = []`);
      await press('Retry Language check');
      await ended();
      seen.retried = await look();

      await start(only({ freeBytes: 8e6 }));
      await opened();
      await press('start');
      seen.noSpace = await look();
      return seen;
    },
    /** With that row alone: nothing may be running, open or unknown when the window comes. */
    async languageCheckMoment() {
      const settings = { onboardingCompleted: true, activeEngine: 'parakeet', recordingLanguages: ['en'], transcriptionLanguage: 'en' };
      const only = (more = {}) => ({ settings, installed: ['cpu'], languageCheck: 'not-installed', ...more });
      const isOpen = () => js(`Boolean(document.querySelector('.model-update-window'))`);
      const seen = {};
      // Each: what stands in the way, and how it ends.
      const ways = {
        recording: [`setRecordingState('recording')`, `setRecordingState('idle')`],
        transcription: ['window.electronAPI.fake.setQueue(1)', 'window.electronAPI.fake.setQueue(0)'],
        summary: [`summaryGenerationMeetingId = 'm1'`, 'summaryGenerationMeetingId = null'],
        window: [`void showQuestionDialog({ title: 'A question', message: ['?'], cancelId: 'cancel', actions: [{ id: 'cancel', label: 'Cancel' }] })`, `document.querySelector('.question-dialog [data-answer="cancel"]').click()`],
        setup: [`window.fakeSetup = modelSetupRunner.add({ engine: 'tinyasr', modelId: 'tinyasr-ar', operation: 'install' })`, 'window.electronAPI.fake.release()'],
      };
      for (const [name, [begin, end]] of Object.entries(ways)) {
        await start(only({ hang: ['tinyasr-ar'], waits: true }));
        await js(`${begin}; window.electronAPI.fake.go(); null`);
        await quiet();
        const during = await isOpen();
        await js(`${end}; null`);
        // A slow computer needs more than a fixed time to open it. After the set-up it must stay away.
        await (name === 'setup' ? quiet() : opened());
        seen[name] = [during, await isOpen()];
      }
      for (const [name, scenario] of Object.entries({
        'first set-up': only({ settings: { recordingLanguages: ['en'], onboardingOpenStep: 'downloads' } }),
        'new install': { settings: {}, languageCheck: 'not-installed' },
        'no model': only({ installed: [] }),
        'not readable': only({ languageCheck: 'unknown' }),
        'no program': only({ languageCheck: 'unsupported' }),
        'status fails': only({ rejects: ['tinyasr'] }),
        'same version': only({ settings: { ...settings, lastAppVersion: '0.5.6' } }),
        store: only({ isStore: true }),
        damaged: only({ languageCheck: 'repair-required' }),
      })) {
        await start(scenario);
        await (['store', 'damaged'].includes(name) ? opened() : quiet());
        const view = await look();
        seen[name] = [view.open, view.line, view.settings.modelUpdateReview ?? null];
      }
      // A recording that starts while the window is open takes it away.
      await start(only());
      await opened();
      await js(`setRecordingState('starting')`);
      seen.taken = [await isOpen(), (await look()).calls];
      // The tick of another row brings the files or not.
      await start(only({ installed: ['cpu'], broken: ['tinyasr-ar'] }));
      await opened();
      const withRepair = await look();
      await tick('repair:tinyasr-ar');
      seen.other = [withRepair, await look()];
      await press('Later');
      seen.other.push((await look()).line);
      return seen;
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
