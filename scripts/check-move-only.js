#!/usr/bin/env node
'use strict';

/**
 * Prove that a commit only moved text, and print every other line it changed.
 *
 * A move commit adds a manifest, scripts/move-manifests/<slice>-<nn>-<name>.json:
 *
 *   {
 *     "description": "Move the temp-folder helpers out of the service",
 *     "targets": [
 *       {
 *         "path": "src/main/transcription/temp-dirs.js",
 *         "header": ["'use strict';", "", "function createTempDirs(context) {", "  const { fs } = context;", ""],
 *         "ranges": [
 *           { "source": "src/main/transcription-service.js", "lines": "535-640, 700-746" }
 *         ],
 *         "footer": ["", "  return { sweepTempDirs };", "}", "", "module.exports = { createTempDirs };"]
 *       }
 *     ]
 *   }
 *
 *   path             the file the text lands in, new or existing
 *   ranges           what lands there, in this order. A manifest may hold several
 *                    targets, and a target ranges from several sources.
 *     source         the file the text leaves
 *     lines          line ranges, first and last line included, numbered ON THE PARENT COMMIT
 *     indent         columns added (4) or removed (-2) when the block changes its nesting
 *                    depth. Default 0. A line that begins inside a multi-line string keeps
 *                    its text, because its leading spaces are part of the value.
 *     before         lines apply-move.js writes above the range. Default: one blank
 *                    line between two ranges.
 *   header, footer   lines apply-move.js writes around the ranges
 *   insertAfterLine  where apply-move.js puts the block in an existing target, as a line
 *                    of the parent commit (0 is the top). Default: at the end. Start
 *                    `header` with "" for a blank line above the block.
 *
 * `header`, `footer`, `before` and `insertAfterLine` only feed scripts/apply-move.js.
 * This check does not trust them: it prints what the commit really holds.
 *
 * Usage:
 *   node scripts/check-move-only.js [<commit>]           one commit, HEAD by default
 *   node scripts/check-move-only.js --worktree           the working tree against HEAD
 *   node scripts/check-move-only.js --staged             the index against HEAD
 *   node scripts/check-move-only.js --range <base>..<head>
 *                                                        every commit that adds a manifest
 * Options:
 *   --summary            one line per commit, without the wiring lines
 *   --manifest <file>    with --worktree or --staged: use this manifest and not the
 *                        ones that are new since HEAD
 *
 * It fails when moved text differs by one character, lands out of order, is missing in
 * part, or is still in the source or in a second place, and when ranges overlap. All
 * other changed lines under src/ and backend/ are printed as wiring: read them.
 * Exit code 0 ok, 1 failed, 2 wrong usage.
 */

const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { MANIFEST_DIR, MoveError, checkMove, describe, parseManifest } = require('./lib/move-manifest');

function createGit(cwd) {
  const options = { encoding: 'utf8', maxBuffer: 1 << 28, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, LC_ALL: 'C' } };
  const git = (...args) => execFileSync('git', args, { ...options, cwd });
  const root = git('rev-parse', '--show-toplevel').trim();
  const list = (...args) => git(...args).split('\0').filter(Boolean);
  const show = (revision, file) => {
    try {
      return execFileSync('git', ['show', `${revision}:${file}`], { ...options, cwd: root });
    } catch (error) {
      if (/does not exist|exists on disk, but not in|path .* not in/i.test(String(error.stderr))) return null;
      throw error;
    }
  };
  const readDisk = (file) => {
    const absolute = path.join(root, file);
    if (!fs.existsSync(absolute)) return null;
    const text = fs.readFileSync(absolute, 'utf8');
    const base = show('HEAD', file);
    // A checkout with core.autocrlf has CRLF on disk and LF in the commit.
    return base === null || !base.includes('\r') ? text.replace(/\r\n/g, '\n') : text;
  };
  return { git, list, readDisk, root, show };
}

const isManifest = (file) => file.startsWith(`${MANIFEST_DIR}/`) && file.endsWith('.json');

function loadCommit(repo, name) {
  let commit;
  let parents;
  try {
    [commit, ...parents] = repo.git('rev-list', '--parents', '-n', '1', name, '--').trim().split(' ');
  } catch {
    throw new MoveError(`${name} is not a commit`);
  }
  const subject = repo.git('log', '-1', '--format=%h %s', commit).trim();
  if (parents.length !== 1) {
    throw new MoveError(`${subject}: a move is checked against one parent, this commit has ${parents.length}${parents.length ? '' : ' (a root commit, or the edge of a shallow clone)'}`);
  }
  const entries = repo.list('diff', '--no-renames', '--name-status', '-z', parents[0], commit);
  const changed = [];
  for (let index = 0; index < entries.length; index += 2) changed.push({ status: entries[index], file: entries[index + 1] });
  return {
    label: subject,
    manifests: changed.filter(({ status, file }) => status === 'A' && isManifest(file)).map(({ file }) => file),
    changedFiles: changed.map(({ file }) => file),
    readBase: (file) => repo.show(parents[0], file),
    readNew: (file) => repo.show(commit, file),
  };
}

function loadPending(repo, { staged, manifest }) {
  const untracked = staged ? [] : repo.list('ls-files', '--others', '--exclude-standard', '-z', '--full-name', repo.root);
  const args = ['diff', '--no-renames', '-z', ...(staged ? ['--cached'] : [])];
  const changedFiles = [...new Set([...repo.list(...args, '--name-only', 'HEAD'), ...untracked])];
  const isNew = (file) => isManifest(file) && repo.show('HEAD', file) === null;
  return {
    label: staged ? 'the index against HEAD' : 'the working tree against HEAD',
    manifests: manifest
      ? [path.relative(repo.root, path.resolve(manifest)).split(path.sep).join('/')]
      : changedFiles.filter((file) => isNew(file) && (staged || fs.existsSync(path.join(repo.root, file)))),
    changedFiles,
    readBase: (file) => repo.show('HEAD', file),
    readNew: staged ? (file) => repo.show('', file) : repo.readDisk,
  };
}

