#!/usr/bin/env node
'use strict';

/**
 * Turn the shared `let` variables of a Node file into properties of one state object,
 * so that the functions that use them can move to other files.
 *
 * Usage:
 *   node scripts/rewrite-state-object.js <file> --scope <function name | module> --object <name>
 *        [--names a,b,c] [--expand] [--dry-run]
 *
 *   --scope    `module`, or the name of the function whose body holds the lets
 *   --object   the name of the new object. It must not occur anywhere in the file.
 *   --names    only these lets. Default: every let written directly in the scope.
 *   --expand   put the braces of the object on their own lines (two lines more). By
 *              default the file does not grow, so it stays within its size budget.
 *
 * Only reads and writes of exactly those variables change, found by scope and not by
 * name. All other text stays byte for byte the same. The result is checked before it is
 * written. Printed notes are places to read by hand, for example a call `name()` that
 * became `object.name()` and so has another `this`.
 */

const fs = require('node:fs');
const path = require('node:path');
const { StateObjectError, rewrite } = require('./lib/state-object');

const USAGE = 'Usage: node scripts/rewrite-state-object.js <file> --scope <function name | module> --object <name> [--names a,b,c] [--expand] [--dry-run]';

function main(argv) {
  const options = { expand: false, dryRun: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--expand') options.expand = true;
    else if (arg === '--dry-run') options.dryRun = true;
    else if (['--scope', '--object', '--names'].includes(arg) && argv[index + 1]) options[arg.slice(2)] = argv[index += 1];
    else if (!arg.startsWith('-') && !options.file) options.file = arg;
    else options.bad = true;
  }
  if (options.bad || !options.file || !options.scope || !options.object) {
    console.error(USAGE);
    return 2;
  }
  if (/(^|[\\/])src[\\/]renderer[\\/]/.test(path.resolve(options.file))) {
    console.error('FAILED: renderer scripts share their variables already, and this tool sees one file only.');
    return 1;
  }
  try {
    const text = fs.readFileSync(options.file, 'utf8');
    const result = rewrite(text, {
      scope: options.scope,
      object: options.object,
      names: options.names ? options.names.split(',').map((name) => name.trim()).filter(Boolean) : null,
      expand: options.expand,
      label: options.file,
    });
    if (!options.dryRun) fs.writeFileSync(options.file, result.text);
    console.log(`${options.dryRun ? 'would move' : 'moved'} ${result.names.length} variables of ${options.file} into ${options.object}: ${result.names.join(', ')}`);
    for (const note of result.notes) console.log(`NOTE (line before the rewrite) ${note}`);
    return 0;
  } catch (error) {
    if (!(error instanceof StateObjectError)) throw error;
    console.error(`FAILED: ${error.message}`);
    return 1;
  }
}

if (require.main === module) process.exitCode = main(process.argv.slice(2));
