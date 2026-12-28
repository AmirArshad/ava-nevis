'use strict';

// The buttons and status lines of the engine, add-on and GPU settings, on the real page scripts.
// Each test clicks what a person clicks and lists what main was asked.

const test = require('node:test');
const assert = require('node:assert/strict');
const { facts, runtimePart, source } = require('./download-facts-fixtures');
const { loadRendererPage, plain } = require('./renderer-page-helpers');

const settled = async () => { for (let i = 0; i < 30; i += 1) await new Promise((resolve) => { setImmediate(resolve); }); };

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

const QWEN_READY = {
  ok: true, engine: 'qwen3-asr', status: 'ready', supported: true,
  models: [
    { id: 'qwen3-asr-0.6b', modelId: 'qwen3-asr-0.6b', installed: true, ready: true, status: 'ready', modelBytes: 1e9 },
    { id: 'qwen3-asr-1.7b', modelId: 'qwen3-asr-1.7b', installed: false, ready: false, status: 'not-installed' },
  ],
};

/** The page with its engine buttons bound. `answer` is what the questions get; `calls` lists what main was asked. */
function openEngineSettings({ answer = true, parakeet = { ok: true, status: 'ready', installed: true, device: 'cuda', adapterId: 'gpu-1' }, electronAPI = {}, ...options } = {}) {
  const calls = [];
  const questions = [];
  const record = (name, result) => async (request) => { calls.push([name, plain(request)]); return result; };
  const loaded = loadRendererPage({
    ...options,
    globals: { confirm: (text) => { questions.push(text); return answer; }, ...options.globals },
    electronAPI: {
      getTranscriptionEngineStatus: async (request) => (request?.engine === 'qwen3-asr' ? QWEN_READY : parakeet),
      setupTranscriptionEngine: record('setup', { ok: true, status: 'ready' }),
      validateTranscriptionEngine: record('validate', { ok: true, status: 'ready' }),
      removeTranscriptionEngine: record('remove', { ok: true }),
      cancelTranscriptionEngineSetup: record('cancel', { canceled: true }),
      getActiveDownloadsState: async () => ({ items: [] }),
      ...electronAPI,
    },
  });
  loaded.page.setupTranscriptionEngineSettings();
  const clickQwen = (action, modelId) => {
    const list = loaded.byId('qwen-model-list');
    const button = list.querySelectorAll('button').find((node) => node.dataset.qwenAction === action && node.dataset.modelId === modelId);
    assert.ok(button, `${action} ${modelId}`);
    list.fire('click', { target: button });
  };
  const entries = () => Object.values(plain(loaded.run('downloadsIndicatorState.entries')));
  return { ...loaded, calls, questions, clickQwen, entries };
}

/* Engine buttons */

test('each Parakeet button asks main for its own work', async () => {
  const { page, byId, calls } = openEngineSettings();
  await page.refreshTranscriptionEngineStatus();
  for (const [button, name, operation] of [
    ['parakeet-setup-btn', 'setup', 'install'],
    ['parakeet-repair-btn', 'setup', 'repair'],
    ['parakeet-validate-btn', 'validate', undefined],
    ['parakeet-remove-btn', 'remove', undefined],
  ]) {
    calls.length = 0;
    byId(button).click();
    await settled();
    assert.equal(calls.length, 1, button);
    assert.equal(calls[0][0], name, button);
    assert.equal(calls[0][1].engine, 'parakeet', button);
    assert.equal(calls[0][1].operation, operation, button);
  }
});

