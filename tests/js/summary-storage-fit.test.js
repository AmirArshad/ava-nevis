'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { getSummaryStorageFit, getSummaryArtifactPath, getSharedSummaryRuntimeDir } = require('../../src/ai-addon/manifest-store');

test('storage fit counts existing temporary files and shared runtimes', (t) => {
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'summary-storage-'));
  t.after(() => fs.rmSync(userDataDir, { recursive: true, force: true }));
  const artifact = { modelId: 'test', fileName: 'model.gguf', estimatedSizeBytes: 100, runtimeArtifactId: 'runtime' };
  const runtimeArtifact = { artifacts: [{ sizeBytes: 10, expandedBytes: 20 }] };
  const options = { userDataDir, artifact, runtimeArtifact, cache: { valid: false }, runtimeCache: { valid: false } };
  const modelPath = getSummaryArtifactPath(userDataDir, artifact);
  const runtimeDir = getSharedSummaryRuntimeDir(userDataDir, artifact);
  fs.mkdirSync(path.dirname(modelPath), { recursive: true });
  fs.writeFileSync(`${modelPath}.download`, Buffer.alloc(20));
  fs.mkdirSync(`${runtimeDir}.staging`, { recursive: true });
  fs.writeFileSync(path.join(`${runtimeDir}.staging`, 'partial'), Buffer.alloc(5));
  const fsModule = {
    ...fs,
    statfsSync: () => ({ bavail: 100, bsize: 1 }),
    lstatSync(target) {
      const stat = fs.lstatSync(target);
      stat.blocks = Math.ceil(stat.size / 512);
      return stat;
    },
  };
  assert.deepEqual(getSummaryStorageFit({ ...options, fsModule }), {
    requiredBytes: 125, availableBytes: 100, blocked: true,
    reason: 'Not enough free disk space for the summary model download and setup.',
  });
  assert.equal(getSummaryStorageFit({ ...options, fsModule, runtimeCache: { valid: true } }).requiredBytes, 80);
  assert.equal(getSummaryStorageFit({ ...options, fsModule, cache: { valid: true }, runtimeCache: { valid: true } }).blocked, false);
  assert.equal(getSummaryStorageFit({ ...options, fsModule: { ...fsModule, statfsSync: () => { throw new Error('unavailable'); } } }).availableBytes, null);
});

test('storage preflight does not count a finished HF file or sparse bytes as free', (t) => {
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'summary-storage-'));
  t.after(() => fs.rmSync(userDataDir, { recursive: true, force: true }));
  const artifact = { modelId: 'test', fileName: 'model.gguf', estimatedSizeBytes: 8192, runtimeArtifactId: 'runtime' };
  const runtimeArtifact = { artifacts: [{ sizeBytes: 10, expandedBytes: 20 }] };
  const modelPath = getSummaryArtifactPath(userDataDir, artifact);
  fs.mkdirSync(path.dirname(modelPath), { recursive: true });
  const fd = fs.openSync(`${modelPath}.download`, 'w');
  fs.ftruncateSync(fd, 8192);
  fs.closeSync(fd);
  const base = { userDataDir, artifact, runtimeArtifact, cache: { valid: false }, runtimeCache: { valid: true } };
  let allocatedBlocks = 0;
  const fsModule = {
    ...fs,
    statfsSync: () => ({ bavail: 1, bsize: 1 }),
    lstatSync(target) {
      const stat = fs.lstatSync(target);
      stat.blocks = allocatedBlocks;
      return stat;
    },
  };
  assert.equal(getSummaryStorageFit({ ...base, fsModule }).requiredBytes, 8192);
  fs.writeFileSync(`${modelPath}.download`, Buffer.alloc(8192));
  allocatedBlocks = 16;
  assert.equal(getSummaryStorageFit({ ...base, fsModule }).requiredBytes, 0);
  assert.equal(getSummaryStorageFit({ ...base, artifact: { ...artifact, source: { provider: 'huggingface' } }, fsModule }).requiredBytes, 8192);
});

