#!/usr/bin/env node
'use strict';

/**
 * Verify the Windows packaged-Python build-time trims (Workstream E, L-3).
 *
 *   node scripts/verify-windows-python-trim.js                 # dist/win-unpacked
 *   node scripts/verify-windows-python-trim.js --unpacked <dir> # any unpacked Windows app dir
 *   node scripts/verify-windows-python-trim.js --prepared       # build/resources/python
 *
 * Fails when a required runtime path is missing or a pruned path is present.
 * Path matching ignores case, so it gives the same answer on Windows and on a
 * case-sensitive host inspecting a copied tree.
 */

const path = require('path');
const { findWindowsPythonTrimViolations } = require('../build/windows-python-trim');

const REPO_ROOT = path.join(__dirname, '..');

function parseArgs(argv) {
  let pythonDir = path.join(REPO_ROOT, 'dist', 'win-unpacked', 'resources', 'python');
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--unpacked') {
      const dir = argv[i + 1];
      if (!dir) {
        throw new Error('--unpacked requires a directory');
      }
      pythonDir = path.resolve(dir, 'resources', 'python');
      i += 1;
    } else if (arg === '--prepared') {
      pythonDir = path.join(REPO_ROOT, 'build', 'resources', 'python');
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return { pythonDir };
}

function main(argv = process.argv.slice(2)) {
  const { pythonDir } = parseArgs(argv);
  const violations = findWindowsPythonTrimViolations(pythonDir);
  if (violations.length > 0) {
    process.stderr.write(`[verify-windows-python-trim] FAILED for ${pythonDir} (${violations.length}):\n`);
    for (const violation of violations) {
      process.stderr.write(`  - ${violation}\n`);
    }
    return 1;
  }
  process.stdout.write(`[verify-windows-python-trim] OK: ${pythonDir}\n`);
  return 0;
}

if (require.main === module) {
  try {
    process.exitCode = main();
  } catch (error) {
    process.stderr.write(`[verify-windows-python-trim] ERROR: ${error.message}\n`);
    process.exitCode = 1;
  }
}

module.exports = { main, parseArgs };
