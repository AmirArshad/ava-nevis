'use strict';

/** Which engine a Retry uses: what is saved with the recording, against what is chosen in Settings and ready. */

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  canStillBeTranscribed, describeRetryEngine, describeRetryUse, getParakeetEngineState, isUnsupportedLanguageCode,
  resolveTranscriptionRetryAvailability, waitsForTranscribe,
} = require('../../src/renderer/transcription-retry-helpers');

const SMALL = 'qwen3-asr-0.6b';
const LARGE = 'qwen3-asr-1.7b';
const CONTEXTS = {
  parakeet: {
    ready: { parakeetStatus: { status: 'ready' } },
    repair: { parakeetStatus: { status: 'repair-required', installed: true } },
    'setting-up': { parakeetStatus: { status: 'not-installed' }, parakeetOperation: 'install' },
    setup: { parakeetStatus: { status: 'not-installed' } },
    'device-unavailable': { parakeetStatus: { status: 'device-unavailable' } },
    checking: { parakeetStatus: null },
    unknown: { parakeetStatus: { status: 'unknown' } },
  },
  'qwen3-asr': {
    ready: { qwenStatus: { status: 'ready', supported: true, models: [{ id: SMALL, status: 'ready', ready: true, installed: true }] } },
    repair: { qwenStatus: { status: 'repair-required', supported: true, models: [{ id: SMALL, status: 'repair-required', needsRepair: true }] } },
    'setting-up': { qwenStatus: { status: 'not-installed', supported: true, models: [] }, qwenOperation: 'install', qwenOperationModelId: SMALL },
    setup: { qwenStatus: { status: 'not-installed', supported: true, models: [{ id: SMALL, status: 'not-installed' }] } },
    checking: { qwenStatus: null },
    unknown: { qwenStatus: { status: 'unknown', supported: true, models: [] } },
  },
};
const GROUPS = {
  ready: 'ready', repair: 'blocked', 'setting-up': 'blocked', setup: 'blocked', 'device-unavailable': 'blocked', checking: 'open', unknown: 'open',
};
const SAVED = {
  none: [null, 'parakeet'],
  parakeet: [{ engine: 'parakeet', language: 'en' }, 'parakeet'],
  'qwen3-asr': [{ engine: 'qwen3-asr', modelId: SMALL, language: 'en' }, 'qwen3-asr'],
  whisper: [{ engine: 'whisper', language: 'en', modelSize: 'small' }, 'parakeet'],
};
// Two engines: which one runs, and whether the click first asks for a status that is not known yet.
const TWO_ENGINES = {
  ready: { ready: ['chosen'], blocked: ['chosen'], open: ['chosen'] },
  blocked: { ready: ['saved'], blocked: ['chosen'], open: ['saved', 'check'] },
  open: { ready: ['saved', 'check'], blocked: ['chosen', 'check'], open: ['saved', 'check'] },
};

const recording = (request, extra = {}) => ({
  id: 'm1', transcriptionStatus: 'failed', language: 'en', ...(request ? { transcriptionRequest: request } : {}), ...extra,
});
const settings = (activeEngine, extra = {}) => ({ preferences: { activeEngine, transcriptionLanguage: 'fr', qwen3Asr: { modelId: SMALL }, ...extra } });

