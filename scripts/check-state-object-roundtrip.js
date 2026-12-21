#!/usr/bin/env node
'use strict';

/**
 * Prove that a commit only turned `let` variables into properties of a state object.
 * Goes with scripts/rewrite-state-object.js.
 *
 * Usage:
 *   node scripts/check-state-object-roundtrip.js <file> --scope <function name | module> --object <name>
 *        [--commit <commit>]
 *
 * Without --commit it compares the working tree with HEAD, with it the commit with its
 * parent. Every `object.name` is read back as the variable it stands for and the parsed
 * trees must be equal. It fails when a read or write was missed, when a local variable
 * with the same name was rewritten, when a first value changed or runs at another time,
 * and when anything else in the file changed. It also runs the free-identifier check on
 * the file. Exit code 0 ok, 1 failed, 2 wrong usage.
 */

const fs = require('node:fs');
const path = require('node:path');
const { checkMainFile } = require('./check-free-identifiers');
const { createGit } = require('./check-move-only');
const { StateObjectError, compare } = require('./lib/state-object');

const USAGE = 'Usage: node scripts/check-state-object-roundtrip.js <file> --scope <function name | module> --object <name> [--commit <commit>]';

function main(argv) {
  const options = {};
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (['--scope', '--object', '--commit'].includes(arg) && argv[index + 1]) options[arg.slice(2)] = argv[index += 1];
    else if (!arg.startsWith('-') && !options.file) options.file = arg;
    else options.bad = true;
  }
  if (options.bad || !options.file || !options.scope || !options.object) {
    console.error(USAGE);
    return 2;
  }
  const repo = createGit(process.cwd());
  // Git gives the long form of the root, and on Windows the current folder can be a short name (RUNNER~1).
  const cwd = fs.realpathSync.native(process.cwd());
  const file = path.relative(repo.root, path.resolve(cwd, options.file)).split(path.sep).join('/');
  const before = repo.show(options.commit ? `${options.commit}^` : 'HEAD', file);
  const after = options.commit ? repo.show(options.commit, file) : repo.readDisk(file);
  if (before === null || after === null) {
    console.error(`FAILED: ${file} must exist before and after`);
    return 1;
  }
  try {
    const { problems, notes, names } = compare(before, after, { scope: options.scope, object: options.object, label: file });
    for (const { line, name, reason } of checkMainFile(after, file)) problems.push(`${file}:${line}:${name} ${reason}`);
    for (const note of notes) console.log(`NOTE: ${note}`);
    for (const problem of problems) console.error(`PROBLEM: ${problem}`);
    console.log(`${problems.length ? 'FAILED' : 'OK'}: ${names.length} variables in ${options.object}`);
    return problems.length ? 1 : 0;
  } catch (error) {
    if (!(error instanceof StateObjectError || error instanceof SyntaxError)) throw error;
    console.error(`FAILED: ${error.message}`);
    return 1;
  }
}

if (require.main === module) process.exitCode = main(process.argv.slice(2));
