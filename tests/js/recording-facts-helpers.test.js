'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { buildRecordingFacts, buildSummaryFacts } = require('../../src/renderer/recording-facts-helpers');

const REVISION = '0123456789abcdef0123456789abcdef01234567';
const meeting = (values = {}) => ({
  id: 'm1', date: new Date(2026, 11, 14, 15, 15).toISOString(), duration: '62:03', language: 'en', transcript: 'Hello.', ...values,
});
const rows = (facts) => Object.fromEntries(facts.engine.rows.map((row) => [row.label, row.value]));
const facts = (values, options = { hasTranscript: true }) => buildRecordingFacts(meeting(values), options);

test('the row shows the date with its year, the length with hours, and the language', () => {
  const row = facts().items;
  assert.deepEqual(row.map((item) => [item.kind, item.text]), [['date', '14 Dec 2026, 15:15'], ['length', '1:02:03'], ['language', 'English']]);
});

test('a language nobody identified says so, and a missing date or length leaves no gap', () => {
  for (const language of ['auto', 'und', '', undefined]) {
    assert.deepEqual(facts({ date: 'x', duration: '', language }).items.map((item) => item.text), ['Language not recorded']);
  }
});

test('a Parakeet result opens to its engine, model, revision and processor', () => {
  const view = facts({ transcriptionResult: { engine: 'parakeet', modelId: 'parakeet-tdt-0.6b-v3', artifactRevision: REVISION, device: 'cpu' } });
  assert.equal(view.engine.text, 'Parakeet v3');
  assert.deepEqual(view.engine.rows, [
    { label: 'Engine', value: 'Parakeet v3' }, { label: 'Model', value: 'parakeet-tdt-0.6b-v3', code: 'parakeet-tdt-0.6b-v3' },
    { label: 'Revision', value: REVISION, code: REVISION }, { label: 'Processor used', value: 'CPU' },
  ]);
});

test('a fact that is not recorded is marked, and is no identifier', () => {
  assert.deepEqual(facts({ transcriptionResult: { engine: 'parakeet' } }).engine.rows, [
    { label: 'Engine', value: 'Parakeet' },
    ...['Model', 'Revision', 'Processor used'].map((label) => ({ label, value: 'Not recorded', isMissing: true })),
  ]);
});

const ATTEMPT = '11111111-1111-4111-8111-111111111111';
const more = (transcriptionResult, transcriptionRequest) => facts({
  transcriptionResult: { attemptId: ATTEMPT, ...transcriptionResult },
  transcriptionRequest: transcriptionRequest && { attemptId: ATTEMPT, ...transcriptionRequest },
}).engine.more;

test('a Parakeet record gives the languages, the precision and the engine build, and no processor that was asked for', () => {
  const adapterId = 'parakeet-onnx-cpu';
  assert.deepEqual(more(
    { engine: 'parakeet', device: 'cpu', computeType: 'int8', detectedLanguage: 'de', languageSource: 'parakeet-v3-auto', adapterId, runtimeId: 'other', runtimeLockId: 'f'.repeat(64), boundaryPolicy: 'parakeet-boundaries-v1', transcriptHash: 'sha256:0' },
    { engine: 'parakeet', language: 'auto', adapterId },
  ), [
    { label: 'Language asked for', value: 'Auto-detect' },
    { label: 'Detected language', value: 'German' },
    { label: 'Model precision', value: '8-bit integer (int8)', code: 'int8' },
    { label: 'Engine build', value: adapterId, code: adapterId },
  ]);
});

test('a Qwen3-ASR record also gives the processor that was asked for and the words of the person', () => {
  const runtimeId = 'crispasr-windows-cuda';
  assert.deepEqual(more(
    { engine: 'qwen3-asr', variant: '0.6b', device: 'cpu', computeType: 'q8_0', languageSource: 'qwen3-asr-requested', runtimeId, adapterId: 'other' },
    { engine: 'qwen3-asr', language: 'fa', device: 'cuda', contextTerms: ' Nadia Rahimi, <b>Kestrel</b> ', runtimeId },
  ), [
    { label: 'Language asked for', value: 'Persian' },
    { label: 'Processor asked for', value: 'NVIDIA GPU (CUDA)' },
    { label: 'Model precision', value: 'q8_0', code: 'q8_0' },
    { label: 'Engine build', value: runtimeId, code: runtimeId },
    { label: 'Custom vocabulary', value: 'Nadia Rahimi, <b>Kestrel</b>', isTyped: true },
  ]);
});