test('Retry uses the chosen engine when it is ready, otherwise the saved one, and never stops a Retry that worked', () => {
  let cases = 0;
  for (const [name, [request, savedEngine]] of Object.entries(SAVED)) {
    for (const chosenEngine of ['parakeet', 'qwen3-asr']) {
      for (const [parakeetState, parakeet] of Object.entries(CONTEXTS.parakeet)) {
        for (const [qwenState, qwen] of Object.entries(CONTEXTS['qwen3-asr'])) {
          for (const extra of [{}, { transcriptionStatus: 'pending' }, { transcriptionError: 'AUDIO_ONLY_NOT_TRANSCRIBED' }]) {
            const label = JSON.stringify({ saved: name, chosenEngine, parakeetState, qwenState, ...extra });
            const states = { parakeet: parakeetState, 'qwen3-asr': qwenState };
            const retry = resolveTranscriptionRetryAvailability(recording(request, extra), { ...settings(chosenEngine), ...parakeet, ...qwen });
            const isSaved = request?.engine === savedEngine;
            const [expected, check] = savedEngine === chosenEngine
              ? ['saved']
              : TWO_ENGINES[GROUPS[states[chosenEngine]]][GROUPS[states[savedEngine]]];
            const engine = expected === 'chosen' ? chosenEngine : savedEngine;
            // The language in Settings (fr) never goes along: main adds the one of the recording. Without a usable
            // saved request main hears which engine runs, except a Parakeet that is not ready.
            let selection = engine === 'parakeet' ? { engine } : { engine, modelId: SMALL };
            if (isSaved ? expected === 'saved' : (engine === 'parakeet' && parakeetState !== 'ready')) selection = null;
            // Named when it is not the saved engine, or not the chosen one when nothing usable is saved.
            const isNamed = Boolean(selection) && (isSaved || chosenEngine === 'qwen3-asr')
              && !(expected === 'saved' && states[chosenEngine] === 'checking');
            const engineLabel = engine === 'parakeet' ? 'Parakeet v3' : 'Qwen3-ASR 0.6B';
            const isLanguageNamed = engine === 'qwen3-asr' && !(isSaved && expected === 'saved');
            assert.equal(retry.available, true, label);
            assert.equal(retry.engine, engine, label);
            assert.equal(retry.engineChanged, isNamed, label);
            assert.equal(retry.needsCheck, check === 'check', label);
            assert.equal(retry.state, states[chosenEngine] === 'checking' ? 'checking' : states[engine], label);
            assert.equal(retry.engineLabel, engineLabel, label);
            assert.equal(retry.runLabel, selection || request ? `${engineLabel}${isLanguageNamed ? ' in English' : ''}` : '', label);
            assert.deepEqual(retry.selection, selection, label);
            assert.equal(describeRetryEngine(retry), isNamed ? `Uses ${retry.runLabel}.` : '', label);
            // Every Retry names its engine, unless the chosen one is still checked or only main knows.
            const isOpen = savedEngine !== chosenEngine && expected === 'saved' && states[chosenEngine] === 'checking';
            assert.equal(describeRetryUse(retry), retry.runLabel && !isOpen ? `Uses ${retry.runLabel}.` : '', label);
            cases += 1;
          }
        }
      }
    }
  }
  assert.equal(cases, 4 * 2 * 7 * 6 * 3);
});

test('a click asks only for the statuses that decide', () => {
  const ask = (chosen, parakeet, qwen, extra) => {
    const retry = resolveTranscriptionRetryAvailability(recording(null, extra), {
      ...settings(chosen), ...CONTEXTS.parakeet[parakeet], ...CONTEXTS['qwen3-asr'][qwen],
    });
    return [retry.needsCheck, retry.uncheckedEngines];
  };
  assert.deepEqual(ask('qwen3-asr', 'checking', 'ready'), [false, []]);
  assert.deepEqual(ask('qwen3-asr', 'ready', 'checking'), [true, ['qwen3-asr']]);
  assert.deepEqual(ask('qwen3-asr', 'checking', 'checking'), [true, ['qwen3-asr', 'parakeet']]);
  // Only one engine is possible, so an ordinary Retry starts at once. An audio-only recording still shows the state.
  assert.deepEqual(ask('parakeet', 'checking', 'checking'), [false, ['parakeet']]);
});

test('a language that the ready engine does not have goes to the model that has it, and never becomes Auto-detect', () => {
  const both = (chosen, parakeet, qwen) => ({ ...settings(chosen), ...CONTEXTS.parakeet[parakeet], ...CONTEXTS['qwen3-asr'][qwen] });
  for (const [meeting, context, expected] of [
    // Nothing is saved, so the language says which model it is.
    [recording(null, { language: 'fa' }), both('qwen3-asr', 'setup', 'ready'), 'qwen3-asr'],
    [recording(null, { language: 'fa' }), both('parakeet', 'ready', 'ready'), 'tinyasr'],
    [recording(null, { language: 'bg' }), both('qwen3-asr', 'setup', 'ready'), 'tinyasr'],
    [recording(null, { language: 'xx' }), both('parakeet', 'ready', 'ready'), /^Parakeet v3 only transcribes 25 European languages, not XX\./],
    [recording(null, { language: 'bg' }), both('qwen3-asr', 'ready', 'ready'), 'parakeet'],
    [recording({ engine: 'whisper', language: 'zh' }), both('qwen3-asr', 'ready', 'ready'), 'qwen3-asr'],
    [recording({ engine: 'whisper', language: 'zh' }), both('parakeet', 'ready', 'ready'), 'qwen3-asr'],
    [recording({ engine: 'qwen3-asr', modelId: SMALL, language: 'fa' }), both('parakeet', 'ready', 'ready'), 'qwen3-asr'],
    // The saved engine could take these, so they keep their Retry (see the next test).
    [recording({ engine: 'qwen3-asr', modelId: SMALL, language: 'fa' }), both('parakeet', 'ready', 'setup'), 'qwen3-asr'],
    [recording({ engine: 'parakeet', language: 'bg' }), both('qwen3-asr', 'setup', 'ready'), 'parakeet'],
    [recording({ engine: 'parakeet', language: 'auto' }), both('qwen3-asr', 'setup', 'ready'), 'qwen3-asr'],
  ]) {
    const retry = resolveTranscriptionRetryAvailability(meeting, context);
    const label = JSON.stringify([meeting, expected.toString()]);
    assert.equal(retry.available, typeof expected === 'string', label);
    if (typeof expected === 'string') {
      assert.equal(retry.engine, expected, label);
      // Main has the language of the recording. TinyASR is always told it.
      assert.equal(retry.selection?.language, expected === 'tinyasr' ? meeting.language : undefined, label);
    } else {
      assert.match(retry.reason, expected, label);
      assert.equal(isUnsupportedLanguageCode(retry.code), true, label);
      assert.equal(retry.selection, null, label);
    }
  }
});

