const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const AdmZip = require('adm-zip');
const { createLegalBundleZip, stagePackageList, stageSourceWithRetry } = require('../../scripts/stage-release-legal-assets');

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

test('the package list is made by this Node without a shell, and a failure stops the staging', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'legal-list-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repoRoot = path.join(root, "a $HOME & 'b' $(c)");
  const legalDir = path.join(root, 'legal');
  const list = path.join(repoRoot, 'legal', 'PYTHON-BUNDLED-PACKAGES.md');
  fs.mkdirSync(path.dirname(list), { recursive: true });
  fs.mkdirSync(legalDir);

  stagePackageList(legalDir, {
    repoRoot,
    run: (file, args, options) => {
      assert.deepEqual([file, args], [process.execPath, [path.join(repoRoot, 'scripts', 'generate-python-sbom.js')]]);
      assert.ok(!options.shell);
      assert.equal(options.cwd, repoRoot);
      fs.writeFileSync(list, 'packages');
    },
  });
  assert.equal(fs.readFileSync(path.join(legalDir, 'PYTHON-BUNDLED-PACKAGES.md'), 'utf8'), 'packages');
  assert.throws(() => stagePackageList(legalDir, { repoRoot, run: () => { throw new Error('exit 1'); } }), /exit 1/);
});