test('known full destination stays blocked when another volume cannot be measured', (t) => {
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'summary-storage-'));
  t.after(() => fs.rmSync(userDataDir, { recursive: true, force: true }));
  const artifact = { modelId: 'test', fileName: 'model.gguf', estimatedSizeBytes: 100, runtimeArtifactId: 'runtime' };
  const runtimeArtifact = { artifacts: [{ sizeBytes: 10, expandedBytes: 20 }] };
  const modelDir = path.dirname(getSummaryArtifactPath(userDataDir, artifact));
  const runtimeParent = path.dirname(getSharedSummaryRuntimeDir(userDataDir, artifact));
  fs.mkdirSync(modelDir, { recursive: true });
  fs.mkdirSync(runtimeParent, { recursive: true });
  const fsModule = { ...fs,
    statfsSync: (target) => { if (target === runtimeParent) throw new Error('unavailable'); return { bavail: 50, bsize: 1 }; },
    statSync: (target) => ({ ...fs.statSync(target), dev: target === runtimeParent ? 2 : 1 }),
  };
  const fit = getSummaryStorageFit({ userDataDir, artifact, runtimeArtifact, cache: { valid: false }, runtimeCache: { valid: false }, fsModule });
  assert.equal(fit.blocked, true);
  assert.equal(fit.availableBytes, 50);
});

test('storage fit picks worst blocked volume and tolerates statSync failure when statfsSync succeeds', (t) => {
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'summary-storage-'));
  t.after(() => fs.rmSync(userDataDir, { recursive: true, force: true }));
  const artifact = { modelId: 'test', fileName: 'model.gguf', estimatedSizeBytes: 100, runtimeArtifactId: 'runtime' };
  const runtimeArtifact = { artifacts: [{ sizeBytes: 100, expandedBytes: 200 }] };
  const modelDir = path.dirname(getSummaryArtifactPath(userDataDir, artifact));
  const runtimeParent = path.dirname(getSharedSummaryRuntimeDir(userDataDir, artifact));
  fs.mkdirSync(modelDir, { recursive: true });
  fs.mkdirSync(runtimeParent, { recursive: true });

  const twoBlockedFs = {
    ...fs,
    statfsSync: (target) => ({ bavail: target === runtimeParent ? 50 : 80, bsize: 1 }),
    statSync: (target) => ({ ...fs.statSync(target), dev: target === runtimeParent ? 2 : 1 }),
  };
  const worstBlocked = getSummaryStorageFit({
    userDataDir,
    artifact,
    runtimeArtifact,
    cache: { valid: false },
    runtimeCache: { valid: false },
    fsModule: twoBlockedFs,
  });
  assert.equal(worstBlocked.blocked, true);
  assert.equal(worstBlocked.requiredBytes, 300);
  assert.equal(worstBlocked.availableBytes, 50);

  const statThrowingFs = {
    ...fs,
    statfsSync: () => ({ bavail: 40, bsize: 1 }),
    statSync: () => { throw new Error('stat unavailable'); },
  };
  const noStatFit = getSummaryStorageFit({
    userDataDir,
    artifact,
    runtimeArtifact,
    cache: { valid: false },
    runtimeCache: { valid: true },
    fsModule: statThrowingFs,
  });
  assert.equal(noStatFit.blocked, true);
  assert.equal(noStatFit.availableBytes, 40);
  assert.equal(noStatFit.requiredBytes, 100);
});