test('a ready engine that cannot take the recording leaves Retry with the saved engine, and says what that one needs', () => {
  const NEEDS = {
    repair: '. Repair it in Settings > Transcription first.',
    'setting-up': ', which is still setting up.',
    setup: '. Set it up in Settings > Transcription first.',
    'device-unavailable': ', but its device isn’t available. Check it in Settings > Transcription.',
  };
  let cases = 0;
  for (const [request, chosen, reason, refusal] of [
    [{ engine: 'qwen3-asr', modelId: SMALL, language: 'ja' }, 'parakeet', 'The current speech setup can’t transcribe Japanese.', 'Parakeet v3 only transcribes 25 European languages, not Japanese.'],
    [{ engine: 'parakeet', language: 'bg' }, 'qwen3-asr', 'The current speech setup can’t transcribe Bulgarian.', 'Qwen3-ASR doesn’t transcribe Bulgarian.'],
  ]) {
    const engineLabel = request.engine === 'parakeet' ? 'Parakeet v3' : 'Qwen3-ASR 0.6B';
    for (const [state, own] of Object.entries(CONTEXTS[request.engine])) {
      for (const transcriptionStatus of ['failed', 'pending', 'completed']) {
        const ready = chosen === 'parakeet'
          ? { parakeetStatus: { status: 'ready', device: 'cpu' } }
          : { qwenStatus: { ...CONTEXTS['qwen3-asr'].ready.qwenStatus, device: 'cpu' } };
        const retry = resolveTranscriptionRetryAvailability(recording(request, { transcriptionStatus }), { ...settings(chosen), ...own, ...ready });
        const label = JSON.stringify([request, state, transcriptionStatus]);
        assert.deepEqual([retry.available, retry.engine, retry.selection, retry.runLabel], [true, request.engine, null, engineLabel], label);
        assert.equal(describeRetryEngine(retry), NEEDS[state] ? `Uses ${engineLabel}${NEEDS[state]} ${reason}` : '', label);
        cases += 1;
      }
    }
    // A saved engine that this build or device does not have gives no Retry, only the reason.
    const missing = request.engine === 'parakeet'
      ? { parakeetStatus: { status: 'unsupported' }, qwenStatus: { ...CONTEXTS['qwen3-asr'].ready.qwenStatus, device: 'cpu' } }
      : { parakeetStatus: { status: 'ready', device: 'cpu' }, qwenStatus: { status: 'unsupported', supported: false, models: [] } };
    const refused = resolveTranscriptionRetryAvailability(recording(request), { ...settings(chosen), ...missing });
    assert.deepEqual([refused.available, describeRetryEngine(refused)], [false, '']);
    assert.ok(refused.reason.startsWith(refusal), refused.reason);
  }
  assert.equal(cases, (7 + 6) * 3);
});

test('a request saved for the GPU goes to the CPU only with the engine chosen in Settings, and says so', () => {
  const qwenOn = (device) => ({ qwenStatus: { ...CONTEXTS['qwen3-asr'].ready.qwenStatus, device } });
  const gpu = recording({ engine: 'parakeet', language: 'en', adapterId: 'parakeet-onnx-linux-cuda-v1' });
  const cpu = recording({ engine: 'parakeet', language: 'en', adapterId: 'parakeet-onnx-linux-cpu-v1' });
  const none = { parakeetStatus: { status: 'not-installed' } };
  const resolve = (meeting, context, extra) => resolveTranscriptionRetryAvailability(meeting, { ...settings('qwen3-asr', extra), ...none, ...context });
  for (const [meeting, device, movesToCpu] of [[gpu, 'cpu', true], [gpu, 'cuda', false], [cpu, 'cpu', false]]) {
    const retry = resolve(meeting, qwenOn(device));
    assert.deepEqual([retry.available, retry.engine, retry.selection.allowCpu], [true, 'qwen3-asr', movesToCpu || undefined]);
    assert.match(describeRetryEngine(retry), /^Uses Qwen3-ASR 0\.6B in English\./);
    assert.equal(/on your processor/.test(describeRetryEngine(retry)), movesToCpu);
  }
  // The chosen engine wins although the saved one is ready on the GPU, as for every other recording.
  const both = resolve(gpu, { ...qwenOn('cpu'), parakeetStatus: { status: 'ready', adapterId: 'parakeet-onnx-linux-cuda-v1' } });
  assert.deepEqual([both.engine, both.selection.allowCpu], ['qwen3-asr', true]);
  // A finished recording keeps the engine of its transcript.
  const finished = { ...gpu, transcriptionStatus: 'completed' };
  assert.equal(resolve(finished, { ...qwenOn('cpu'), parakeetStatus: { status: 'ready', adapterId: 'parakeet-onnx-linux-cuda-v1' } }).selection, null);
  // The other direction: the device of the chosen Parakeet comes from Settings, or from its status.
  const qwenGpu = recording({ engine: 'qwen3-asr', modelId: SMALL, language: 'en', device: 'cuda' });
  for (const [parakeet, parakeetStatus, movesToCpu] of [
    [{ adapterId: 'parakeet-onnx-win-cpu-v1' }, { status: 'ready' }, true],
    [{ adapterId: 'parakeet-onnx-win-cuda-v1', device: 'cuda' }, { status: 'ready' }, false],
    [undefined, { status: 'ready', device: 'cpu' }, true],
    [undefined, { status: 'ready', device: 'cuda' }, false],
  ]) {
    const retry = resolveTranscriptionRetryAvailability(qwenGpu, { ...settings('parakeet', { parakeet }), parakeetStatus, ...CONTEXTS['qwen3-asr'].setup });
    assert.deepEqual([retry.available, retry.engine, retry.selection.allowCpu], [true, 'parakeet', movesToCpu || undefined], JSON.stringify([parakeet, parakeetStatus]));
  }
});