test('Repair of a ready Parakeet with a downloaded runtime says what it downloads, and only a yes starts it', async () => {
  const ready = { ok: true, status: 'ready', installed: true, device: 'cuda', adapterId: 'gpu-1', downloadFacts: null };
  const repairFacts = facts({
    totalBytes: 1530427740,
    parts: [runtimePart({
      bytes: 1530427740, fileCount: 12, licenses: ['MIT', 'LicenseRef-NVIDIA-Proprietary'],
      sources: [source({ host: 'files.example.org', repository: null, revision: null })],
    })],
  });
  const repair = async (parakeet, answer, options = {}) => {
    const page = openEngineSettings({ parakeet, answer, ...options });
    await page.page.refreshTranscriptionEngineStatus();
    page.calls.length = 0;
    page.byId('parakeet-repair-btn').click();
    await settled();
    return page;
  };
  const refused = await repair({ ...ready, repairFacts }, false);
  assert.deepEqual(refused.calls, []);
  assert.equal(refused.questions.length, 1);
  assert.match(refused.questions[0], /1\.53 GB \(1,530,427,740 bytes\)\nFrom files\.example\.org\nLicense: MIT, NVIDIA proprietary\n/);
  assert.equal(refused.run('parakeetEngineSettingsBusy'), false);
  assert.equal(refused.run('parakeetEngineStatus.status'), 'ready');

  const accepted = await repair({ ...ready, repairFacts }, true);
  assert.deepEqual([accepted.questions.length, accepted.calls.length, accepted.calls[0][1].operation], [1, 1, 'repair']);
  const unknown = await repair({ ...ready, repairFacts: null }, false);
  assert.match(unknown.questions[0], /size unavailable/, 'missing facts never skip the question');
  assert.deepEqual(unknown.calls, []);
  for (const silent of [{ ...ready, repairFacts: null, bundledRuntime: true }, { ...ready, status: 'repair-required', downloadFacts: repairFacts }]) {
    const page = await repair(silent, false);
    assert.deepEqual([page.questions.length, page.calls.length], [0, 1], silent.status);
  }
});

test('Repair that hits PARAKEET_DOWNLOAD_CONSENT_REQUIRED discloses model/VAD/runtime facts and only retries after yes', async () => {
  const replacementFacts = facts({
    totalBytes: 671000010,
    parts: [
      {
        kind: 'model',
        bytes: 671000000,
        fileCount: 1,
        licenses: ['CC-BY-4.0'],
        licensesConfirmed: true,
        sources: [source({ host: 'huggingface.co', repository: 'istupakov/parakeet-tdt-0.6b-v3-onnx', revision: 'abc123' })],
      },
      runtimePart({
        bytes: 10,
        fileCount: 1,
        licenses: ['MIT'],
        sources: [source({ host: 'files.example.org', repository: null, revision: null })],
      }),
    ],
  });
  const makePage = (answers, parakeet) => {
    const calls = [];
    const questions = [];
    let attempt = 0;
    const loaded = loadRendererPage({
      globals: { confirm: (text) => { questions.push(text); return answers.shift() ?? false; } },
      electronAPI: {
        getTranscriptionEngineStatus: async (request) => (request?.engine === 'qwen3-asr' ? QWEN_READY : parakeet),
        setupTranscriptionEngine: async (request) => {
          calls.push(['setup', plain(request)]);
          attempt += 1;
          if (attempt === 1) {
            return {
              ok: false,
              code: 'PARAKEET_DOWNLOAD_CONSENT_REQUIRED',
              message: 'Parakeet v3 needs to download model or voice detection files again.',
              downloadFacts: replacementFacts,
            };
          }
          return { ok: true, status: 'ready' };
        },
        validateTranscriptionEngine: async () => ({ ok: true, status: 'ready' }),
        removeTranscriptionEngine: async () => ({ ok: true }),
        cancelTranscriptionEngineSetup: async () => ({ canceled: true }),
        getActiveDownloadsState: async () => ({ items: [] }),
      },
    });
    loaded.page.setupTranscriptionEngineSettings();
    return { ...loaded, calls, questions };
  };

  const bundledReady = { ok: true, status: 'ready', installed: true, bundledRuntime: true, device: 'cuda', adapterId: 'store-gpu', downloadFacts: null, repairFacts: null };

  // Cancel on consent prompt stops without retrying.
  const cancelled = makePage([false], bundledReady);
  await cancelled.page.refreshTranscriptionEngineStatus();
  cancelled.calls.length = 0;
  cancelled.byId('parakeet-repair-btn').click();
  await settled();
  assert.equal(cancelled.questions.length, 1);
  assert.match(cancelled.questions[0], /671 MB \(671,000,010 bytes\)/);
  assert.match(cancelled.questions[0], /huggingface\.co/);
  assert.match(cancelled.questions[0], /CC BY 4\.0/);
  assert.match(cancelled.questions[0], /files\.example\.org/);
  assert.match(cancelled.questions[0], /MIT/);
  assert.equal(cancelled.calls.length, 1);
  assert.equal(cancelled.calls[0][1].allowModelDownload, undefined);
  assert.equal(cancelled.run('parakeetEngineOperationError'), '');

  // Accept retries with explicit allowModelDownload: true.
  const accepted = makePage([true], bundledReady);
  await accepted.page.refreshTranscriptionEngineStatus();
  accepted.calls.length = 0;
  accepted.byId('parakeet-repair-btn').click();
  await settled();
  assert.equal(accepted.questions.length, 1);
  assert.equal(accepted.calls.length, 2);
  assert.equal(accepted.calls[0][1].operation, 'repair');
  assert.equal(accepted.calls[0][1].allowModelDownload, undefined);
  assert.equal(accepted.calls[1][1].operation, 'repair');
  assert.equal(accepted.calls[1][1].allowModelDownload, true);
});

