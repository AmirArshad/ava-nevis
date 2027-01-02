'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { runOnboardingPage } = require('./onboarding-renderer-run');

test('step 2: shared files once, damaged and unchecked models, an other model and Resume', { timeout: 240000 }, async (t) => {
  const result = await runOnboardingPage(t, 'again');
  assert.deepEqual(result.errors, []);
  assert.deepEqual([result.shared.total, result.shared.sizes], ['74 MB', ['38 MB', '36 MB']], 'the voice detection is counted once');
  assert.deepEqual(result.shared.lines, ['Transcription files are missing or damaged. Download again to repair them.']);
  assert.deepEqual(result.shared.setups, [['tinyasr-ja', 'install'], ['tinyasr-fa', 'repair']]);
  assert.match(result.unknown.text, /AvaNevis could not check TinyASR\./);
  assert.deepEqual([result.unknown.total, result.unknown.buttons], ['', ['Back', 'Continue']]);
  assert.deepEqual(result.extra.models, ['Qwen3-ASR 0.6B, Downloading']);
  assert.deepEqual(result.extra.buttons, ['Back', 'Pause', 'Continue']);
  assert.deepEqual(result.resumed.step.buttons, ['Back', 'Pause', 'Continue']);
  assert.equal(result.resumed.setups.filter((id) => id === 'qwen3-asr-0.6b').length, 2);
});