test('the app itself never moves a request saved for the GPU to the CPU', () => {
  // This build has no Qwen3-ASR, so Parakeet stands in for the engine in Settings. The user did not choose it.
  const store = { qwenStatus: { status: 'unsupported', supported: false, models: [] } };
  const qwenGpu = recording({ engine: 'qwen3-asr', modelId: SMALL, language: 'en', device: 'cuda' });
  const standIn = resolveTranscriptionRetryAvailability(qwenGpu, { ...settings('qwen3-asr'), ...store, parakeetStatus: { status: 'ready', device: 'cpu' } });
  assert.deepEqual([standIn.available, standIn.code, standIn.selection], [false, 'TRANSCRIPTION_GPU_REQUIRED', null]);
  assert.match(standIn.reason, /needs a graphics card \(GPU\), but transcription is set to the processor/);
  assert.equal(isUnsupportedLanguageCode(standIn.code), false);
  // The saved engine is the chosen one: another model keeps the device, and a missing graphics card changes nothing.
  for (const modelId of [SMALL, LARGE]) {
    const retry = resolveTranscriptionRetryAvailability(qwenGpu, {
      ...settings('qwen3-asr', { qwen3Asr: { modelId, device: 'cpu' } }), parakeetStatus: { status: 'ready', device: 'cpu' },
      qwenStatus: { status: 'ready', supported: true, device: 'cuda', models: [SMALL, LARGE].map((id) => ({ id, status: 'ready', ready: true })) },
    });
    assert.deepEqual([retry.engine, retry.selection?.device, retry.selection?.allowCpu], ['qwen3-asr', modelId === LARGE ? 'cuda' : undefined, undefined]);
  }
  const parakeetGpu = recording({ engine: 'parakeet', language: 'en', adapterId: 'parakeet-onnx-win-cuda-v1' });
  const missingCard = resolveTranscriptionRetryAvailability(parakeetGpu, {
    ...settings('parakeet'), parakeetStatus: { status: 'ready', device: 'cpu', adapterId: 'parakeet-onnx-win-cpu-v1' }, ...CONTEXTS['qwen3-asr'].ready,
  });
  assert.deepEqual([missingCard.engine, missingCard.selection], ['parakeet', null]);
});

test('a waiting recording waits for the user only when nothing usable is saved and only Qwen3-ASR is installed', () => {
  const waiting = (request) => recording(request, { transcriptionStatus: 'pending' });
  const only = { ...CONTEXTS.parakeet.setup, ...CONTEXTS['qwen3-asr'].ready };
  for (const [meeting, context, expected] of [
    [waiting(null), only, true],
    [waiting({ engine: 'whisper', language: 'en' }), only, true],
    [waiting(null), { ...only, ...CONTEXTS['qwen3-asr'].repair }, true],
    [waiting({ engine: 'parakeet', language: 'en' }), only, false],
    [waiting({ engine: 'qwen3-asr', modelId: SMALL, language: 'en' }), only, false],
    [recording(null), only, false],
    [waiting(null), { ...only, ...CONTEXTS.parakeet.ready }, false],
    [waiting(null), { ...only, ...CONTEXTS.parakeet.checking }, false],
    [waiting(null), { ...only, ...CONTEXTS['qwen3-asr'].setup }, false],
    [waiting(null), { ...only, ...CONTEXTS['qwen3-asr'].checking }, false],
    [waiting(null), {}, false],
    [null, only, false],
  ]) {
    assert.equal(waitsForTranscribe(meeting, context), expected, JSON.stringify([meeting, context]));
    // It never loses the button that starts it.
    if (expected) assert.equal(resolveTranscriptionRetryAvailability(meeting, { ...settings('qwen3-asr'), ...context }).engine, 'qwen3-asr');
  }
});

