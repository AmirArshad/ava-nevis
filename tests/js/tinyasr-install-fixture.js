'use strict';

// TinyASR with made-up model files. The pins in the lock are replaced before anything reads them, so load this file
// before the code under test. Each test file runs in a process of its own, so no other test sees them.

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { gzipSync } = require('node:zlib');

const LOCK = require('../../build/tinyasr/tinyasr-models.lock.json');
const { stageTinyAsrFixture } = require('./tinyasr-cli-fixture');

const pin = (bytes) => ({ sizeBytes: bytes.length, sha256: crypto.createHash('sha256').update(bytes).digest('hex') });
/** The unpacked bytes and the archive of each pinned file, by the file name. */
const FILES = new Map();
for (const file of [LOCK.voiceActivity, LOCK.languageDetector, ...LOCK.models.map((model) => model.file)].filter(Boolean)) {
  const bytes = crypto.createHash('sha512').update(file.path).digest();
  const packed = gzipSync(bytes);
  FILES.set(file.path, { bytes, packed });
  Object.assign(file, pin(bytes));
  Object.assign(file.packed, pin(packed));
}

/** A userData folder and the resources of the app, with a made-up program that has its pin. */
function createTinyAsrHome(t, { withProgram = true } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-tinyasr-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const userDataDir = path.join(root, 'user-data');
  const resourcesPath = path.join(root, 'resources');
  fs.mkdirSync(userDataDir);
  const cliPath = withProgram ? stageTinyAsrFixture(path.join(resourcesPath, 'bin'), process.platform) : null;
  const modelsRoot = path.join(userDataDir, 'ai-addons', 'models', 'transcription', 'tinyasr');
  const fileOf = (id, name) => path.join(modelsRoot, id, name);
  return { root, userDataDir, resourcesPath, cliPath, modelsRoot, fileOf };
}

/** Writes the archives as downloadFile does. `asked` lists the addresses; `change` may give other bytes. */
function createDownloader({ change = (bytes) => bytes } = {}) {
  const asked = [];
  const download = async ({ url, destinationPath, onProgress }) => {
    asked.push(url);
    const { packed } = FILES.get(path.basename(new URL(url).pathname, '.gz'));
    onProgress?.({ downloadedBytes: packed.length });
    fs.writeFileSync(destinationPath, change(packed, url));
    return {};
  };
  return Object.assign(download, { asked });
}

module.exports = { FILES, LOCK, createDownloader, createTinyAsrHome };
