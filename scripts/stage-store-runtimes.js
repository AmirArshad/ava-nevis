#!/usr/bin/env node
'use strict';

// Fetches the runtimes that the Microsoft Store package carries (llama.cpp and Parakeet, without
// NVIDIA's libraries) from the current pins, checks every file and puts them in a new folder for
// scripts/build-msix.js. Runs on every system.

const fs = require('node:fs');
const path = require('node:path');
const { parseArgs } = require('node:util');

const { openSafeZip } = require('../build/archive-entries');
const { downloadFile } = require('../build/build-download');
const { STORE_RUNTIME_DOWNLOADS, STORE_RUNTIME_PINS, assertStoreRuntimePinsInDir } = require('../build/store-runtime-pins');

/** Writes the pinned files of one archive. What is not pinned (tests, headers, tools) stays out. */
function unpackPinnedFiles(archivePath, pins, destination) {
  for (const entry of openSafeZip(archivePath).getEntries()) {
    if (entry.isDirectory || !pins.has(entry.entryName)) continue;
    const target = path.join(destination, ...entry.entryName.split('/'));
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, entry.getData(), { flag: 'wx' });
  }
}

/** The folder appears under its name only when every file in it was checked. */
async function stageStoreRuntimes(output, {
  download = downloadFile,
  downloads = STORE_RUNTIME_DOWNLOADS,
  pins = STORE_RUNTIME_PINS,
} = {}) {
  const target = path.resolve(output);
  if (fs.existsSync(target)) throw new Error(`Choose a folder that does not exist yet: ${target}`);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const work = fs.mkdtempSync(path.join(path.dirname(target), '.store-runtimes-'));
  try {
    const staged = path.join(work, 'runtimes');
    for (const [name, archives] of Object.entries(downloads)) {
      fs.mkdirSync(path.join(staged, name), { recursive: true });
      for (const archive of archives) {
        const archivePath = path.join(work, 'archive');
        await download(archive, archivePath);
        unpackPinnedFiles(archivePath, pins[name], path.join(staged, name));
        fs.rmSync(archivePath);
      }
    }
    assertStoreRuntimePinsInDir(staged, pins);
    fs.renameSync(staged, target);
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
  return target;
}

async function main() {
  const { values } = parseArgs({ options: { output: { type: 'string' } } });
  if (!values.output) throw new Error('Usage: node scripts/stage-store-runtimes.js --output <new folder>');
  const target = await stageStoreRuntimes(values.output);
  console.log(`Staged ${STORE_RUNTIME_PINS['llama-cpp'].size + STORE_RUNTIME_PINS.parakeet.size} checked files. Build with:`);
  console.log(`npm run build:msix -- --llama-cpp-dir "${path.join(target, 'llama-cpp')}" --parakeet-dir "${path.join(target, 'parakeet')}"`);
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}

module.exports = { stageStoreRuntimes };
