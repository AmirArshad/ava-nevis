#!/usr/bin/env node
'use strict';

/**
 * Lower the recorded file ceilings and function lengths in tests/js/budgets/ to
 * the sizes of the working tree, and remove entries that are no longer needed.
 *
 * Usage: node scripts/update-source-budgets.js [--check] [--root <dir>]
 *   --check   print what would change, write nothing, exit 1 if anything would
 *
 * It only ever lowers or removes. A file or function that grew, and one that is newly
 * over the limit, is printed and left alone, and the exit code is 1: shorten it.
 */

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const budgets = require('./lib/source-budgets');

function pythonCandidates(root) {
  const local = path.join(root, '.venv', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python');
  return [
    ...(fs.existsSync(local) ? [[local]] : []),
    ...(process.platform === 'win32' ? [['py', '-3.14'], ['python']] : [['python3.14'], ['python3'], ['python']]),
  ];
}

function measureLongPythonFunctions(root) {
  for (const [command, ...args] of pythonCandidates(root)) {
    const result = spawnSync(command, [...args, path.join(__dirname, 'function_lengths.py'), '--root', root, '--over', String(budgets.FUNCTION_LINE_LIMIT)], { encoding: 'utf8' });
    if (!result.error && result.status === 0) return JSON.parse(result.stdout);
  }
  return null;
}

/** The entries of one budget file after lowering, with a line for every change and refusal. */
function lowerEntries(data, { sizes, functions, pythonFunctions }) {
  const next = structuredClone(data);
  const changes = [];
  const refusals = [];
  for (const [file, ceiling] of Object.entries(data.files || {})) {
    const size = sizes.get(file);
    if (size === undefined || size <= budgets.FILE_LINE_LIMIT) {
      delete next.files[file];
      changes.push(`removed ${file} (${size === undefined ? 'the file is gone' : `${size} lines`})`);
    } else if (size < ceiling) {
      next.files[file] = size;
      changes.push(`lowered ${file} ${ceiling} -> ${size}`);
    } else if (size > ceiling) {
      refusals.push(`${file} has ${size} lines, over its ceiling of ${ceiling}`);
    }
  }
  for (const [section, byName] of [['functions', functions], ['pythonFunctions', pythonFunctions]]) {
    if (!byName) continue;
    for (const [name, recorded] of Object.entries(data[section] || {})) {
      const old = [...recorded].sort((a, b) => b - a);
      const now = (byName.get(name) || []).map((item) => item.ownLines);
      if (now.length > old.length || now.some((length, index) => length > old[index])) {
        refusals.push(`${name} has own lengths [${now}], over the recorded [${old}]`);
      } else if (now.length === 0) {
        delete next[section][name];
        changes.push(`removed ${name} (no longer over the limit)`);
      } else if (String(now) !== String(recorded)) {
        next[section][name] = now;
        changes.push(`lowered ${name} [${recorded}] -> [${now}]`);
      }
    }
  }
  return { next, changes, refusals };
}

function main(argv) {
  let check = false;
  let root = path.resolve(__dirname, '..');
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === '--check') check = true;
    else if (argv[index] === '--root' && argv[index + 1]) root = path.resolve(argv[index += 1]);
    else {
      console.error('Usage: node scripts/update-source-budgets.js [--check] [--root <dir>]');
      return 2;
    }
  }

  const files = budgets.readBudgetFiles(root);
  const python = measureLongPythonFunctions(root);
  const measured = {
    sizes: budgets.measureFiles(root),
    functions: budgets.groupByName(budgets.measureLongFunctions(root)),
    pythonFunctions: python && budgets.groupByName(python),
  };
  if (!python) console.error('No Python 3 found: the pythonFunctions entries were not looked at.');

  let changed = 0;
  let refused = 0;
  for (const { name, path: file, data } of files) {
    const { next, changes, refusals } = lowerEntries(data, measured);
    for (const line of changes) console.log(`${name}: ${line}`);
    for (const line of refusals) console.error(`${name}: NOT RAISED: ${line}`);
    changed += changes.length;
    refused += refusals.length;
    if (changes.length && !check) fs.writeFileSync(file, `${JSON.stringify(next, null, 2).replace(/\[\s+([\d,\s]+?)\s+\]/g, (_all, list) => `[${list.replace(/\s+/g, ' ')}]`)}\n`);
  }

  const recorded = (section) => budgets.joinSection(files, section);
  const unlisted = [
    ...[...measured.sizes].filter(([file, size]) => size > budgets.FILE_LINE_LIMIT && !recorded('files').has(file)).map(([file, size]) => `${file} has ${size} lines`),
    ...[...measured.functions.keys()].filter((name) => !recorded('functions').has(name)).map((name) => `${name} is over ${budgets.FUNCTION_LINE_LIMIT} own lines`),
    ...[...(measured.pythonFunctions || new Map()).keys()].filter((name) => !recorded('pythonFunctions').has(name)).map((name) => `${name} is over ${budgets.FUNCTION_LINE_LIMIT} own lines`),
  ];
  for (const line of unlisted) console.error(`NOT ADDED: ${line}`);

  if (!changed) console.log('No entry to lower.');
  return refused || unlisted.length || !python || (check && changed) ? 1 : 0;
}

if (require.main === module) process.exitCode = main(process.argv.slice(2));

module.exports = { lowerEntries };
