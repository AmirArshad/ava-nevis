'use strict';

// A small int8 model in a real folder, with a lock that pins it.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const catalog = require('../../src/main/transcription-engine-catalog');
const { modelDir } = require('../../src/main/parakeet-setup');

const LINUX = { platform: 'linux', arch: 'x64', osRelease: '6.8.0' };
const MACHINE = 'a'.repeat(64);
const sha256 = (data) => createHash('sha256').update(data).digest('hex');

function createModel(t) {
  const userDataDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-start-copy-')));
  t.after(() => fs.rmSync(userDataDir, { recursive: true, force: true, maxRetries: 5 }));
  const contents = {
    'config.json': '{}', 'vocab.txt': 'words', 'encoder-model.int8.onnx': 'pinned encoder', 'decoder_joint-model.int8.onnx': 'pinned decoder',
  };
  const real = catalog.getAdapterSpec(catalog.ADAPTERS.LINUX_CPU);
  const lock = {
    ...real.lock,
    model: { ...real.lock.model, files: Object.entries(contents).map(([name, text]) => ({ path: name, sizeBytes: text.length, sha256: sha256(text) })) },
  };
  const spec = { ...real, lock };
  const modelPath = modelDir(userDataDir, spec.artifactRevision, spec.executionPrecision);
  fs.mkdirSync(modelPath, { recursive: true });
  for (const [name, text] of Object.entries(contents)) fs.writeFileSync(path.join(modelPath, name), text);
  /** What the process that makes the copy leaves in its folder. */
  const writeCopy = (dir) => {
    for (const name of ['config.json', 'vocab.txt']) fs.copyFileSync(path.join(modelPath, name), path.join(dir, name));
    for (const name of ['encoder-model.int8.onnx', 'decoder_joint-model.int8.onnx']) fs.writeFileSync(path.join(dir, name), `optimized ${name}`);
  };
  return { userDataDir, modelPath, lock, spec, writeCopy, startCopyDir: path.join(modelPath, 'start-copy'), keptDir: path.join(modelPath, 'start-copy', 'copy') };
}

module.exports = { LINUX, MACHINE, createModel, sha256 };