test('saved Qwen3-ASR terms stay with Qwen3-ASR, and leaving them out for Parakeet is said', () => {
  const saved = recording({ engine: 'qwen3-asr', modelId: LARGE, language: 'fr', contextTerms: 'metformin', device: 'cpu' });
  const toParakeet = resolveTranscriptionRetryAvailability(saved, { ...settings('parakeet'), ...CONTEXTS.parakeet.ready });
  assert.deepEqual(toParakeet.selection, { engine: 'parakeet' });
  for (const describe of [describeRetryEngine, describeRetryUse]) {
    assert.equal(describe(toParakeet), 'Uses Parakeet v3. Custom vocabulary saved with this recording won’t be used.');
  }

  // The saved model is gone and the other one is ready: the terms and the device of the recording go along.
  const models = (...ids) => ({ qwenStatus: { status: 'ready', supported: true, device: 'cpu', models: ids.map((id) => ({ id, status: 'ready', ready: true })) } });
  const otherModel = resolveTranscriptionRetryAvailability(saved, { ...settings('qwen3-asr', { qwen3Asr: { modelId: SMALL, contextTerms: 'other' } }), ...models(SMALL) });
  assert.deepEqual(otherModel.selection, { engine: 'qwen3-asr', modelId: SMALL, contextTerms: 'metformin', device: 'cpu' });
  assert.equal(describeRetryEngine(otherModel), 'Uses Qwen3-ASR 0.6B.');
});

test('the Qwen3-ASR model chosen in Settings comes first when it is ready, except for a finished recording', () => {
  const STATES = { ready: { status: 'ready', ready: true }, repair: { status: 'repair-required', needsRepair: true }, setup: { status: 'not-installed' } };
  const request = { engine: 'qwen3-asr', modelId: SMALL, language: 'fa', contextTerms: 'metformin', device: 'cpu' };
  for (const [savedState, savedModel] of Object.entries(STATES)) {
    for (const [chosenState, chosenModel] of Object.entries(STATES)) {
      for (const transcriptionStatus of ['failed', 'pending', 'completed']) {
        const label = JSON.stringify({ savedState, chosenState, transcriptionStatus });
        const retry = resolveTranscriptionRetryAvailability(recording(request, { transcriptionStatus }), {
          ...settings('qwen3-asr', { qwen3Asr: { modelId: LARGE, contextTerms: 'other', device: 'cuda' } }),
          qwenStatus: { status: 'ready', supported: true, device: 'cpu', models: [{ id: SMALL, ...savedModel }, { id: LARGE, ...chosenModel }] },
        });
        const isChosenFirst = transcriptionStatus !== 'completed';
        const usesChosen = isChosenFirst
          ? chosenState === 'ready' || savedState !== 'ready'
          : savedState !== 'ready' && chosenState === 'ready';
        assert.equal(retry.available, true, label);
        assert.deepEqual(retry.selection, usesChosen ? { engine: 'qwen3-asr', modelId: LARGE, contextTerms: 'metformin', device: 'cpu' } : null, label);
        assert.equal(describeRetryEngine(retry), usesChosen ? 'Uses Qwen3-ASR 1.7B.' : '', label);
      }
    }
  }
});

test('a finished recording is transcribed again with the engine of its transcript while that one is ready', () => {
  const done = recording({ engine: 'parakeet', language: 'en' }, { transcriptionStatus: 'completed' });
  const resolve = (parakeet, qwen) => resolveTranscriptionRetryAvailability(done, { ...settings('qwen3-asr'), ...CONTEXTS.parakeet[parakeet], ...CONTEXTS['qwen3-asr'][qwen] });
  assert.equal(resolve('ready', 'ready').selection, null);
  assert.equal(resolve('setup', 'ready').engine, 'qwen3-asr');
  assert.equal(resolve('checking', 'ready').needsCheck, true);
  // With nothing usable saved it is Parakeet, which detects the language itself.
  const old = recording({ engine: 'whisper', language: 'en' }, { transcriptionStatus: 'completed' });
  const both = { ...settings('qwen3-asr'), ...CONTEXTS.parakeet.ready, ...CONTEXTS['qwen3-asr'].ready };
  assert.equal(describeRetryEngine(resolveTranscriptionRetryAvailability(old, both)), 'Uses Parakeet v3.');
  assert.equal(describeRetryEngine(resolveTranscriptionRetryAvailability(old, { ...both, ...CONTEXTS.parakeet.repair })), 'Uses Qwen3-ASR 0.6B in English.');
});

