'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { buildRecordingFacts } = require('../../src/renderer/recording-facts-helpers');

const REVISION = '0123456789abcdef0123456789abcdef01234567';
const meeting = (values = {}) => ({
  id: 'm1', date: new Date(2026, 11, 14, 15, 15).toISOString(), duration: '62:03', language: 'en', transcript: 'Hello.', ...values,
});
const rows = (facts) => Object.fromEntries(facts.engine.rows.map((row) => [row.label, row.value]));
const facts = (values, options = { hasTranscript: true }) => buildRecordingFacts(meeting(values), options);

test('the row shows the date with its year, the length with hours, and the language', () => {
  const row = facts().items;
  assert.deepEqual(row.map((item) => [item.kind, item.text]), [['date', '14 Dec 2026'], ['length', '1:02:03'], ['language', 'English']]);
  assert.match(row[0].title, /^Dec 14, 03:15/);
});

test('a language nobody identified says so, and a missing date or length leaves no gap', () => {
  for (const language of ['auto', 'und', '', undefined]) {
    assert.deepEqual(facts({ date: 'x', duration: '', language }).items.map((item) => item.text), ['Language not recorded']);
  }
});

test('a Parakeet result opens to its engine, model, revision and processor', () => {
  const view = facts({ transcriptionResult: { engine: 'parakeet', modelId: 'parakeet-tdt-0.6b-v3', artifactRevision: REVISION, device: 'cpu' } });
  assert.equal(view.engine.text, 'Parakeet v3');
  assert.equal(view.engine.accessibleName, 'Transcribed with Parakeet v3');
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
    assert.equal(old.engine.accessibleName, '');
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