test('multi-shard storage fit sums shard sizes and credits committed shards on retry', (t) => {
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'summary-storage-sharded-'));
  t.after(() => fs.rmSync(userDataDir, { recursive: true, force: true }));
  const artifact = {
    modelId: 'qwen4-sharded',
    fileName: 'model-00001-of-00002.gguf',
    estimatedSizeBytes: 100, // intentionally lower than sum(files) to confirm sum floor
    runtimeArtifactId: 'runtime',
    source: { provider: 'huggingface' },
    files: [
      { fileName: 'model-00001-of-00002.gguf', sizeBytes: 1200 },
      { fileName: 'model-00002-of-00002.gguf', sizeBytes: 800 },
    ],
  };
  const runtimeArtifact = { artifacts: [{ sizeBytes: 10, expandedBytes: 20 }] };
  const modelDir = path.dirname(getSummaryArtifactPath(userDataDir, artifact));
  fs.mkdirSync(modelDir, { recursive: true });
  const fsModule = {
    ...fs,
    // Windows keeps a file of a few hundred bytes without a block of its own.
    lstatSync: (target) => Object.assign(fs.lstatSync(target), { blocks: 8 }),
    statfsSync: () => ({ bavail: 1000, bsize: 1 }),
  };

  // Fresh install needs full 2000 bytes (blocked when 1000 available)
  const freshFit = getSummaryStorageFit({
    userDataDir,
    artifact,
    runtimeArtifact,
    cache: { valid: false },
    runtimeCache: { valid: true },
    fsModule,
  });
  assert.equal(freshFit.requiredBytes, 2000);
  assert.equal(freshFit.blocked, true);

  // A truncated shard 1 is not credited. What the helper of an earlier version left goes before shard 2 comes.
  fs.writeFileSync(path.join(modelDir, 'model-00001-of-00002.gguf'), Buffer.alloc(600));
  const hfPartialDir = path.join(modelDir, 'model-00002-of-00002.gguf.download.hf-download');
  fs.mkdirSync(hfPartialDir, { recursive: true });
  fs.writeFileSync(path.join(hfPartialDir, 'blob.incomplete'), Buffer.alloc(500));
  const truncatedFit = getSummaryStorageFit({
    userDataDir,
    artifact,
    runtimeArtifact,
    cache: { valid: false },
    runtimeCache: { valid: true },
    fsModule,
  });
  assert.equal(truncatedFit.requiredBytes, 1500);
  assert.equal(truncatedFit.blocked, true);

  // Committed shard 1 with exact pinned sizeBytes credits 1200 -> only 800 less the leftover for shard 2
  fs.writeFileSync(path.join(modelDir, 'model-00001-of-00002.gguf'), Buffer.alloc(1200));
  const resumeFit = getSummaryStorageFit({
    userDataDir,
    artifact,
    runtimeArtifact,
    cache: { valid: false },
    runtimeCache: { valid: true },
    fsModule,
  });
  assert.equal(resumeFit.requiredBytes, 300);
  assert.equal(resumeFit.blocked, false);
});

test('a file in its place that still has its part is counted once', (t) => {
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'summary-storage-parts-'));
  t.after(() => fs.rmSync(userDataDir, { recursive: true, force: true }));
  const files = [1200, 800].map((sizeBytes, index) => ({
    fileName: `model-0000${index + 1}-of-00002.gguf`, sizeBytes, sha256: String(index + 1).repeat(64), downloadUrl: `https://huggingface.co/maker/model/resolve/pin/${index + 1}.gguf`,
  }));
  const artifact = { modelId: 'qwen4-sharded', fileName: files[0].fileName, runtimeArtifactId: 'runtime', source: { provider: 'huggingface' }, files };
  const modelDir = path.dirname(getSummaryArtifactPath(userDataDir, artifact));
  const partsDir = path.join(userDataDir, 'ai-addons', 'download-parts');
  const partOf = (file) => path.join(partsDir, `${file.sha256}-${crypto.createHash('sha256').update(file.downloadUrl).digest('hex').slice(0, 16)}.part`);
  for (const dir of [modelDir, partsDir]) fs.mkdirSync(dir, { recursive: true });
  const need = () => getSummaryStorageFit({
    userDataDir, artifact, runtimeArtifact: { artifacts: [{ sizeBytes: 10, expandedBytes: 20 }] }, cache: { valid: false }, runtimeCache: { valid: true },
    fsModule: { ...fs, statfsSync: () => ({ bavail: 700, bsize: 1 }) },
  });
  fs.writeFileSync(partOf(files[0]), Buffer.alloc(1200));
  assert.equal(need().requiredBytes, 800, 'the part alone');
  fs.linkSync(partOf(files[0]), path.join(modelDir, files[0].fileName));
  assert.equal(need().requiredBytes, 800, 'the same file in its place as well');
  assert.equal(need().blocked, true);
});