test('events of another Parakeet run change neither the progress nor the run that Cancel stops', async () => {
  const setup = deferred();
  const { page, run, byId, calls } = openEngineSettings({ electronAPI: { setupTranscriptionEngine: () => setup.promise } });
  await page.refreshTranscriptionEngineStatus();
  byId('parakeet-repair-btn').click();
  await settled();
  page.handleParakeetSetupProgress({ operationId: 'mine', operation: 'repair', phase: 'downloading', percent: 40 });
  page.handleParakeetSetupProgress({ operationId: 'other', operation: 'repair', phase: 'downloading', percent: 7 });
  assert.equal(run('parakeetSetupProgress.percent'), 40);
  byId('parakeet-cancel-btn').click();
  await settled();
  assert.equal(calls.at(-1)[0], 'cancel');
  assert.equal(calls.at(-1)[1].operationId, 'mine');
  setup.resolve({ ok: false, code: 'PARAKEET_SETUP_CANCELLED' });
  await settled();
});

test('another graphics card is saved and its status is read', async () => {
  const asked = [];
  const { byId, run } = openEngineSettings({
    electronAPI: { getTranscriptionEngineStatus: async (request) => { asked.push(plain(request)); return { ok: true, status: 'not-installed' }; } },
  });
  const select = byId('parakeet-adapter-select');
  select.value = 'gpu-2';
  select.selectedOptions = [{ dataset: { device: 'cuda' } }];
  select.fire('change');
  await settled();
  assert.deepEqual(asked, [{ engine: 'parakeet', adapterId: 'gpu-2', device: 'cuda' }]);
  assert.equal(run('transcriptionEnginePreferences.parakeet.adapterId'), 'gpu-2');
});

test('Qwen3-ASR: Remove asks first, Download sends the chosen model', async () => {
  for (const answer of [false, true]) {
    const { page, calls, questions, clickQwen } = openEngineSettings({ answer });
    await page.refreshQwen3AsrEngineStatus();
    clickQwen('remove', 'qwen3-asr-0.6b');
    await settled();
    assert.equal(questions.length, 1);
    assert.deepEqual(calls, answer ? [['remove', { engine: 'qwen3-asr', modelId: 'qwen3-asr-0.6b' }]] : []);
  }
  const { page, calls, clickQwen } = openEngineSettings();
  await page.refreshQwen3AsrEngineStatus();
  clickQwen('download', 'qwen3-asr-1.7b');
  await settled();
  assert.deepEqual(calls, [['setup', { engine: 'qwen3-asr', modelId: 'qwen3-asr-1.7b' }]]);
});

/* Qwen3-ASR status */

