'use strict';

// The temp folders of Qwen3-ASR and TinyASR jobs: their jailed root and the clean-up of stale folders.

const ENGINES = ['qwen3-asr', 'tinyasr'];
const JOB_TEMP_DIR_NAME_RE = /^avanevis-(?:qwen3-asr|tinyasr)-[A-Za-z0-9._-]+$/;

function comparablePathForJail(targetPath, pathModule = require('path')) {
  const normalized = pathModule.normalize(String(targetPath || ''));
  return (process.platform === 'win32' || process.platform === 'darwin')
    ? normalized.toLowerCase()
    : normalized;
}

async function resolveJailedEngineTempRoot(
  userDataDir,
  { engine, create = false, fsModule = require('fs'), pathModule = require('path') } = {},
) {
  if (typeof userDataDir !== 'string' || !userDataDir.trim()) {
    return { status: 'unsupported', dir: null };
  }
  if (
    typeof fsModule?.promises?.realpath !== 'function'
    || typeof fsModule?.promises?.lstat !== 'function'
  ) {
    return { status: 'unsupported', dir: null };
  }
  let realUserData;
  try {
    realUserData = await fsModule.promises.realpath(userDataDir.trim());
  } catch (_error) {
    return { status: 'unsupported', dir: null };
  }
  let cursor = realUserData;
  for (const segment of ['temp', engine]) {
    const next = pathModule.join(cursor, segment);
    let st = null;
    try {
      st = await fsModule.promises.lstat(next);
    } catch (error) {
      if (!error || error.code !== 'ENOENT' || !create) {
        return { status: 'missing', dir: null };
      }
      if (typeof fsModule?.promises?.mkdir !== 'function') {
        return { status: 'unsupported', dir: null };
      }
      try {
        await fsModule.promises.mkdir(next);
      } catch (mkdirError) {
        if (!mkdirError || mkdirError.code !== 'EEXIST') {
          throw mkdirError;
        }
      }
      st = await fsModule.promises.lstat(next);
    }
    if (!st || st.isSymbolicLink() || !st.isDirectory()) {
      return { status: 'unsafe', dir: null };
    }
    const resolvedNext = await fsModule.promises.realpath(next);
    if (comparablePathForJail(resolvedNext, pathModule) !== comparablePathForJail(next, pathModule)) {
      return { status: 'unsafe', dir: null };
    }
    cursor = resolvedNext;
  }
  return { status: 'ok', dir: cursor };
}

async function cleanupQwen3AsrTempDirs(
  userDataDir,
  { fsModule = require('fs'), pathModule = require('path'), activeDirs = null } = {},
) {
  if (
    typeof fsModule?.promises?.readdir !== 'function'
    || typeof fsModule?.promises?.lstat !== 'function'
    || typeof fsModule?.promises?.realpath !== 'function'
    || typeof fsModule?.promises?.rm !== 'function'
  ) {
    return { removed: [] };
  }
  const removed = [];
  for (const engine of ENGINES) {
    const jailed = await resolveJailedEngineTempRoot(userDataDir, { engine, create: false, fsModule, pathModule });
    if (jailed.status === 'ok' && jailed.dir) {
      await sweepTempRoot(jailed, removed, { fsModule, pathModule, activeDirs });
    }
  }
  return { removed };
}

async function sweepTempRoot(jailed, removed, { fsModule, pathModule, activeDirs }) {
  let entries = [];
  try {
    entries = await fsModule.promises.readdir(jailed.dir, { withFileTypes: true });
  } catch (error) {
    if (error && error.code !== 'ENOENT') {
      console.warn('Could not scan temp dir for stale transcription temp directories:', error.message);
    }
    return;
  }
  for (const entry of entries) {
    if (!entry || !JOB_TEMP_DIR_NAME_RE.test(entry.name)) {
      continue;
    }
    const candidatePath = pathModule.join(jailed.dir, entry.name);
    if (activeDirs && activeDirs.has(candidatePath)) {
      continue;
    }
    try {
      const stat = await fsModule.promises.lstat(candidatePath);
      if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) {
        continue;
      }
      const resolved = await fsModule.promises.realpath(candidatePath);
      if (comparablePathForJail(resolved, pathModule) !== comparablePathForJail(candidatePath, pathModule)) {
        continue;
      }
      if (activeDirs && activeDirs.has(resolved)) {
        continue;
      }
      await fsModule.promises.rm(candidatePath, {
        recursive: true,
        force: true,
        maxRetries: 3,
        retryDelay: 25,
      });
      removed.push(candidatePath);
    } catch (error) {
      if (error && error.code !== 'ENOENT') {
        console.warn('Could not clean up stale transcription temp directory:', error.message);
      }
    }
  }
}

module.exports = {
  resolveJailedEngineTempRoot,
  cleanupQwen3AsrTempDirs,
};
