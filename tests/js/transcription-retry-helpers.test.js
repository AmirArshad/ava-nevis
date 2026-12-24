'use strict';

/** Which engine a Retry uses: what is saved with the recording, against what is chosen in Settings and ready. */

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  canStillBeTranscribed, describeRetryEngine, getParakeetEngineState, isUnsupportedLanguageCode,
  resolveTranscriptionRetryAvailability,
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
            const [expected, check] = savedEngine === chosenEngine
              ? ['saved']
              : TWO_ENGINES[GROUPS[states[chosenEngine]]][GROUPS[states[savedEngine]]];
            const engine = expected === 'chosen' ? chosenEngine : savedEngine;
            assert.equal(retry.available, true, label);
            assert.equal(retry.engine, engine, label);
            assert.equal(retry.engineChanged, expected === 'chosen', label);
            assert.equal(retry.needsCheck, check === 'check', label);
            assert.equal(retry.state, states[chosenEngine] === 'checking' ? 'checking' : states[engine], label);
            assert.equal(retry.engineLabel, engine === 'parakeet' ? 'Parakeet v3' : 'Qwen3-ASR 0.6B', label);
            // The language in Settings (fr) never goes along: main adds the one of the recording.
            const selection = chosenEngine === 'parakeet' ? { engine: 'parakeet' } : { engine: 'qwen3-asr', modelId: SMALL };
            assert.deepEqual(retry.selection, expected === 'chosen' ? selection : null, label);
            assert.equal(describeRetryEngine(retry), expected === 'chosen' ? `Uses ${retry.engineLabel}.` : '', label);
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