test('an old Qwen3-ASR status does not replace a newer one', async () => {
  const reads = [];
  const { page, run } = openEngineSettings({
    electronAPI: { getTranscriptionEngineStatus: () => { const read = deferred(); reads.push(read); return read.promise; } },
  });
  const older = page.refreshQwen3AsrEngineStatus();
  const newer = page.refreshQwen3AsrEngineStatus();
  await settled();
  reads[1].resolve(QWEN_READY);
  await newer;
  reads[0].resolve({ ...QWEN_READY, status: 'not-installed', models: [] });
  await older;
  assert.equal(run('qwenEngineStatus.status'), 'ready');
  assert.equal(run('qwenEngineStatus.models.length'), 2);
});

test('a Qwen3-ASR status that could not be read offers a new check, and a good check clears the error', async () => {
  let broken = true;
  const { page, clickQwen } = openEngineSettings({
    electronAPI: { getTranscriptionEngineStatus: async () => { if (broken) throw new Error('no answer'); return QWEN_READY; } },
  });
  await page.refreshQwen3AsrEngineStatus();
  const failed = page.getQwen3AsrSettingsView().models;
  for (const model of failed) assert.deepEqual(plain(model.actions).map(({ id, label }) => [id, label]), [['recheck', 'Check again']], model.id);
  assert.ok(failed.some((model) => /no answer/.test(model.errorText)));

  broken = false;
  clickQwen('recheck', 'qwen3-asr-1.7b');
  await settled();
  const good = page.getQwen3AsrSettingsView().models;
  assert.equal(good.some((model) => model.errorText), false);
  assert.deepEqual(plain(good).map((model) => model.actions[0].id), ['use', 'download']);
});

test('a Qwen3-ASR download that runs when the page opens is one row, does not hold back the first status, and leaves when it ends', async () => {
  const running = {
    id: 'qwen3-asr:qwen3-asr-1.7b', source: 'qwen3-asr', engine: 'qwen3-asr', modelId: 'qwen3-asr-1.7b', operationId: 'op', operation: 'install',
    phase: 'downloading', status: 'active', cancellable: true, downloadedBytes: 5, totalBytes: 10, percent: 50,
  };
  const { page, run, entries } = openEngineSettings({ electronAPI: { getActiveDownloadsState: async () => ({ items: [running] }) } });
  await page.hydrateActiveDownloadsIndicator();
  await page.refreshQwen3AsrEngineStatus();
  assert.equal(run('qwenEngineSettingsBusy'), true);
  assert.equal(run('qwenEngineStatus?.status'), 'ready');

  const event = { engine: 'qwen3-asr', modelId: 'qwen3-asr-1.7b', operationId: 'op', operation: 'install' };
  page.handleParakeetSetupProgress({ ...event, phase: 'downloading', downloadedBytes: 6, totalBytes: 10, percent: 60 });
  assert.deepEqual(entries().map(({ id, percent }) => [id, percent]), [['qwen3-asr', 60]]);
  page.handleParakeetSetupProgress({ ...event, phase: 'completed', percent: 100 });
  await settled();
  assert.deepEqual(entries().filter(({ status }) => status === 'active'), []);
  assert.equal(run('qwenEngineSettingsBusy'), false);
});

test('removing a Qwen3-ASR model also removes its failed download from the list, and only its own', async () => {
  const { page, entries } = openEngineSettings({ electronAPI: { setupTranscriptionEngine: async () => ({ ok: false, code: 'X', message: 'No network.' }) } });
  await page.setupQwen3AsrModel('qwen3-asr-0.6b');
  assert.deepEqual(entries().map(({ status }) => status), ['error']);
  await page.removeQwen3AsrModel('qwen3-asr-1.7b');
  assert.deepEqual(entries().map(({ status }) => status), ['error']);
  await page.removeQwen3AsrModel('qwen3-asr-0.6b');
  assert.deepEqual(entries(), []);
});

