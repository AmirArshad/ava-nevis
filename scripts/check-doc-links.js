#!/usr/bin/env node
'use strict';

/**
 * Fails when a tracked Markdown file links to a file of the repo that is not there.
 *
 *   node scripts/check-doc-links.js
 *
 * Reads files only: no network and no packages, so CI runs it without an install. Web links stay with
 * the separate link step, which only warns, because a site can be down for a moment. Not checked:
 * headings (`#...`) and links that leave the repo.
 */

const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const REPO_ROOT = path.join(__dirname, '..');

/** The text without code, with the same number of lines, so that an example is not taken for a link. */
function blankOutCode(markdown) {
  const keepLines = (text) => text.replace(/[^\n]/g, ' ');
  return markdown
    .replace(/^([ \t]*)(```+|~~~+)[^\n]*\n[\s\S]*?(?:^[ \t]*\2[^\n]*$|(?![\s\S]))/gm, keepLines)
    .replace(/<!--[\s\S]*?-->/g, keepLines)
    .replace(/(`+)(?:(?!\1)[^\n]|\n(?!\n))+?\1/g, keepLines);
}

function findLinkTargets(markdown) {
  const text = blankOutCode(markdown);
  const patterns = [
    /\]\(\s*(?:<([^>\n]+)>|((?:[^\s()]|\([^\s()]*\))+))(?:\s+(?:"[^"]*"|'[^']*'))?\s*\)/g, // [text](target "title")
    /^[ \t]{0,3}\[[^\]\n]+\]:[ \t]*(?:<([^>\n]+)>|(\S+))/gm, // [name]: target
    /<(?:a|img|source)\b[^>]*?\s(?:href|src|srcset)=["']([^"'\s]+)["']/gi,
  ];
  return patterns.flatMap((pattern) => [...text.matchAll(pattern)].map((match) => ({
    target: match[1] || match[2],
    line: text.slice(0, match.index).split('\n').length,
  })));
}

function findBrokenDocLinks(repoRoot, trackedFiles) {
  // Compared by name, not by looking on the disk: Windows and macOS would accept a wrong capital letter.
  const known = new Set();
  for (const file of trackedFiles) {
    for (let part = file; part !== '.'; part = path.posix.dirname(part)) known.add(part);
  }
  const broken = [];
  for (const file of trackedFiles.filter((name) => /\.md$/i.test(name))) {
    const fullPath = path.join(repoRoot, file);
    if (!fs.lstatSync(fullPath, { throwIfNoEntry: false })?.isFile()) continue;
    for (const { target, line } of findLinkTargets(fs.readFileSync(fullPath, 'utf8'))) {
      if (/^(?:[a-z][a-z0-9+.-]*:|\/\/|#)/i.test(target)) continue;
      let name = target.replace(/[?#].*$/, '');
      try {
        name = decodeURIComponent(name);
      } catch {
        // A lone % is part of the name.
      }
      const resolved = path.posix.normalize(name.startsWith('/') ? name.slice(1) : path.posix.join(path.posix.dirname(file), name))
        .replace(/\/$/, '');
      if (resolved === '.' || resolved === '..' || resolved.startsWith('../')) continue;
      if (!known.has(resolved)) broken.push(`${file}:${line} ${target}`);
    }
  }
  return broken;
}

function main() {
  const tracked = execFileSync('git', ['ls-files', '-z'], { cwd: REPO_ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
    .split('\0').filter(Boolean);
  const broken = findBrokenDocLinks(REPO_ROOT, tracked);
  for (const entry of broken) console.error(`Broken link: ${entry}`);
  console.log(`[check-doc-links] ${broken.length} broken link(s) to files of the repo.`);
  return broken.length > 0 ? 1 : 0;
}

if (require.main === module) {
  process.exitCode = main();
}

module.exports = { findBrokenDocLinks };