test('a build without Qwen3-ASR, and a call without any status, keep the rule from before', () => {
  const store = { qwenStatus: { status: 'unsupported', supported: false, models: [] } };
  for (const context of [{}, { ...settings('qwen3-asr'), ...store, ...CONTEXTS.parakeet.setup }, { ...settings('parakeet'), ...store }]) {
    for (const [meeting, available] of [
      [recording(null), true],
      [recording(null, { language: 'xx' }), false],
      [recording({ engine: 'whisper', language: 'fr' }), true],
      [recording({ engine: 'parakeet', language: 'auto' }, { language: 'ko' }), true],
    ]) {
      const retry = resolveTranscriptionRetryAvailability(meeting, context);
      const needsCheck = !available && retry.uncheckedEngines.length > 0;
      assert.deepEqual([retry.available, retry.engine, retry.selection, retry.needsCheck], [available, 'parakeet', null, needsCheck], JSON.stringify([meeting, context]));
      assert.doesNotMatch(retry.reason, /Qwen3-ASR/);
    }
  }
  const nothing = resolveTranscriptionRetryAvailability(null);
  assert.deepEqual([nothing.available, nothing.needsCheck], [false, false]);
});

test('Parakeet states: only ready counts, and a status of another device is not an answer', () => {
  for (const [input, expected, adapterId] of [
    [{}, 'checking'],
    [{ parakeetStatus: { status: 'checking' } }, 'checking'],
    [{ parakeetStatus: { status: 'unknown' } }, 'unknown'],
    [{ parakeetStatus: { status: 'not-installed' } }, 'setup'],
    [{ parakeetStatus: { status: 'downloading' } }, 'setup'],
    [{ parakeetStatus: { status: 'ready' } }, 'ready'],
    [{ parakeetStatus: { status: 'repair-required', installed: true } }, 'repair'],
    [{ parakeetStatus: { status: 'device-unavailable', installed: true } }, 'device-unavailable'],
    [{ parakeetStatus: { status: 'unsupported' } }, 'unsupported'],
    [{ parakeetStatus: null, parakeetOperation: 'install' }, 'setting-up'],
    [{ parakeetStatus: { status: 'ready' }, parakeetOperation: 'repair' }, 'setting-up'],
    [{ parakeetStatus: { status: 'ready' }, parakeetOperation: 'remove' }, 'setup'],
    [{ parakeetStatus: { status: 'ready' }, parakeetOperation: 'validate' }, 'ready'],
    [{ parakeetStatus: { status: 'ready', adapterId: 'a' } }, 'ready', 'a'],
    [{ parakeetStatus: { status: 'ready', adapterId: 'a' } }, 'unknown', 'b'],
  ]) {
    assert.equal(getParakeetEngineState(input, adapterId), expected, JSON.stringify([input, adapterId]));
  }
});

test('a waiting recording counts as transcribable while the resume at start-up or a Retry can take it', () => {
  const check = (meeting, chosen, parakeet, qwen) => canStillBeTranscribed(meeting, resolveTranscriptionRetryAvailability(meeting, {
    ...settings(chosen), ...CONTEXTS.parakeet[parakeet], ...CONTEXTS['qwen3-asr'][qwen],
  }));
  const pending = (language) => recording(null, { transcriptionStatus: 'pending', language });
  assert.equal(check(pending('xx'), 'parakeet', 'ready', 'setup'), false);
  assert.equal(check(pending('zh'), 'parakeet', 'ready', 'setup'), true);
  assert.equal(check(pending('zh'), 'qwen3-asr', 'setup', 'ready'), true);
  assert.equal(check(pending('bg'), 'qwen3-asr', 'setup', 'ready'), true);
  assert.equal(check(recording(null, { language: 'xx' }), 'qwen3-asr', 'setup', 'ready'), false);
});

test('a recording made for TinyASR is transcribed again with it, whatever the engine cards choose', () => {
  const meeting = { id: 'm1', transcriptionStatus: 'failed', language: 'el', transcriptionRequest: { engine: 'tinyasr', modelId: 'tinyasr-el', language: 'el' } };
  const context = {
    ...CONTEXTS.parakeet.ready, ...CONTEXTS['qwen3-asr'].ready, preferences: { activeEngine: 'parakeet' },
    tinyAsrStatus: { status: 'ready', supported: true, models: [{ id: 'tinyasr-el', ready: true }] },
  };
  const retry = resolveTranscriptionRetryAvailability(meeting, context);
  assert.deepEqual([retry.available, retry.engine, retry.selection, retry.needsCheck, describeRetryUse(retry)], [true, 'tinyasr', null, false, 'Uses TinyASR.']);
  const waiting = { ...meeting, transcriptionStatus: 'pending' };
  assert.equal(waitsForTranscribe(waiting, { ...CONTEXTS.parakeet.setup, ...CONTEXTS['qwen3-asr'].ready }), false);
  assert.equal(canStillBeTranscribed(waiting, null), true);
});

// --- Choices of languages ---