test('Parakeet progress leaves the Qwen3-ASR buttons in place, so the keyboard stays on them', async () => {
  const { page, run, byId } = openEngineSettings();
  await page.refreshQwen3AsrEngineStatus();
  const first = () => byId('qwen-model-list').querySelectorAll('button')[0];
  const before = first();
  run("parakeetEngineSettingsBusy = true; parakeetEngineOperation = 'install'");
  page.handleParakeetSetupProgress({ operationId: 'p', phase: 'downloading', downloadedBytes: 1, totalBytes: 10 });
  assert.equal(first() === before, true);
  // A real change is still drawn.
  run('qwenEngineStatus = { ...qwenEngineStatus, models: [] }');
  page.renderQwen3AsrSettings();
  assert.equal(first() === before, false);
});

/* Status reads that overlap */

function muteAddonViews(page) {
  page.getCachedDistributionMode = async () => ({});
  for (const name of [
    'updateAiAddonSettings', 'updateHomeAiAddonCTA', 'setAiAddonControlsDisabled', 'renderSummaryModelLibrary', 'updateSummaryGenerationButtons',
    'renderChatOnboardingAndComposer', 'syncSummaryRuntimeCheckingPoll', 'refreshCurrentMeetingAudioOnlyUI', 'refreshChatEligibility',
  ]) page[name] = () => {};
}

test('an add-on status read from before a removal does not replace the one after it', async () => {
  const reads = [];
  const { page, run, document } = loadRendererPage({ electronAPI: { getAiAddonStatus: () => { const read = deferred(); reads.push(read); return read.promise; } } });
  muteAddonViews(page);
  const older = page.refreshAiAddonSettings();
  await settled();
  const removal = page.withAiAddonAction(document.createElement('button'), 'Removing…', async () => ({}));
  await settled();
  assert.equal(reads.length, 2);
  reads[1].resolve({ tag: 'removed' });
  await removal;
  reads[0].resolve({ tag: 'ready' });
  assert.equal((await older).tag, 'removed');
  assert.equal(run('aiAddonStatusSnapshot.tag'), 'removed');
});

test('an add-on status that Home read before a removal does not replace the one after it, nor does its failure', async () => {
  for (const [late, shown] of [[{ tag: 'ready' }, 'removed'], [null, 'removed'], [{ tag: 'ready' }, null]]) {
    const reads = [];
    const badges = [];
    const { page, run, document } = loadRendererPage({ electronAPI: {
      getAiAddonStatus: () => { const read = deferred(); reads.push(read); return read.promise; },
      getTranscriptionEngineStatus: async () => ({}),
    } });
    muteAddonViews(page);
    page.updateHomeAiAddonCTA = (status) => { badges.push(status?.tag || null); };
    const home = page.refreshHomeAiAddonPrompt();
    await settled();
    const removal = page.withAiAddonAction(document.createElement('button'), 'Removing…', async () => ({ tag: 'removed' }));
    await settled();
    // Home answers first, while the newer read still runs, or last.
    const [homeRead, newer] = reads;
    const answerHome = () => (late ? homeRead.resolve(late) : homeRead.reject(new Error('busy')));
    if (shown) { newer.resolve({ tag: shown }); await removal; answerHome(); } else { answerHome(); await settled(); newer.resolve({ tag: 'removed' }); await removal; }
    await home;
    assert.equal(run('aiAddonStatusSnapshot.tag'), 'removed');
    assert.ok(badges.length && badges.every((tag) => tag === 'removed'), badges.join());
  }
  // Without a newer read Home shows its own.
  const { page, run } = loadRendererPage({ electronAPI: { getAiAddonStatus: async () => ({ tag: 'home' }), getTranscriptionEngineStatus: async () => ({}) } });
  muteAddonViews(page);
  await page.refreshHomeAiAddonPrompt();
  assert.equal(run('aiAddonStatusSnapshot.tag'), 'home');
});

