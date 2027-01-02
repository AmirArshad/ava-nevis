'use strict';

/**
 * Compares the app's own code and texts in a built package with this checkout. The names come from Git,
 * so a new file is checked without a list to keep, and the bytes from the folder that was packed.
 */

const { execFileSync, spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { extractFile, uncache } = require('@electron/asar');

const REPO_ROOT = path.join(__dirname, '..', '..');
const BACKEND_PROBE = path.join(__dirname, '..', 'probe-packaged-backend.py');

// What `build.files` and `build.extraResources` in package.json put into every package.
const ASAR_PATHSPECS = ['src', 'build/shared', 'legal', 'build/parakeet/*.lock.json', 'build/qwen3-asr/*.lock.json', 'build/tinyasr/*.lock.json', 'THIRD_PARTY_NOTICES.md'];
const RESOURCE_PATHSPECS = ['backend/*.py', 'legal', 'THIRD_PARTY_NOTICES.md', 'LICENSE.txt'];
// prepare-resources writes this one anew, from the pinned downloads.
const REWRITTEN_RESOURCES = new Set(['legal/FFMPEG-COMPLIANCE.json']);

function listTrackedFiles(repoRoot, pathspecs) {
  const files = execFileSync('git', ['ls-files', '-z', '--', ...pathspecs], {
    cwd: repoRoot,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  }).split('\0').filter(Boolean);
  if (files.length === 0) throw new Error(`Git lists no files for ${pathspecs.join(', ')} in ${repoRoot}`);
  return files;
}

/** The place below resources/ of a file that extraResources copies. */
function resourcePathOf(file) {
  return /^(?:backend|legal)\//.test(file) ? file : `legal/${file}`;
}

function sha256(bytes) {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

/** The builder writes package.json anew without the build settings, so only what starts the app is compared. */
function findManifestProblems(packaged, repoRoot) {
  if (!packaged) return ['missing: app.asar/package.json'];
  const expected = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
  let manifest = null;
  try {
    manifest = JSON.parse(packaged.toString('utf8'));
  } catch {
    // Not JSON: every value differs.
  }
  return ['main', 'version']
    .filter((key) => manifest?.[key] !== expected[key])
    .map((key) => `differs: app.asar/package.json (${key})`);
}

/**
 * @param {object} options
 * @param {string} options.asarPath a readable app.asar
 * @param {(relativePath: string) => Buffer|null} options.readResource reads a file below resources/
 * @returns {string[]} one line for each file that is missing or differs
 */
function findPackagedAppCodeProblems({ asarPath, readResource, repoRoot = REPO_ROOT }) {
  const problems = [];
  const compare = (label, file, packaged) => {
    if (!packaged) problems.push(`missing: ${label}`);
    else if (sha256(packaged) !== sha256(fs.readFileSync(path.join(repoRoot, file)))) problems.push(`differs: ${label}`);
  };

  if (!asarPath || !fs.existsSync(asarPath)) {
    problems.push('missing: app.asar');
  } else {
    const readPacked = (file) => {
      try {
        return extractFile(asarPath, path.join(...file.split('/')));
      } catch {
        return null; // Not in the archive, or the archive is cut off.
      }
    };
    uncache(asarPath);
    try {
      problems.push(...findManifestProblems(readPacked('package.json'), repoRoot));
      for (const file of listTrackedFiles(repoRoot, ASAR_PATHSPECS)) compare(`app.asar/${file}`, file, readPacked(file));
    } finally {
      uncache(asarPath);
    }
  }

  for (const file of listTrackedFiles(repoRoot, RESOURCE_PATHSPECS)) {
    const resource = resourcePathOf(file);
    const packaged = readResource(resource);
    if (REWRITTEN_RESOURCES.has(resource)) {
      if (!packaged || packaged.length === 0) problems.push(`missing: ${resource}`);
    } else {
      compare(resource, file, packaged);
    }
  }
  return problems;
}

/** The same check for a resources folder on the disk. */
function findPackagedAppCodeProblemsInDir(resourcesDir, { repoRoot = REPO_ROOT } = {}) {
  return findPackagedAppCodeProblems({
    asarPath: path.join(resourcesDir, 'app.asar'),
    readResource: (relativePath) => {
      const file = path.join(resourcesDir, ...relativePath.split('/'));
      return fs.lstatSync(file, { throwIfNoEntry: false })?.isFile() ? fs.readFileSync(file) : null;
    },
    repoRoot,
  });
}

function describePackagedAppCodeProblems(problems) {
  const more = problems.length > 10 ? ` (+${problems.length - 10} more)` : '';
  return `The package does not hold the app of this checkout (${problems.length}): ${problems.slice(0, 10).join('; ')}${more}`;
}

/** Loads every backend module with the packaged Python. Throws with the names of those that do not load. */
function assertPackagedBackendLoads({ pythonPath, backendDir, spawnSyncFn = spawnSync, env = process.env }) {
  const childEnv = Object.fromEntries(Object.entries(env).filter(([key]) => !/^PYTHON/i.test(key)));
  const result = spawnSyncFn(pythonPath, ['-B', BACKEND_PROBE, backendDir], {
    env: {
      ...childEnv,
      AVANEVIS_PACKAGED: '1',
      ORT_DISABLE_TELEMETRY: '1',
      PYTHONDONTWRITEBYTECODE: '1',
      PYTHONNOUSERSITE: '1',
      PYTHONPATH: backendDir,
      PYTHONUTF8: '1',
    },
    encoding: 'utf8',
    timeout: 180000,
  });
  if (result.status !== 0) {
    throw new Error(`The packaged Python cannot load the backend: ${result.stderr || result.stdout || result.error}`);
  }
  return String(result.stdout || '').trim().split(/\r?\n/).pop();
}

module.exports = {
  ASAR_PATHSPECS,
  RESOURCE_PATHSPECS,
  assertPackagedBackendLoads,
  describePackagedAppCodeProblems,
  findPackagedAppCodeProblems,
  findPackagedAppCodeProblemsInDir,
  listTrackedFiles,
  resourcePathOf,
};
