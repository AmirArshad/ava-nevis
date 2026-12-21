'use strict';

// Temp folders of transcription jobs: roots, active folders, sweeps and clean-up.

const { cleanupQwen3AsrTempDirs } = require('./qwen3-asr-temp');

function createTempDirs(context) {
  const { app, path, fs, os, getRecordingsDir } = context;

  const activeParakeetTempDirs = new Set();
  const activeQwen3AsrTempDirs = new Set();
  const PARAKEET_TEMP_DIR_NAME_RE = /^avanevis-parakeet-(?:decode|guided-audio|turns)-[A-Za-z0-9._-]+$/;
  // Python children that were killed by Cancel or Quit cannot remove their own temp folders, which
  // hold transcript text or decoded audio. Only folders older than this app session are removed.
  const PYTHON_TEMP_DIR_NAME_RE = /^avanevis-(?:summary|qa-cli|diarization|guided-diarization)-[A-Za-z0-9._-]+$/;
  const sessionStartedAtMs = Date.now() - process.uptime() * 1000;

  function getParakeetTempRootInfo() {
    let userDataDir = null;
    try {
      const candidate = typeof app?.getPath === 'function' ? app.getPath('userData') : null;
      if (typeof candidate === 'string' && candidate.trim()) {
        userDataDir = candidate.trim();
      }
    } catch (_error) {
      userDataDir = null;
    }
    if (userDataDir) {
      return {
        underUserData: true,
        userDataDir,
        rootDir: path.join(userDataDir, 'temp', 'parakeet'),
      };
    }
    const fallbackRoot = typeof os?.tmpdir === 'function' ? os.tmpdir() : null;
    return {
      underUserData: false,
      userDataDir: null,
      rootDir: fallbackRoot,
    };
  }

  function comparableJailPath(targetPath) {
    const normalized = path.normalize(String(targetPath || ''));
    return (process.platform === 'win32' || process.platform === 'darwin')
      ? normalized.toLowerCase()
      : normalized;
  }

  async function resolveJailedParakeetUserDataTempRoot({ create = false } = {}) {
    const info = getParakeetTempRootInfo();
    if (!info.underUserData || !info.userDataDir) {
      return { status: 'unsupported', dir: null };
    }
    if (
      typeof fs?.promises?.realpath !== 'function'
      || typeof fs?.promises?.lstat !== 'function'
    ) {
      return { status: 'unsupported', dir: null };
    }
    let realUserData;
    try {
      realUserData = await fs.promises.realpath(info.userDataDir);
    } catch (_error) {
      return { status: 'unsupported', dir: null };
    }
    let cursor = realUserData;
    for (const segment of ['temp', 'parakeet']) {
      const next = path.join(cursor, segment);
      let st = null;
      try {
        st = await fs.promises.lstat(next);
      } catch (error) {
        if (!error || error.code !== 'ENOENT' || !create) {
          return { status: 'missing', dir: null };
        }
        if (typeof fs?.promises?.mkdir !== 'function') {
          return { status: 'unsupported', dir: null };
        }
        try {
          await fs.promises.mkdir(next);
        } catch (mkdirError) {
          if (!mkdirError || mkdirError.code !== 'EEXIST') {
            throw mkdirError;
          }
        }
        st = await fs.promises.lstat(next);
      }
      if (!st || st.isSymbolicLink() || !st.isDirectory()) {
        return { status: 'unsafe', dir: null };
      }
      const resolvedNext = await fs.promises.realpath(next);
      if (comparableJailPath(resolvedNext) !== comparableJailPath(next)) {
        return { status: 'unsafe', dir: null };
      }
      cursor = resolvedNext;
    }
    return { status: 'ok', dir: cursor };
  }

  async function sweepParakeetTempRoot(rootDir, removed) {
    if (!rootDir) {
      return;
    }
    let realRoot = null;
    try {
      realRoot = await fs.promises.realpath(rootDir);
    } catch (_error) {
      return;
    }
    let entries = [];
    try {
      entries = await fs.promises.readdir(realRoot, { withFileTypes: true });
    } catch (error) {
      if (error && error.code !== 'ENOENT') {
        console.warn('Could not scan temp dir for stale Parakeet temp directories:', error.message);
      }
      return;
    }
    for (const entry of entries) {
      const ownedByPython = Boolean(entry) && PYTHON_TEMP_DIR_NAME_RE.test(entry.name);
      if (!entry || (!ownedByPython && !PARAKEET_TEMP_DIR_NAME_RE.test(entry.name))) {
        continue;
      }
      const candidatePath = path.join(realRoot, entry.name);
      if (activeParakeetTempDirs.has(candidatePath)) {
        continue;
      }
      try {
        const stat = await fs.promises.lstat(candidatePath);
        if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) {
          continue;
        }
        if (ownedByPython && stat.mtimeMs >= sessionStartedAtMs) {
          continue;
        }
        const resolved = await fs.promises.realpath(candidatePath);
        if (comparableJailPath(resolved) !== comparableJailPath(candidatePath)) {
          continue;
        }
        if (activeParakeetTempDirs.has(resolved)) {
          continue;
        }
        await fs.promises.rm(candidatePath, {
          recursive: true,
          force: true,
          maxRetries: 3,
          retryDelay: 25,
        });
        removed.push(candidatePath);
      } catch (error) {
        if (error && error.code !== 'ENOENT') {
          console.warn('Could not clean up stale Parakeet temp directory:', error.message);
        }
      }
    }
  }

  async function cleanupParakeetDecodeTempDirs() {
    if (
      typeof fs?.promises?.readdir !== 'function'
      || typeof fs?.promises?.lstat !== 'function'
      || typeof fs?.promises?.realpath !== 'function'
      || typeof fs?.promises?.rm !== 'function'
    ) {
      return { removed: [] };
    }
    const removed = [];
    const scannedRoots = new Set();

    const jailedUserData = await resolveJailedParakeetUserDataTempRoot({ create: false });
    if (jailedUserData.status === 'ok' && jailedUserData.dir) {
      scannedRoots.add(jailedUserData.dir);
      await sweepParakeetTempRoot(jailedUserData.dir, removed);
    }

    // Sweep os.tmpdir() for Parakeet directories left by earlier builds or unit
    // test runs without userData, and for folders left by killed Python children.
    if (typeof os?.tmpdir === 'function') {
      try {
        const realTmpRoot = await fs.promises.realpath(os.tmpdir());
        if (!scannedRoots.has(realTmpRoot)) {
          scannedRoots.add(realTmpRoot);
          await sweepParakeetTempRoot(realTmpRoot, removed);
        }
      } catch (_error) {
        // Best-effort legacy sweep.
      }
    }
    return { removed };
  }

  async function cleanupServiceQwen3AsrTempDirs(explicitUserDataDir = null) {
    let targetDir = explicitUserDataDir;
    if (!targetDir) {
      try {
        targetDir = typeof app?.getPath === 'function' ? app.getPath('userData') : null;
      } catch (_error) {
        targetDir = null;
      }
    }
    return cleanupQwen3AsrTempDirs(targetDir, {
      fsModule: fs,
      pathModule: path,
      activeDirs: activeQwen3AsrTempDirs,
    });
  }

  async function cleanupGuidedTranscriptTempFiles() {
    const recordingsDir = getRecordingsDir();
    try {
      const entries = await fs.promises.readdir(recordingsDir, { withFileTypes: true });
      await Promise.all(entries
        .filter((entry) => entry.isFile() && /^\..+\.guided\.\d+\.tmp\.md$/i.test(entry.name))
        .map((entry) => fs.promises.rm(path.join(recordingsDir, entry.name), { force: true })));
    } catch (error) {
      if (error && error.code !== 'ENOENT') {
        console.warn('Could not clean up stale speaker-guided transcript temp files:', error.message);
      }
    }
  }

  return {
    activeParakeetTempDirs, activeQwen3AsrTempDirs, getParakeetTempRootInfo,
    resolveJailedParakeetUserDataTempRoot, cleanupParakeetDecodeTempDirs, cleanupServiceQwen3AsrTempDirs,
    cleanupGuidedTranscriptTempFiles,
  };
}

module.exports = { createTempDirs };