test('the Parakeet status read for Home does not replace a newer one from Settings, nor one during a set-up', async () => {
  for (const interrupt of ['device', 'setup']) {
    const reads = [];
    const { page, run } = loadRendererPage({ electronAPI: {
      getAiAddonStatus: async () => ({}),
      getTranscriptionEngineStatus: () => { const read = deferred(); reads.push(read); return read.promise; },
    } });
    muteAddonViews(page);
    const home = page.refreshHomeAiAddonPrompt();
    await settled();
    if (interrupt === 'device') {
      const chosen = page.refreshTranscriptionEngineStatus({ adapterId: 'gpu', device: 'cuda' });
      await settled();
      reads[1].resolve({ status: 'not-installed', device: 'cuda' });
      await chosen;
    } else {
      run("parakeetEngineStatus = { status: 'not-installed', device: 'cuda' }; parakeetEngineSettingsBusy = true");
    }
    reads[0].resolve({ status: 'ready', device: 'cpu' });
    await home;
    assert.equal(run('parakeetEngineStatus.device'), 'cuda', interrupt);
  }
});

test('an engine set-up whose cancel fails can be cancelled again, and its success counts', async () => {
  for (const engine of ['qwen3-asr', 'parakeet']) {
    for (const from of ['downloads list', 'wizard or card']) {
      const isQwen = engine === 'qwen3-asr';
      const setup = deferred();
      const cancels = [];
      const toasts = [];
      const item = { source: engine, engine, operationId: 'op-1', operation: 'install', status: 'active', phase: 'downloading', percent: 10, modelId: isQwen ? 'qwen3-asr-0.6b' : null };
      const { page, run, entries } = openEngineSettings({ parakeet: { ok: true, status: 'not-installed' }, electronAPI: {
        setupTranscriptionEngine: () => setup.promise,
        cancelTranscriptionEngineSetup: async (request) => { cancels.push(plain(request).operationId); throw new Error('no answer'); },
        getActiveDownloadsState: async () => ({ items: [item] }),
      } });
      page.showAppToast = (message) => { toasts.push(message); };
      const progress = (percent) => page.handleParakeetSetupProgress({ engine, operationId: 'op-1', operation: 'install', modelId: item.modelId, phase: 'downloading', percent });
      const running = isQwen ? page.setupQwen3AsrModel('qwen3-asr-0.6b', { activateOnSuccess: true }) : page.setupParakeetEngine('install', { skipConfirm: true });
      await settled();
      progress(10);
      const cancel = async () => {
        if (from === 'downloads list') await page.cancelDownloadFromIndicator(engine);
        else await (isQwen ? page.cancelQwen3AsrSetup() : page.cancelParakeetSetup());
        await settled();
      };
      for (const attempt of [1, 2]) {
        await cancel();
        for (const when of ['at once', 'with the next progress']) {
          assert.deepEqual([cancels.length, toasts.length, entries()[0].status, entries()[0].cancellable], [attempt, attempt, 'active', true], `${engine}, ${from}, ${when}`);
          progress(10 + attempt);
        }
      }
      assert.match(toasts[0], /could not be cancelled and goes on/);
      setup.resolve({ ok: true, status: 'ready' });
      await running;
      if (isQwen) assert.equal(run('transcriptionEnginePreferences.activeEngine'), 'qwen3-asr', from);
      assert.equal(run(isQwen ? 'qwenEngineOperationError' : 'parakeetEngineOperationError'), '');
    }
  }
});

/* CUDA 13 upgrade */

