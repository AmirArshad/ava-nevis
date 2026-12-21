#!/usr/bin/env node
'use strict';

/**
 * Perform the move that a manifest describes, so no moved text is ever retyped.
 *
 * Usage: node scripts/apply-move.js <manifest.json> [--dry-run]
 *
 * It cuts the ranges out of their sources and writes them to their targets between
 * `header` and `footer`. The manifest format is in scripts/check-move-only.js.
 * Every file it changes must be the same as on HEAD, because line numbers are those of
 * the parent commit. Then edit only the wiring (require, exports, script tags), run
 * `node scripts/check-move-only.js --worktree` and commit with the manifest.
 */

const fs = require('node:fs');
const path = require('node:path');
const { createGit } = require('./check-move-only');
const { MoveError, applyMove, describe, parseManifest } = require('./lib/move-manifest');

function main(argv) {
  const dryRun = argv.includes('--dry-run');
  const [file, ...rest] = argv.filter((arg) => arg !== '--dry-run');
  if (!file || file.startsWith('-') || rest.length) {
    console.error('Usage: node scripts/apply-move.js <manifest.json> [--dry-run]');
    return 2;
  }
  try {
    const repo = createGit(process.cwd());
    const targets = parseManifest(fs.readFileSync(file, 'utf8'), file);
    const readBase = (name) => repo.show('HEAD', name);
    for (const name of new Set(targets.flatMap((target) => [target.path, ...target.ranges.map((range) => range.source)]))) {
      if (repo.readDisk(name) !== readBase(name)) throw new MoveError(`${name} differs from HEAD. Commit or undo that change first: the line numbers are those of HEAD.`);
    }
    const { outputs, warnings } = applyMove({ targets, readBase });
    for (const target of targets) {
      for (const range of target.ranges) {
        const lines = readBase(range.source).split('\n');
        console.log(`${describe(range)} -> ${target.path}\n    first: ${lines[range.start - 1].trim()}\n    last:  ${lines[range.end - 1].trim()}`);
      }
    }
    for (const warning of warnings) console.log(`NOTE: ${warning}`);
    // New files take the line endings the checkout has.
    const sample = path.join(repo.root, targets[0].ranges[0].source);
    const crlf = fs.readFileSync(sample, 'utf8').includes('\r\n') && !readBase(targets[0].ranges[0].source).includes('\r\n');
    for (const [name, text] of outputs) {
      console.log(`${dryRun ? 'would write' : 'wrote'} ${name} (${text.split('\n').length - 1} lines)`);
      if (dryRun) continue;
      const absolute = path.join(repo.root, name);
      fs.mkdirSync(path.dirname(absolute), { recursive: true });
      fs.writeFileSync(absolute, crlf ? text.replace(/\n/g, '\r\n') : text);
    }
    return 0;
  } catch (error) {
    if (!(error instanceof MoveError)) throw error;
    console.error(`FAILED: ${error.message}`);
    return 1;
  }
}

if (require.main === module) process.exitCode = main(process.argv.slice(2));
