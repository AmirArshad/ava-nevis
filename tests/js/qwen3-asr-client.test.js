'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createMeetingManagerClient } = require('../../src/main/meeting-manager-client');

test('list and get preserve bounded Qwen metadata across platforms and models', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-client-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const rec = path.join(dir, 'recordings');
  fs.mkdirSync(rec);
  const transcriptPath = path.join(rec, 'a.md');
  fs.writeFileSync(transcriptPath, 'hello');
  const records = ['0.6b', '1.7b'].map((variant, i) => {
    const base = {
      schemaVersion: 1,
      attemptId: '12345678-1234-1234-1234-123456789abc',
      engine: 'qwen3-asr',
      language: 'fa',
      modelId: `qwen3-asr-${variant}`,
      variant,
      artifactRevision: 'a'.repeat(40),
      runtimeId: 'crispasr-macos-arm64-metal-v0.8.60',
      boundaryPolicy: 'qwen3-asr-boundaries-v1',
      device: 'metal',
      secret: 'drop',
    };
    return {
      id: `m${i}`,
      transcriptPath,
      transcriptionRequest: { ...base, contextTerms: '  فارسی\n\u0081term  ' },
      transcriptionResult: {
        ...base, computeType: 'Q4_K', detectedLanguage: 'fa', languageSource: 'qwen3-asr-detected',
      },
    };
  });
  fs.writeFileSync(path.join(rec, 'meetings.json'), JSON.stringify(records));
  const client = createMeetingManagerClient({ app: { getPath: () => dir }, path });
  const list = await client.listMeetings();
  assert.equal(list.length, 2);
  for (const record of list) {
    const full = await client.getMeeting(record.id);
    for (const item of [record, full]) {
      assert.equal(item.transcriptionRequest.contextTerms, 'فارسی term');
      assert.equal(item.transcriptionRequest.device, 'metal');
      assert.equal(item.transcriptionResult.device, 'mps');
      assert.equal(item.transcriptionResult.detectedLanguage, 'fa');
      assert.equal(item.transcriptionResult.modelId, item.transcriptionRequest.modelId);
      assert.equal(item.transcriptionRequest.secret, undefined);
      assert.equal(item.transcriptionResult.secret, undefined);
      assert.equal(item.transcriptionRequest.runtimeId, 'crispasr-macos-arm64-metal-v0.8.60');
    }
  }
});