test('the CUDA 13 upgrade waits for each kind of work that runs', () => {
  const cases = [
    ['', null],
    ["recordingState = 'recording'", 'recording'],
    ['transcriptionQueueState.busyCount = 1', 'transcription'],
    ["summaryGenerationMeetingId = 'm1'", 'summary'],
    ['chatState.sending = true', 'chat'],
    ["chatState.modelState = { status: 'loading' }", 'model'],
    ["chatState.modelState = { status: 'unloading' }", 'model'],
    ['parakeetEngineSettingsBusy = true', 'setup'],
    ['qwenEngineSettingsBusy = true', 'setup'],
    ["Object.assign(aiAddonDownloadState.summary, { active: true, terminal: false, error: false })", 'setup'],
    ["Object.assign(aiAddonDownloadState.diarization, { active: true, terminal: false, error: false })", 'setup'],
    ["Object.assign(aiAddonDownloadState.summary, { active: true, terminal: true })", null],
    ["downloadsIndicatorState = { ...downloadsIndicatorState, entries: { parakeet: { id: 'parakeet', source: 'parakeet', operation: 'install', status: 'active' } } }", 'setup'],
  ];
  for (const [change, code] of cases) {
    const { page, run } = loadRendererPage();
    run(change);
    assert.equal(page.getCurrentCudaMigrationActivityBlocker()?.code ?? null, code, change);
  }
  // The upgrade does not wait for the Parakeet step that it runs itself.
  const { page, run } = loadRendererPage();
  run(`${cases.at(-1)[0]}; cudaMigrationUiState.busy = true`);
  assert.equal(page.getCurrentCudaMigrationActivityBlocker(), null);
});

/* Questions before a removal, and a cancel that is not accepted */

test('Speaker Identification is removed only after a yes', async () => {
  for (const answer of [false, true]) {
    let removed = 0;
    const status = { features: { diarization: { status: 'ready', setupComplete: true, engine: 'speakrs' } } };
    const { page, run, byId } = loadRendererPage({
      globals: { confirm: () => answer },
      electronAPI: { removeDiarizationSetup: async () => { removed += 1; return status; }, getAiAddonStatus: async () => status },
    });
    muteAddonViews(page);
    page.__status = status;
    run('aiAddonStatusSnapshot = __status');
    page.setupAiAddonSettingsListeners();
    byId('remove-diarization-btn').click();
    await settled();
    assert.equal(removed, answer ? 1 : 0);
  }
});

test('the CUDA 12 runtime is removed only after a yes, and a failed removal reads the status again', async () => {
  for (const [answer, fails] of [[false, false], [true, false], [true, true]]) {
    const steps = [];
    const { page, byId } = loadRendererPage({
      globals: { confirm: () => answer, alert: () => { steps.push('message'); } },
      electronAPI: { uninstallGPU: async () => { steps.push('remove'); if (fails) throw new Error('EBUSY'); return { success: true }; } },
    });
    page.checkGPUStatus = async () => { steps.push('status'); byId('gpu-status-badge').textContent = 'Installed'; };
    await page.uninstallGPUAcceleration();
    await settled();
    assert.equal(steps.filter((step) => step === 'remove').length, answer ? 1 : 0);
    if (fails) assert.deepEqual(steps, ['remove', 'status', 'message']);
    if (fails) assert.equal(byId('gpu-status-badge').textContent, 'Installed');
  }
});

for (const [feature, method] of [['summary', 'cancelSummaryModelSetup'], ['diarization', 'cancelDiarizationSetup']]) {
  test(`${feature}: a cancel from the downloads list, the card or the wizard stays only when main accepts it`, async () => {
    for (const from of ['downloads list', 'card', 'wizard']) {
      for (const [outcome, answer] of [['accepted', { canceled: true }], ['refused', { canceled: false }], ['failed', null]]) {
        let asked = 0;
        const { page, run, byId } = loadRendererPage({ electronAPI: {
          [method]: async () => { asked += 1; if (!answer) throw new Error('no answer'); return answer; },
          getActiveDownloadsState: async () => ({ items: [] }),
        } });
        page.setupAiAddonSettingsListeners();
        page.setAiAddonProgressState(feature, { active: true, modelId: 'gemma-4-e4b', message: 'Downloading', percent: 20 });
        if (from === 'downloads list') {
          page.__entry = { id: feature, source: feature, status: 'active', cancellable: true };
          run(`downloadsIndicatorState = { ...downloadsIndicatorState, entries: { [__entry.id]: __entry } }`);
          await page.cancelDownloadFromIndicator(feature);
        } else if (from === 'wizard') {
          await (feature === 'summary' ? page.cancelOnboardingSummarySetup() : page.cancelOnboardingDiarizationSetup());
        } else if (feature === 'summary') {
          page.createSummaryCardCancelButton().click();
        } else {
          byId('cancel-diarization-btn').click();
        }
        await settled();
        const label = `${from}, ${outcome}`;
        const state = run(`aiAddonDownloadState.${feature}`);
        assert.equal(asked, 1, label);
        assert.equal(state.cancelling, outcome === 'accepted', label);
        assert.equal(state.message, outcome === 'accepted' ? 'Cancelling and removing partial files…' : 'Downloading', label);
        assert.equal(state.active, true, label);
      }
    }
  });
}