const TINY = (states = {}) => ({
  tinyAsrStatus: {
    status: Object.values(states).includes('ready') ? 'ready' : 'not-installed', supported: true,
    models: ['tinyasr-fa', 'tinyasr-pl-cs-sk', 'tinyasr-el'].map((id) => ({ id, ready: states[id] === 'ready', needsRepair: states[id] === 'repair' })),
  },
});
const chosen = (recordingLanguages, languageModels = {}, more = {}) => ({
  ...CONTEXTS.parakeet.ready, ...CONTEXTS['qwen3-asr'].ready, ...TINY(),
  preferences: { activeEngine: 'parakeet', recordingLanguages, usualLanguage: recordingLanguages[0], languageModels, qwen3Asr: { modelId: SMALL }, ...more },
});

test('without a saved engine a Retry takes the model of the recording’s language, and no other one that is ready', () => {
  const ask = (meeting, context) => {
    const { available, engine, modelId, state, selection } = resolveTranscriptionRetryAvailability(meeting, context);
    return [available, engine, modelId, state, selection];
  };
  assert.deepEqual(ask(recording(null, { language: 'fa' }), chosen(['fa'])),
    [true, 'tinyasr', 'tinyasr-fa', 'setup', { engine: 'tinyasr', modelId: 'tinyasr-fa', language: 'fa' }]);
  assert.deepEqual(ask(recording(null, { language: 'cs' }), chosen(['cs'])).slice(1, 4), ['tinyasr', 'tinyasr-pl-cs-sk', 'setup'], 'Parakeet is ready and has it, and is not used in silence');
  assert.deepEqual(ask(recording(null, { language: 'cs' }), chosen(['cs'], { cs: 'parakeet-tdt-0.6b-v3' })).slice(1, 2), ['parakeet']);
  assert.deepEqual(ask(recording(null, { language: 'fa' }), chosen(['fa'], { fa: SMALL })).slice(1, 4), ['qwen3-asr', SMALL, 'ready']);
  // Nothing is known about the language, so it is the start choice.
  assert.deepEqual(ask(recording(null, { language: 'auto' }), chosen(['fa', 'en']))[4], { engine: 'tinyasr', modelId: 'tinyasr-fa', language: 'fa' });
  assert.deepEqual(ask(recording(null, { language: 'auto' }), chosen(['zh', 'en']))[4], { engine: 'qwen3-asr', modelId: SMALL, language: 'zh' });
  assert.deepEqual(ask(recording(null, { language: 'auto' }), chosen(['en', 'de']))[4], { engine: 'parakeet' });
  assert.equal(ask(recording(null, { language: 'auto' }), chosen(['zh', 'fa'], {}, { transcriptionLanguage: 'fa' }))[4].language, 'fa', 'the start that Settings has');
  const store = resolveTranscriptionRetryAvailability(recording(null, { language: 'fil' }), { ...chosen(['en']), isStoreBuild: true });
  assert.deepEqual([store.available, store.reason], [false, 'This version of AvaNevis can’t transcribe Filipino.']);
});

test('a missing TinyASR model is named with what it needs', () => {
  const say = (state) => describeRetryUse(resolveTranscriptionRetryAvailability(recording(null, { language: 'fa' }), { ...chosen(['fa']), ...TINY({ 'tinyasr-fa': state }) }));
  assert.equal(say('setup'), 'Download speech files to transcribe this recording.');
  assert.equal(say('repair'), 'Repair the speech files to transcribe this recording.');
  assert.equal(say('ready'), 'Uses TinyASR in Persian.');
  const waiting = resolveTranscriptionRetryAvailability(recording(null, { language: 'fa' }), { ...chosen(['fa']), tinyAsrOperations: new Map([['tinyasr-fa', 'install']]) });
  assert.deepEqual([waiting.state, describeRetryUse(waiting)], ['setting-up', 'Speech files are still being set up.']);
});

test('a saved engine stays for a language that nobody chose, and for one without a start with Auto-detect', () => {
  const qwen = (language) => recording({ engine: 'qwen3-asr', modelId: SMALL, language });
  const engineOf = (meeting, context) => { const { engine, selection } = resolveTranscriptionRetryAvailability(meeting, context); return [engine, selection]; };
  const ready = TINY({ 'tinyasr-fa': 'ready' });
  assert.deepEqual(engineOf(qwen('fa'), { ...chosen(['en']), ...ready }), ['qwen3-asr', null]);
  assert.deepEqual(engineOf(qwen('auto'), { ...chosen(['fa']), ...ready }), ['qwen3-asr', null]);
  assert.deepEqual(engineOf(qwen('fa'), chosen(['fa'])), ['qwen3-asr', null], 'the chosen model is not there');
  assert.equal(engineOf(qwen('fa'), { ...chosen(['fa']), ...ready })[0], 'tinyasr', 'Settings has another model for Persian, and it is ready');
  const tiny = recording({ engine: 'tinyasr', modelId: 'tinyasr-el', language: 'el' });
  assert.deepEqual(engineOf(tiny, { ...chosen(['en']), ...TINY({ 'tinyasr-el': 'ready' }) }), ['tinyasr', null]);
});

