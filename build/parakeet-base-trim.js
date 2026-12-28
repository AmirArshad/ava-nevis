'use strict';

/**
 * Leaves the test suites of the wheels out of the bundled Parakeet runtime of direct builds.
 *
 * The lock keeps pinning whole wheels, because in-app setup and the wheel check need every file.
 * Only the macOS wheels bring test suites; for the other two systems this changes nothing.
 */

const { defineTrimRules, prunePaths } = require('./windows-trim-engine');

const TEST_SUITES = 'tests';
const PARAKEET_BASE_PRUNE_RULES = defineTrimRules([
  { label: 'Parakeet test suites (tests/)', dir: '', names: [TEST_SUITES], kind: 'directory', recursive: true },
]);

/** The lock with only the files that a package ships. */
function lockOfBundledRuntime(lock) {
  const ships = (file) => !String(file.path).split(/[\\/]/).slice(0, -1).some((part) => part.toLowerCase() === TEST_SUITES);
  return {
    ...lock,
    wheels: lock.wheels.map((wheel) => ({ ...wheel, extractedFiles: (wheel.extractedFiles || []).filter(ships) })),
  };
}

function trimParakeetBaseRuntime(runtimeDir) {
  return prunePaths(runtimeDir, PARAKEET_BASE_PRUNE_RULES);
}

module.exports = { lockOfBundledRuntime, trimParakeetBaseRuntime };