test('a cancelled summary set-up says so on the card, also after a check', () => {
  const { page } = loadRendererPage();
  for (const message of ['Setup check cancelled.', 'Summaries & Chat setup was cancelled.']) {
    const badge = page.formatSummaryModelStateBadge({}, { activeModel: true, progress: { active: true, terminal: true, error: false, message }, installed: false });
    assert.equal(badge.text, 'Cancelled', message);
  }
});

test('the Home button of Speaker Identification names source and licence before the download', async () => {
  const downloadFacts = facts();
  const questions = [];
  const status = { features: { diarization: { status: 'notConfigured', setupComplete: false, engine: 'speakrs', storage: { downloadFacts } } } };
  const { page, run, byId } = loadRendererPage({ globals: { confirm: (text) => { questions.push(text); return false; } } });
  muteAddonViews(page);
  page.__status = status;
  run('aiAddonStatusSnapshot = __status');
  page.setupAiAddonSettingsListeners();
  byId('home-setup-diarization-btn').click();
  await settled();
  assert.equal(questions.length, 1);
  const { sources } = page.downloadFactsHelpers.describeDownloadFacts(downloadFacts);
  assert.equal(sources.length, 2);
  assert.match(questions[0], /Source and license:/);
  for (const source of sources) assert.ok(questions[0].includes(source), source);
});

/* Dialogs of the summary models */

/** Opens a dialog of the page, does something in it and returns the answer. */
async function answerDialog(open, act) {
  const { page, document } = loadRendererPage();
  page.Option = function Option(text, value) { return Object.assign(document.createElement('option'), { textContent: text, value }); };
  const createElement = document.createElement;
  document.createElement = (tag) => Object.assign(createElement(tag), tag === 'select' ? { add(option) { this.append(option); this.value ||= option.value; } } : {});
  const before = document.body.children.length;
  const answer = open(page);
  const overlay = document.body.children.at(-1);
  assert.equal(document.body.children.length, before + 1);
  act({
    press: (label) => overlay.querySelectorAll('button').find((button) => button.textContent === label).onclick(),
    key: (key) => overlay.onkeydown({ key, preventDefault() {} }),
    select: overlay.querySelector('select'),
  });
  const result = await answer;
  assert.equal(document.body.children.length, before);
  return result;
}

test('the question before a model is unloaded: only its main button says yes', async () => {
  const open = (page) => page.confirmUnloadSummaryModel({ loadedModelName: 'A', targetModelName: 'B' });
  assert.equal(await answerDialog(open, ({ press }) => press('Unload and continue')), true);
  assert.equal(await answerDialog(open, ({ press }) => press('Cancel')), false);
  assert.equal(await answerDialog(open, ({ key }) => key('Escape')), false);
});

test('the window for a new main model: only its main button removes, with the chosen model', async () => {
  const open = (page) => page.chooseSummaryReplacement({ modelName: 'A', reclaimableBytes: 1 }, [{ modelName: 'B', modelId: 'b' }, { modelName: 'C', modelId: 'c' }]);
  assert.equal(await answerDialog(open, ({ press, select }) => { select.value = 'c'; press('Remove model'); }), 'c');
  assert.equal(await answerDialog(open, ({ press }) => press('Cancel')), null);
  assert.equal(await answerDialog(open, ({ key }) => key('Escape')), null);
});
