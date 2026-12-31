'use strict';

// Which files the Microsoft Store package carries as its runtimes, by path, size and SHA-256. They
// come from the pins of the Direct downloads, so a new engine version changes both together.

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const { CURRENT_SUMMARY_RUNTIME_ARTIFACTS } = require('../src/ai-addon/catalog/summary-runtime-artifacts');
const { matchStoreParakeetPrunablePath } = require('./store-parakeet-trim');
const windowsCudaLock = require('./parakeet/windows-cuda.lock.json');

// llama.cpp without its tools for measuring and converting. NVIDIA's libraries are in an archive of
// their own, which the Store package never carries.
const LLAMA_FILE = /^(?:llama-(?:cli|server)\.exe|llama-(?:cli|server)-impl\.dll|llama-common\.dll|llama\.dll|mtmd\.dll|libomp\.dll|ggml[^/]*\.dll|LICENSE-LLVM-OpenMP)$/;
// Put beside llama.cpp while packing and compared with Python's copies by the verifier.
const APP_LOCAL_CRT = new Set(['msvcp140.dll', 'vcruntime140.dll', 'vcruntime140_1.dll']);

const llamaRuntime = CURRENT_SUMMARY_RUNTIME_ARTIFACTS['win32-x64'];
const llamaArchive = llamaRuntime.artifacts.find((artifact) => (
  artifact.requiredFiles.some((file) => file.path === 'ggml-cuda.dll')
));
const parakeetWheels = windowsCudaLock.wheels.filter((wheel) => !wheel.packageName.startsWith('nvidia-'));

function pinMap(files) {
  return new Map(files.map(({ path: file, sha256, sizeBytes }) => [file, { sha256, sizeBytes }]));
}

/** The pins of the current engines: folder under `runtimes/` → its files. */
const STORE_RUNTIME_PINS = Object.freeze({
  'llama-cpp': pinMap(llamaArchive.requiredFiles.filter((file) => LLAMA_FILE.test(file.path))),
  parakeet: pinMap(parakeetWheels.flatMap((wheel) => wheel.extractedFiles)
    .filter((file) => !matchStoreParakeetPrunablePath(file.path))),
});

/** The archives to fetch for them. */
const STORE_RUNTIME_DOWNLOADS = Object.freeze({
  'llama-cpp': [{
    url: `https://github.com/${llamaRuntime.repository}/releases/download/${llamaRuntime.version}/${llamaArchive.fileName}`,
    sha256: llamaArchive.sha256,
    label: `llama.cpp ${llamaRuntime.version}`,
    archiveFileName: llamaArchive.fileName,
  }],
  parakeet: parakeetWheels.map((wheel) => ({
    url: wheel.url,
    sha256: wheel.sha256,
    label: `Parakeet wheel ${wheel.fileName}`,
    archiveFileName: wheel.fileName,
  })),
});

function matchesPin(bytes, pin) {
  return bytes.length === pin.sizeBytes && crypto.createHash('sha256').update(bytes).digest('hex') === pin.sha256;
}

/** Compares one runtime with its pins. `files` holds [path inside the runtime, function that reads it]. */
function findStoreRuntimePinProblems(name, files, pins = STORE_RUNTIME_PINS) {
  const problems = [];
  const missing = new Set(pins[name].keys());
  for (const [file, read] of files) {
    const pin = pins[name].get(file);
    if (!pin) {
      if (name !== 'llama-cpp' || !APP_LOCAL_CRT.has(file)) problems.push(`not pinned: ${name}/${file}`);
      continue;
    }
    missing.delete(file);
    if (!matchesPin(read(), pin)) problems.push(`differs from its pin: ${name}/${file}`);
  }
  return [...problems, ...[...missing].map((file) => `missing: ${name}/${file}`)];
}

function* filesBelow(root, fsModule, relative = '') {
  for (const entry of fsModule.readdirSync(path.join(root, relative), { withFileTypes: true })) {
    const file = relative ? `${relative}/${entry.name}` : entry.name;
    if (entry.isDirectory()) yield* filesBelow(root, fsModule, file);
    else yield [file, () => fsModule.readFileSync(path.join(root, file))];
  }
}

function throwStoreRuntimePinProblems(problems) {
  if (problems.length === 0) return;
  const error = new Error(`Store runtimes are not the pinned ones (${problems.length}): ${problems.slice(0, 5).join('; ')}. `
    + 'Stage them again with scripts/stage-store-runtimes.js.');
  throw Object.assign(error, { code: 'MSIX_RUNTIME_PIN_MISMATCH', problems });
}

/** Refuses a `runtimes/` folder whose files are not exactly the pinned ones. */
function assertStoreRuntimePinsInDir(runtimesRoot, pins = STORE_RUNTIME_PINS, { fsModule = fs } = {}) {
  throwStoreRuntimePinProblems(Object.keys(pins).flatMap((name) => (
    findStoreRuntimePinProblems(name, filesBelow(path.join(runtimesRoot, name), fsModule), pins))));
}

/** The same for the entries of a built package. */
function assertStoreRuntimePinsInArchive(entriesByPath, pins = STORE_RUNTIME_PINS) {
  throwStoreRuntimePinProblems(Object.keys(pins).flatMap((name) => {
    const prefix = `app/resources/runtimes/${name}/`;
    const files = [...entriesByPath]
      .filter(([file]) => file.toLowerCase().startsWith(prefix)) // Windows does not tell case apart
      .map(([file, entry]) => [file.slice(prefix.length), () => entry.getData()]);
    return findStoreRuntimePinProblems(name, files, pins);
  }));
}

module.exports = {
  STORE_RUNTIME_DOWNLOADS,
  STORE_RUNTIME_PINS,
  assertStoreRuntimePinsInArchive,
  assertStoreRuntimePinsInDir,
};