test('a language that the ready engine cannot transcribe gives its reason and never becomes Auto-detect', () => {
  const both = (chosen, parakeet, qwen) => ({ ...settings(chosen), ...CONTEXTS.parakeet[parakeet], ...CONTEXTS['qwen3-asr'][qwen] });
  for (const [meeting, context, expected] of [
    // Persian: only Qwen3-ASR. Bulgarian: only Parakeet v3.
    [recording(null, { language: 'fa' }), both('qwen3-asr', 'setup', 'ready'), 'qwen3-asr'],
    [recording(null, { language: 'fa' }), both('parakeet', 'ready', 'ready'), /^Parakeet v3 can't transcribe Persian/],
    [recording(null, { language: 'bg' }), both('qwen3-asr', 'setup', 'ready'), /^Qwen3-ASR can't transcribe Bulgarian, the language saved with this recording\./],
    [recording(null, { language: 'bg' }), both('qwen3-asr', 'ready', 'ready'), 'parakeet'],
    [recording({ engine: 'whisper', language: 'zh' }), both('qwen3-asr', 'ready', 'ready'), 'qwen3-asr'],
    [recording({ engine: 'whisper', language: 'zh' }), both('parakeet', 'ready', 'ready'), /^Parakeet v3 can't transcribe Chinese/],
    [recording({ engine: 'qwen3-asr', modelId: SMALL, language: 'fa' }), both('parakeet', 'ready', 'ready'), 'qwen3-asr'],
    [recording({ engine: 'qwen3-asr', modelId: SMALL, language: 'fa' }), both('parakeet', 'ready', 'setup'), /^Parakeet v3 can't transcribe Persian/],
    [recording({ engine: 'parakeet', language: 'bg' }), both('qwen3-asr', 'setup', 'ready'), /^Qwen3-ASR can't transcribe Bulgarian/],
    [recording({ engine: 'parakeet', language: 'auto' }), both('qwen3-asr', 'setup', 'ready'), 'qwen3-asr'],
  ]) {
    const retry = resolveTranscriptionRetryAvailability(meeting, context);
    const label = JSON.stringify([meeting, expected.toString()]);
    assert.equal(retry.available, typeof expected === 'string', label);
    if (typeof expected === 'string') {
      assert.equal(retry.engine, expected, label);
      assert.equal('language' in (retry.selection || {}), false, label);
    } else {
      assert.match(retry.reason, expected, label);
      assert.equal(isUnsupportedLanguageCode(retry.code), true, label);
      assert.equal(retry.selection, null, label);
    }
  }
});

test('a request saved for the GPU never goes to a chosen engine that runs on the CPU', () => {
  const qwenOn = (device) => ({ qwenStatus: { ...CONTEXTS['qwen3-asr'].ready.qwenStatus, device } });
  const gpu = recording({ engine: 'parakeet', language: 'en', adapterId: 'parakeet-onnx-linux-cuda-v1' });
  const cpu = recording({ engine: 'parakeet', language: 'en', adapterId: 'parakeet-onnx-linux-cpu-v1' });
  const none = { parakeetStatus: { status: 'not-installed' } };
  const resolve = (meeting, context) => resolveTranscriptionRetryAvailability(meeting, { ...settings('qwen3-asr'), ...none, ...context });
  assert.equal(resolve(gpu, qwenOn('cuda')).engine, 'qwen3-asr');
  assert.equal(resolve(cpu, qwenOn('cpu')).engine, 'qwen3-asr');
  const refused = resolve(gpu, qwenOn('cpu'));
  assert.deepEqual([refused.available, refused.code, refused.selection], [false, 'TRANSCRIPTION_GPU_REQUIRED', null]);
  assert.match(refused.reason, /saved to run on the GPU, and Qwen3-ASR 0\.6B would run on the CPU/);
  assert.equal(isUnsupportedLanguageCode(refused.code), false);
  // The saved engine still takes it.
  const kept = resolve(gpu, { ...qwenOn('cpu'), parakeetStatus: { status: 'ready', adapterId: 'parakeet-onnx-linux-cuda-v1' } });
  assert.deepEqual([kept.available, kept.engine, kept.selection], [true, 'parakeet', null]);
  // The other direction: the device of the chosen Parakeet comes from Settings, or from its status.
  const qwenGpu = recording({ engine: 'qwen3-asr', modelId: SMALL, language: 'en', device: 'cuda' });
  for (const [parakeet, parakeetStatus, available] of [
    [{ adapterId: 'parakeet-onnx-win-cpu-v1' }, { status: 'ready' }, false],
    [{ adapterId: 'parakeet-onnx-win-cuda-v1', device: 'cuda' }, { status: 'ready' }, true],
    [undefined, { status: 'ready', device: 'cpu' }, false],
    [undefined, { status: 'ready', device: 'cuda' }, true],
  ]) {
    const retry = resolveTranscriptionRetryAvailability(qwenGpu, { ...settings('parakeet', { parakeet }), parakeetStatus, ...CONTEXTS['qwen3-asr'].setup });
    assert.equal(retry.available, available, JSON.stringify([parakeet, parakeetStatus]));
  }
});

test('saved Qwen3-ASR terms stay with Qwen3-ASR, and leaving them out for Parakeet is said', () => {
  const saved = recording({ engine: 'qwen3-asr', modelId: LARGE, language: 'fr', contextTerms: 'metformin', device: 'cpu' });
  const toParakeet = resolveTranscriptionRetryAvailability(saved, { ...settings('parakeet'), ...CONTEXTS.parakeet.ready });
  assert.deepEqual(toParakeet.selection, { engine: 'parakeet' });
  assert.equal(describeRetryEngine(toParakeet), 'Uses Parakeet v3. The custom vocabulary saved with this recording is not used.');

  // The saved model is gone and the other one is ready: the terms and the device of the recording go along.
  const models = (...ids) => ({ qwenStatus: { status: 'ready', supported: true, device: 'cpu', models: ids.map((id) => ({ id, status: 'ready', ready: true })) } });
  const otherModel = resolveTranscriptionRetryAvailability(saved, { ...settings('qwen3-asr', { qwen3Asr: { modelId: SMALL, contextTerms: 'other' } }), ...models(SMALL) });
  assert.deepEqual(otherModel.selection, { engine: 'qwen3-asr', modelId: SMALL, contextTerms: 'metformin', device: 'cpu' });
  assert.equal(describeRetryEngine(otherModel), 'Uses Qwen3-ASR 0.6B.');
  const sameModel = resolveTranscriptionRetryAvailability(saved, { ...settings('qwen3-asr'), ...models(SMALL, LARGE) });
  assert.deepEqual([sameModel.selection, sameModel.engineLabel], [null, 'Qwen3-ASR 1.7B']);
});

test('a finished recording is transcribed again with the engine of its transcript while that one is ready', () => {
  const done = recording({ engine: 'parakeet', language: 'en' }, { transcriptionStatus: 'completed' });
  const resolve = (parakeet, qwen) => resolveTranscriptionRetryAvailability(done, { ...settings('qwen3-asr'), ...CONTEXTS.parakeet[parakeet], ...CONTEXTS['qwen3-asr'][qwen] });
  assert.equal(resolve('ready', 'ready').selection, null);
  assert.equal(resolve('setup', 'ready').engine, 'qwen3-asr');
  assert.equal(resolve('checking', 'ready').needsCheck, true);
});

test('a build without Qwen3-ASR, and a call without any status, keep the rule from before', () => {
  const store = { qwenStatus: { status: 'unsupported', supported: false, models: [] } };
  for (const context of [{}, { ...settings('qwen3-asr'), ...store, ...CONTEXTS.parakeet.setup }, { ...settings('parakeet'), ...store }]) {
    for (const [meeting, available] of [
      [recording(null), true],
      [recording(null, { language: 'zh' }), false],
      [recording({ engine: 'whisper', language: 'fr' }), true],
      [recording({ engine: 'parakeet', language: 'auto' }, { language: 'ko' }), true],
    ]) {
      const retry = resolveTranscriptionRetryAvailability(meeting, context);
      assert.deepEqual([retry.available, retry.engine, retry.selection, retry.needsCheck], [available, 'parakeet', null, false], JSON.stringify([meeting, context]));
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
  assert.equal(check(pending('zh'), 'parakeet', 'ready', 'setup'), false);
  assert.equal(check(pending('zh'), 'qwen3-asr', 'setup', 'ready'), true);
  assert.equal(check(pending('bg'), 'qwen3-asr', 'setup', 'ready'), true);
  assert.equal(check(recording(null, { language: 'bg' }), 'qwen3-asr', 'setup', 'ready'), false);
});