test('the unfinished parts of an earlier Hugging Face download count as space that comes back', (t) => {
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'summary-storage-parts-'));
  t.after(() => fs.rmSync(userDataDir, { recursive: true, force: true }));
  const artifact = {
    modelId: 'sharded', fileName: 'one.gguf', estimatedSizeBytes: 30000, runtimeArtifactId: 'runtime', source: { provider: 'huggingface' },
    files: [{ fileName: 'one.gguf', sizeBytes: 10000 }, { fileName: 'two.gguf', repoPath: 'weights/q4/two.gguf', sizeBytes: 20000 }],
  };
  const modelDir = path.dirname(getSummaryArtifactPath(userDataDir, artifact));
  const folderOf = (name, ...rest) => path.join(modelDir, `${name}.download.hf-download`, '.cache', 'huggingface', 'download', ...rest);
  const put = (dir, name, bytes) => {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, name), Buffer.alloc(bytes, 1));
  };
  const fsModule = {
    ...fs,
    statfsSync: () => ({ bavail: 12000, bsize: 1 }),
    lstatSync(target) {
      const stat = fs.lstatSync(target);
      stat.blocks = Math.ceil(stat.size / 512);
      return stat;
    },
  };
  const fit = () => getSummaryStorageFit({
    userDataDir, artifact, runtimeArtifact: { artifacts: [{ sizeBytes: 10, expandedBytes: 20 }] }, fsModule,
    cache: { valid: false }, runtimeCache: { valid: true },
  });
  assert.deepEqual([fit().requiredBytes, fit().blocked], [30000, true]);
  // The whole folder of the helper goes, and nothing beside it.
  put(modelDir, 'two.gguf.other', 9000);
  assert.equal(fit().requiredBytes, 30000);
  put(folderOf('two.gguf', 'weights', 'q4'), 'a.incomplete', 15000);
  put(folderOf('two.gguf', 'weights', 'q4'), 'b.incomplete', 1000);
  put(folderOf('one.gguf'), 'c.incomplete', 2000);
  assert.deepEqual([fit().requiredBytes, fit().blocked], [12000, false]);

  // A finished file is not downloaded again, so nothing deletes the part beside it.
  fs.writeFileSync(path.join(modelDir, 'one.gguf'), Buffer.alloc(10000));
  assert.equal(fit().requiredBytes, 4000);
});

test('no link that leads to the unfinished parts is followed', { skip: process.platform === 'win32' }, (t) => {
  const artifact = { modelId: 'test', fileName: 'model.gguf', estimatedSizeBytes: 8192, runtimeArtifactId: 'runtime', source: { provider: 'huggingface' } };
  const parts = ['model.gguf.download.hf-download', '.cache', 'huggingface', 'download'];
  for (const [depth, link] of [...parts.entries(), [parts.length, 'no link']]) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'summary-storage-link-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const parent = path.join(path.dirname(getSummaryArtifactPath(root, artifact)), ...parts.slice(0, depth));
    const elsewhere = path.join(root, 'elsewhere');
    const folder = depth < parts.length ? path.join(elsewhere, ...parts.slice(depth + 1)) : parent;
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, 'x.incomplete'), Buffer.alloc(8192, 1));
    if (depth < parts.length) {
      fs.mkdirSync(parent, { recursive: true });
      fs.symlinkSync(elsewhere, path.join(parent, link));
    }
    const fit = getSummaryStorageFit({
      userDataDir: root, artifact, runtimeArtifact: { artifacts: [{ sizeBytes: 10, expandedBytes: 20 }] },
      cache: { valid: false }, runtimeCache: { valid: true }, fsModule: { ...fs, statfsSync: () => ({ bavail: 1, bsize: 1 }) },
    });
    assert.equal(fit.requiredBytes, depth < parts.length ? 8192 : 0, link);
  }
});