test('typed words are shown only for the Qwen3-ASR run that was asked to use them', () => {
  const [result, request] = [{ engine: 'qwen3-asr' }, { engine: 'qwen3-asr', contextTerms: 'Kestrel' }];
  assert.deepEqual(more(result, request).map((row) => row.value), ['Kestrel']);
  for (const records of [
    [{ engine: 'parakeet' }, request],
    [result, { ...request, attemptId: '22222222-2222-4222-8222-222222222222' }],
    [{ ...result, attemptId: undefined }, { ...request, attemptId: undefined }],
    [result, { ...request, contextTerms: ' \n ' }], [result, { engine: 'qwen3-asr' }], [result],
  ]) assert.deepEqual(more(...records), []);
});

test('what was asked for comes only from the request of the same attempt', () => {
  const result = { engine: 'qwen3-asr', device: 'cuda', computeType: 'float16' };
  const request = { engine: 'qwen3-asr', language: 'en', device: 'cuda' };
  const labels = (...records) => more(...records).map((row) => row.label);
  assert.deepEqual(labels(result, request), ['Language asked for', 'Processor asked for', 'Model precision']);
  assert.deepEqual(labels(result, { ...request, attemptId: '22222222-2222-4222-8222-222222222222' }), ['Model precision']);
  assert.deepEqual(labels({ ...result, attemptId: undefined }, { ...request, attemptId: undefined }), ['Model precision'], 'two missing attempts are not the same one');
  assert.deepEqual(labels(result), ['Model precision']);
  assert.deepEqual(labels(result, { ...request, device: undefined }), ['Language asked for', 'Model precision'], 'an older request names no processor');
});

test('Apple Silicon has one name, also where the request calls it "metal"', () => {
  for (const device of ['metal', 'mps']) {
    assert.deepEqual(more({ engine: 'qwen3-asr' }, { engine: 'qwen3-asr', device }), [{ label: 'Processor asked for', value: 'Apple Silicon (Metal)' }]);
  }
});

test('a precision or a language without a name is shown as it is stored', () => {
  for (const [computeType, value] of [
    ['float16', '16-bit float (float16)'], ['float32', '32-bit float (float32)'], ['bfloat16', 'bfloat16'], ['q4_k', 'q4_k'], ['constructor', 'constructor'],
  ]) {
    assert.deepEqual(more({ engine: 'parakeet', computeType }), [{ label: 'Model precision', value, code: computeType }]);
  }
  assert.deepEqual(more({ engine: 'parakeet', detectedLanguage: 'qqq' }, { language: 'qqq' }).map((row) => row.value), ['qqq', 'qqq']);
});

test('an engine without a name here gives no engine build', () => {
  for (const engine of ['whisper', 'apple-speech', 'constructor']) {
    assert.deepEqual(more({ engine, adapterId: 'a', runtimeId: 'b' }), []);
  }
});

test('an old recording has nothing more to show', () => {
  for (const transcriptionResult of [undefined, { engine: 'unknown', artifactRevision: null }]) {
    assert.deepEqual(facts({ transcriptionResult, transcriptionRequest: { language: 'en', attemptId: ATTEMPT } }).engine.more, []);
  }
});

test('each stored engine and processor has its name', () => {
  for (const [result, engine, model, processor] of [
    [{ engine: 'parakeet', modelId: 'parakeet-tdt-0.6b-v2', device: 'cuda' }, 'Parakeet v2', 'parakeet-tdt-0.6b-v2', 'NVIDIA GPU (CUDA)'],
    [{ engine: 'qwen3-asr', modelId: 'qwen3-asr-0.6b', device: 'mps' }, 'Qwen3-ASR 0.6B', 'qwen3-asr-0.6b', 'Apple Silicon (Metal)'],
    [{ engine: 'qwen3-asr', modelId: 'qwen3-asr-1.7b', device: 'cpu' }, 'Qwen3-ASR 1.7B', 'qwen3-asr-1.7b', 'CPU'],
    [{ engine: 'whisper', modelSize: 'small', device: 'cuda' }, 'Whisper', 'small', 'NVIDIA GPU (CUDA)'],
    // A name without a label here is shown as it is stored. It is not taken for a known one.
    [{ engine: 'apple-speech', modelId: 'dictation', device: 'ane' }, 'apple-speech', 'dictation', 'ane'],
    [{ engine: 'constructor', modelId: 'toString', device: 'valueOf' }, 'constructor', 'toString', 'valueOf'],
    [{ engine: 'parakeet' }, 'Parakeet', 'Not recorded', 'Not recorded'],
  ]) {
    assert.deepEqual(rows(facts({ transcriptionResult: { artifactRevision: null, ...result } })),
      { Engine: engine, Model: model, Revision: 'Not recorded', 'Processor used': processor });
  }
});