function checkChange(change) {
  if (!change.manifests.length) throw new MoveError(`${change.label}: no new manifest in ${MANIFEST_DIR}/`);
  const targets = change.manifests.flatMap((file) => {
    const text = change.readNew(file);
    if (text === null) throw new MoveError(`${file} does not exist`);
    return parseManifest(text, file);
  });
  return checkMove({ ...change, targets });
}

function printResult(change, result, summary) {
  const counts = `${result.movedLineCount} lines moved, wiring +${result.added} -${result.removed}`;
  const state = result.problems.length ? 'FAILED' : 'OK';
  if (summary) {
    console.log(`${state}  ${change.label}  [${change.manifests.map((file) => path.posix.basename(file)).join(', ')}]  ${counts}`);
  } else {
    console.log(`${change.label}\n  manifest: ${change.manifests.join(', ')}\n\nMoved:`);
    for (const move of result.moves) console.log(`  ${describe(move.range)} -> ${move.target}:${move.start}-${move.end}${move.range.indent ? ` (indent ${move.range.indent})` : ''}`);
    console.log('\nWiring, to be read by the reviewer (- is numbered in the parent without the moved lines):');
    if (!result.wiring.length) console.log('  none');
    for (const { file, changes } of result.wiring) {
      const blank = (sign) => changes.filter((item) => item.sign === sign && !item.text.trim()).length;
      console.log(`  ${file}`);
      for (const item of changes) if (item.text.trim()) console.log(`    ${item.sign}${String(item.line).padStart(6)} | ${item.text}`);
      if (blank('+') || blank('-')) console.log(`    (blank lines: +${blank('+')} -${blank('-')})`);
    }
    if (result.otherFiles.length) console.log(`\nAlso changed, not shown:\n  ${result.otherFiles.join('\n  ')}`);
    console.log('');
  }
  for (const problem of result.problems) console.error(`  PROBLEM: ${problem}`);
  if (!summary) console.log(`${state}: ${counts}`);
}

function parseArguments(argv) {
  const options = { mode: 'commit', commit: 'HEAD', summary: false, manifest: null, range: null };
  let positional = 0;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const value = () => {
      index += 1;
      if (argv[index] === undefined) throw new RangeError(`${arg} needs a value`);
      return argv[index];
    };
    if (arg === '--worktree' || arg === '--staged') options.mode = arg.slice(2);
    else if (arg === '--summary') options.summary = true;
    else if (arg === '--manifest') options.manifest = value();
    else if (arg === '--range') { options.mode = 'range'; options.range = value(); }
    else if (arg.startsWith('-') || positional) throw new RangeError(`unknown argument ${arg}`);
    else { options.commit = arg; positional += 1; }
  }
  if (options.range && !/^[^.].*\.\.[^.]/.test(options.range)) throw new RangeError('--range needs <base>..<head>');
  if (positional && options.mode !== 'commit') throw new RangeError('a commit cannot be combined with another mode');
  if (options.manifest && !['worktree', 'staged'].includes(options.mode)) throw new RangeError('--manifest needs --worktree or --staged');
  return options;
}

function main(argv, cwd = process.cwd()) {
  let options;
  try {
    options = parseArguments(argv);
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    console.error(`${error.message}\nUsage: node scripts/check-move-only.js [<commit> | --worktree | --staged | --range <base>..<head>] [--summary] [--manifest <file>]`);
    return 2;
  }
  const repo = createGit(cwd);
  const run = (load) => {
    try {
      const change = load();
      const result = checkChange(change);
      printResult(change, result, options.summary);
      return result;
    } catch (error) {
      if (!(error instanceof MoveError)) throw error;
      console.error(`FAILED: ${error.message}`);
      return { problems: [error.message], movedLineCount: 0, added: 0, removed: 0 };
    }
  };

  if (options.mode !== 'range') {
    const load = options.mode === 'commit'
      ? () => loadCommit(repo, options.commit)
      : () => loadPending(repo, { staged: options.mode === 'staged', manifest: options.manifest });
    return run(load).problems.length ? 1 : 0;
  }

  const total = { commits: 0, failed: 0, moved: 0, added: 0, removed: 0 };
  const others = [];
  for (const commit of repo.git('rev-list', '--reverse', '--no-merges', options.range, '--').split('\n').filter(Boolean)) {
    const change = loadCommit(repo, commit);
    if (!change.manifests.length) {
      if (change.changedFiles.some((file) => /^(src|backend)\//.test(file) || isManifest(file))) others.push(change.label);
      continue;
    }
    const result = run(() => change);
    total.commits += 1;
    if (result.problems.length) total.failed += 1;
    total.moved += result.movedLineCount;
    total.added += result.added;
    total.removed += result.removed;
  }
  if (others.length) console.log(`\nCommits that change src/, backend/ or a manifest and are not moves:\n  ${others.join('\n  ')}`);
  console.log(`\n${total.commits} move commits, ${total.failed} failed. ${total.moved} lines moved, wiring +${total.added} -${total.removed}`);
  return total.failed ? 1 : 0;
}

if (require.main === module) process.exitCode = main(process.argv.slice(2));

module.exports = { createGit };
