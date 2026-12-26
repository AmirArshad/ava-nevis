'use strict';

/**
 * The licence texts that the Microsoft Store package must carry for the runtimes inside it.
 *
 * A Direct install downloads these runtimes from their makers. The Store package hands them out
 * itself, so the texts have to be in it. Those of the Python packages are read from the lock file.
 */

const { matchStoreParakeetPrunablePath } = require('./store-parakeet-trim');
const windowsCudaLock = require('./parakeet/windows-cuda.lock.json');

const LICENCE_FILE = /(?:^|\/)(?:licen[cs]e|copying|notice|thirdpartynotices)[^/]*$/i;

const PARAKEET_LICENCE_PATHS = windowsCudaLock.wheels
  .filter((wheel) => !wheel.packageName.startsWith('nvidia-')) // never in the Store package
  .flatMap((wheel) => wheel.extractedFiles.map((file) => file.path))
  .filter((file) => LICENCE_FILE.test(file) && !matchStoreParakeetPrunablePath(file));

// Each entry lists the places that will do. The llama.cpp files may sit in `extract/`, and its
// Windows archive has no copy of its own licence, so that text comes from `legal/`.
const STORE_LICENCE_TEXTS = Object.freeze([
  ['legal/THIRD_PARTY_NOTICES.md'],
  ['legal/llama.cpp-LICENSE.txt'],
  ['runtimes/llama-cpp/LICENSE-LLVM-OpenMP', 'runtimes/llama-cpp/extract/LICENSE-LLVM-OpenMP'],
  ...PARAKEET_LICENCE_PATHS.map((file) => [`runtimes/parakeet/${file}`]),
]);

/** The texts that are missing or empty. `sizeOf` gives the size of a file in `resources/`, or 0. */
function findMissingStoreLicenceTexts(sizeOf) {
  return STORE_LICENCE_TEXTS.filter((places) => !places.some((place) => sizeOf(place) > 0)).map(([place]) => place);
}

module.exports = { STORE_LICENCE_TEXTS, findMissingStoreLicenceTexts };