test('a saved engine that is gone from the device says what it needs, where nothing else can take the recording', () => {
  const gone = { ...chosen(['fa']), ...TINY({ 'tinyasr-fa': 'ready' }), qwenStatus: { status: 'not-installed', supported: true, models: [{ id: LARGE }] } };
  for (const language of ['auto', 'ar']) {
    const say = (context) => describeRetryUse(resolveTranscriptionRetryAvailability(recording({ engine: 'qwen3-asr', modelId: LARGE, language }, { language }), context));
    assert.equal(say(gone), 'Uses Qwen3-ASR 1.7B. Set it up in Settings > Transcription first.', language);
    assert.equal(say({ ...gone, qwenStatus: { status: 'ready', supported: true, models: [{ id: LARGE, ready: true, installed: true }] } }), 'Uses Qwen3-ASR 1.7B.', language);
  }
});

test('a waiting recording waits for the user when Parakeet has no such language, or when only another engine is installed', () => {
  const waiting = (language, request = null) => recording(request, { transcriptionStatus: 'pending', language });
  assert.equal(waitsForTranscribe(waiting('fa'), chosen(['fa'])), true);
  assert.equal(waitsForTranscribe(waiting('xx'), chosen(['fa'])), false, 'main refuses a code that nothing has');
  const onlyTiny = { ...CONTEXTS.parakeet.setup, ...CONTEXTS['qwen3-asr'].setup, ...TINY({ 'tinyasr-fa': 'ready' }) };
  assert.equal(waitsForTranscribe(waiting('fr'), onlyTiny), true);
  assert.equal(waitsForTranscribe(waiting('fr'), { ...onlyTiny, ...TINY() }), false);
  assert.equal(waitsForTranscribe(waiting('fr', { engine: 'parakeet', language: 'fr' }), onlyTiny), false);
});

test('a Retry takes the language that was detected before the start choice, and never forces the usual one on it', () => {
  const ask = (meeting, languages = ['fa', 'en'], models) => {
    const { engine, language, selection } = resolveTranscriptionRetryAvailability(meeting, { ...chosen(languages, models), ...TINY({ 'tinyasr-fa': 'ready' }) });
    return [engine, language, selection];
  };
  const heard = (detectedLanguage, extra) => recording(null, { language: 'auto', detectedLanguage, languageSource: 'parakeet-v3-auto', ...extra });
  assert.deepEqual(ask(heard('en')), ['parakeet', 'auto', { engine: 'parakeet' }]);
  assert.deepEqual(ask(heard('en'), ['fa', 'en'], { en: SMALL }), ['qwen3-asr', 'en', { engine: 'qwen3-asr', modelId: SMALL, language: 'en' }]);
  assert.equal(ask(heard('de'))[0], 'parakeet', 'a language that is not among the chosen ones');
  assert.equal(ask(heard('en', { language: 'fa' }))[1], 'fa', 'the saved language comes first');
  for (const nothing of [heard('unknown'), heard('auto'), heard(undefined), heard('en', { model: 'unknown' })]) {
    assert.equal(ask(nothing)[1], 'fa', 'only then the start choice');
  }
});

test('new subtitle timings come from what made the transcript, in its language', () => {
  const ask = (meeting) => {
    const { engine, selection } = resolveTranscriptionRetryAvailability(meeting, { ...chosen(['fa', 'en']), ...TINY({ 'tinyasr-fa': 'ready', 'tinyasr-el': 'ready' }) });
    return [engine, selection];
  };
  const finished = (transcriptionResult, extra) => recording(null, { transcriptionStatus: 'completed', language: 'auto', transcriptionResult, ...extra });
  assert.deepEqual(ask(finished({ engine: 'parakeet' })), ['parakeet', { engine: 'parakeet' }]);
  assert.deepEqual(ask(finished({ engine: 'qwen3-asr', modelId: SMALL, language: 'fa' })), ['qwen3-asr', { engine: 'qwen3-asr', modelId: SMALL, language: 'fa' }]);
  assert.deepEqual(ask(finished({ engine: 'tinyasr', modelId: 'tinyasr-el', language: 'el' })), ['tinyasr', { engine: 'tinyasr', modelId: 'tinyasr-el', language: 'el' }]);
  assert.deepEqual(ask(finished({ engine: 'whisper' }, { detectedLanguage: 'en' })), ['parakeet', { engine: 'parakeet' }]);
  const saved = recording({ engine: 'qwen3-asr', modelId: SMALL, language: 'fa' }, { transcriptionStatus: 'completed' });
  assert.deepEqual(ask(saved), ['qwen3-asr', null], 'a saved request is used as it is');
});
