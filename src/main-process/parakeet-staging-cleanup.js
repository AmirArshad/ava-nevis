'use strict';

// Staging leftovers of an interrupted speech engine setup. Qwen3-ASR stages the same way in
// staging/qwen3-asr/<operationId>; what follows is true for both.
//
// setupParakeet() stages downloads in
// userData/ai-addons/staging/parakeet/<operationId> and removes that tree when
// it finishes, fails or is cancelled. Quitting mid-setup kills the process
// before that happens, so the tree survives the relaunch (a smoke left 14 MB
// behind). Nothing reads a staging tree across starts: the next setup makes a
// new one under a fresh operation id.
//
// Jail: userData/ai-addons/staging/parakeet, with the same path-jail rules as
// the H-4 Whisper and H-7 Linux CUDA cleanups (no link anywhere below
// userData, real path must match, each target re-verified right before
// removal). Only directories whose name is an operation id are touched:
// a UUID, or the `operation` fallback stagingDir() uses when no id was given.
// Anything else is kept and reported.
//
// An operation id that is still in flight in this process is never removed:
// its setup owns that tree.

const defaultFs = require('fs');
const defaultPath = require('path');

const { cleanJail, createReport, resolveJail } = require('./retired-whisper-cleanup');

const PARAKEET_STAGING_JAIL_SEGMENTS = Object.freeze(['ai-addons', 'staging', 'parakeet']);
const PARAKEET_STAGING_OPERATION_PATTERN = /^(?:operation|[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12})$/i;

function resolveActiveOperationIds(activeOperationIds) {
  try {
    const value = typeof activeOperationIds === 'function' ? activeOperationIds() : activeOperationIds;
    if (!value) return new Set();
    const ids = new Set();
    for (const entry of value) {
      const id = typeof entry === 'string' ? entry : (entry && entry.operationId);
      if (id) ids.add(String(id).toLowerCase());
    }
    return ids;
  } catch (_error) {
    // Err on the side of keeping everything when the caller cannot answer.
    return null;
  }
}

/**
 * Remove stale staging trees below `segments` in userData. Idempotent; a profile with
 * nothing to clean returns an empty report. `activeOperationIds` lists (or
 * returns) the operation ids of setups running in this process; those trees
 * are kept. `shouldContinue` is checked before every removal (quit, new work).
 */
async function cleanupStagingLeftovers({
  userDataDir,
  segments,
  activeOperationIds = [],
  platform = process.platform,
  fsModule = defaultFs,
  pathModule = defaultPath,
  shouldContinue = () => true,
} = {}) {
  const report = createReport();
  if (!userDataDir) return report;
  const options = { fsModule, pathModule, platform };
  try {
    const entries = [];
    const jail = await resolveJail(userDataDir, segments, options);
    if (jail.status === 'ok') {
      const names = await fsModule.promises.readdir(jail.jailPath);
      // Read after the listing: a setup registers its id before it creates its
      // tree, so every tree listed above is either in this set or a leftover.
      const activeIds = resolveActiveOperationIds(activeOperationIds);
      for (const name of names.sort()) {
        const isStagingTree = PARAKEET_STAGING_OPERATION_PATTERN.test(name);
        const isActive = activeIds === null || activeIds.has(String(name).toLowerCase());
        if (isStagingTree && !isActive) {
          entries.push({ name, kind: 'directory' });
        } else {
          report.kept.push(pathModule.join(jail.jailPath, name));
        }
      }
    }
    await cleanJail(report, jail, entries, {
      ...options,
      shouldContinue,
      removeJailWhenEmpty: report.kept.length === 0,
    });
  } catch (error) {
    report.errors.push({
      path: pathModule.join(userDataDir, ...segments),
      message: error && error.message ? error.message : String(error),
    });
  }
  return report;
}

function cleanupParakeetStagingLeftovers(options = {}) {
  return cleanupStagingLeftovers({ ...options, segments: PARAKEET_STAGING_JAIL_SEGMENTS });
}

module.exports = {
  PARAKEET_STAGING_JAIL_SEGMENTS,
  PARAKEET_STAGING_OPERATION_PATTERN,
  cleanupParakeetStagingLeftovers,
  cleanupStagingLeftovers,
  resolveActiveOperationIds,
};