test('an old recording says what is not recorded, and takes the engine from the header of its own transcript', () => {
  for (const transcriptionResult of [undefined, null, { engine: 'unknown', artifactRevision: null }]) {
    const old = facts({ transcriptionResult });
    assert.equal(old.engine.text, 'Engine not recorded');
    assert.deepEqual(Object.values(rows(old)), Array(4).fill('Not recorded'));

    const named = facts({
      transcriptionResult,
      transcript: '# Meeting Transcription\n\n**File:** a.wav\n**Date:** x\n**Duration:** x\n**Language:** English\n**Transcribed with:** Lightning-Whisper-MLX (Apple Silicon)\n\n---\n\n## Transcript\n\nHi.',
    });
    assert.equal(named.engine.text, 'Lightning-Whisper-MLX (Apple Silicon)');
    assert.deepEqual(Object.values(rows(named)), ['Lightning-Whisper-MLX (Apple Silicon)', 'Not recorded', 'Not recorded', 'Not recorded']);
  }
});

test('a recording that was never transcribed has no engine', () => {
  for (const values of [{}, { transcriptionResult: { engine: 'unknown' } }, { transcriptionRequest: { engine: 'parakeet' } }]) {
    assert.equal(facts({ transcript: '', ...values }, { hasTranscript: false }).engine, null);
  }
  assert.equal(facts({ transcriptionResult: { engine: 'parakeet' } }, { hasTranscript: false }).engine.text, 'Parakeet', 'the list knows the result before the text is loaded');
});

test('the facts of a summary: model, tag, format, profile, language and time, each only when it is stored', () => {
  const nameModel = (id) => ({ gemma: 'Gemma 4 E4B' }[id] || id);
  const made = { modelId: 'gemma', model: 'Gemma 4 E4B', markdownPath: 'a.md', tag: 'call', template: 'other', modelProfile: 'action-items', language: 'nl', generatedAt: '2026-12-18T11:02:33' };
  const view = (summary, options = { nameModel }) => {
    const built = buildSummaryFacts({ ai: { summary } }, options);
    return built && [built.text, ...built.rows.map((row) => `${row.label}: ${row.value}`)];
  };
  assert.deepEqual(view(made), ['Gemma 4 E4B', 'Model: Gemma 4 E4B', 'Tag: Phone / Support Call', 'Format: General (Other)', 'Style: Action items', 'Language: Dutch', 'Made: 18 Dec 2026, 11:02']);
  assert.deepEqual(view({ ...made, tag: null, template: '', model: 'Gemma 4 E4B QAT', language: 'und' }).slice(1), ['Model: Gemma 4 E4B', 'Stored as: Gemma 4 E4B QAT', 'Style: Action items', 'Language: Not recorded', 'Made: 18 Dec 2026, 11:02']);
  assert.equal(view({ ...made, modelId: 'gone', model: 'An old model' })[0], 'An old model', 'a model that the app does not know any more');
  assert.deepEqual(view({ markdownPath: 'a.md' }), ['Model not recorded', 'Model: Not recorded', 'Language: Not recorded', 'Made: Not recorded']);
  assert.equal(view(undefined), null);
});

test('a transcript that the phone made with TinyASR names its engine', () => {
  // The phone stores no result that this app could check, and its engine in the header of the transcript.
  const transcript = '# Audio Transcript\n\n**File:** a.m4a\n**Date:** 2026-12-14 15:15:00\n**Duration:** 0:01:00\n**Language:** Persian\n**Transcribed with:** TinyASR\n\n---\n\n## Transcript\n\nسلام.\n';
  const view = facts({ transcript, language: 'fa', model: 'tinyasr-fa', transcriptionEngine: 'tinyasr', transcriptionResult: { schemaVersion: 1, engine: 'unknown', artifactRevision: null } });
  assert.deepEqual([view.engine.text, view.items.at(-1).text], ['TinyASR', 'Persian']);
});
