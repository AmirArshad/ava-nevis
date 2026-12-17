const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const AdmZip = require('adm-zip');
const { createLegalBundleZip, stageSourceWithRetry } = require('../../scripts/stage-release-legal-assets');

test('legal source staging retries transient failures and returns the verified archive', async () => {
  let attempts = 0;
  const delays = [];
  const result = await stageSourceWithRetry('/legal', {
    stage: async (dir) => {
      assert.equal(dir, '/legal');
      if (++attempts < 3) throw new Error('connection timeout');
      return '/legal/ffmpeg.tar.xz';
    },
    delay: async (ms) => delays.push(ms),
  });
  assert.equal(result, '/legal/ffmpeg.tar.xz');
  assert.equal(attempts, 3);
  assert.deepEqual(delays, [5000, 10000]);
});

test('legal source staging fails closed after retries are exhausted', async () => {
  let attempts = 0;
  await assert.rejects(stageSourceWithRetry('/legal', {
    stage: async () => { attempts += 1; throw new Error('checksum mismatch'); },
    delay: async () => {},
  }), /checksum mismatch/);
  assert.equal(attempts, 3);
});

test('legal zip keeps license files in subfolders', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'legal-zip-'));
  try {
    const legalDir = path.join(root, 'legal');
    fs.mkdirSync(path.join(legalDir, 'speakrs-model-pack', 'LICENSES'), { recursive: true });
    fs.writeFileSync(path.join(legalDir, 'THIRD_PARTY_NOTICES.md'), 'notices');
    fs.writeFileSync(path.join(legalDir, 'speakrs-model-pack', 'LICENSES', 'CC-BY-4.0.txt'), 'license');

    const zipPath = createLegalBundleZip(legalDir, '1.2.3', root);

    assert.equal(path.basename(zipPath), 'avanevis-legal-1.2.3.zip');
    const files = new AdmZip(zipPath).getEntries().filter((entry) => !entry.isDirectory).map((entry) => entry.entryName);
    assert.deepEqual(files.sort(), ['THIRD_PARTY_NOTICES.md', 'speakrs-model-pack/LICENSES/CC-BY-4.0.txt']);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
