'use strict';

/**
 * Size limits for source files and functions, and the recorded exceptions.
 *
 * tests/js/budgets/<area>.json holds the exceptions of one area, so two people who
 * work on two areas never edit the same file:
 *
 *   {
 *     "covers": "what belongs in this file",
 *     "files": { "src/main.js": 2638 },
 *     "functions": { "startRecording": [363] },
 *     "pythonFunctions": { "main": [275] }
 *   }
 *
 * `files` maps a path to its line count. `functions` (JavaScript) and
 * `pythonFunctions` map a function NAME to the own lengths of the functions with
 * that name that are over the limit, longest first. A name and not a path, so moving
 * a function to another file changes nothing here.
 *
 * Every number is a ratchet. It must equal the size today and may only go down:
 * `node scripts/update-source-budgets.js` lowers and removes entries, and nothing
 * raises them.
 */

const fs = require('node:fs');
const path = require('node:path');
const { collectFiles, listFunctions, parseJs } = require('./js-source');

const FILE_LINE_LIMIT = 1500;
const FUNCTION_LINE_LIMIT = 250;
const BUDGET_DIR = 'tests/js/budgets';
const LOWER_COMMAND = 'node scripts/update-source-budgets.js';
const SOURCE_DIRS = ['src', 'backend', 'scripts', 'swift', 'native', 'build'];
/** Made by the build, not written here. */
const GENERATED_DIRS = ['build/resources'];
const SOURCE_EXTENSIONS = new Set([
  '.js', '.cjs', '.mjs', '.css', '.html', '.py', '.swift', '.rs', '.sh', '.ps1',
]);
const SECTIONS = ['files', 'functions', 'pythonFunctions'];

/**
 * Lines as `wc -l` counts them, plus an unfinished last line. Works on CRLF too.
 * A line of an HTML page that only loads a script or a style sheet does not count:
 * splitting a script adds one such line and must not use up the page's ceiling.
 */
function countLines(text, file = '') {
  const lines = text.split('\n');
  if (lines[lines.length - 1] === '') lines.pop();
  if (!file.endsWith('.html')) return lines.length;
  return lines.filter((line) => !/^\s*(<script\b[^>]*\bsrc=[^>]*><\/script>|<link\b[^>]*\brel="stylesheet"[^>]*>)\s*$/.test(line)).length;
}

function readBudgetFiles(root) {
  const dir = path.join(root, BUDGET_DIR);
  return fs.readdirSync(dir).filter((name) => name.endsWith('.json')).sort().map((name) => {
    const text = fs.readFileSync(path.join(dir, name), 'utf8');
    const data = JSON.parse(text);
    // JSON.parse keeps the last of two equal keys, which would hide one of them.
    const keys = Object.keys(data).length + SECTIONS.reduce((sum, section) => sum + Object.keys(data[section] || {}).length, 0);
    if ((text.match(/"\s*:/g) || []).length !== keys) throw new Error(`${BUDGET_DIR}/${name}: a key is listed twice`);
    for (const key of Object.keys(data)) {
      if (key !== 'covers' && !SECTIONS.includes(key)) throw new Error(`${BUDGET_DIR}/${name}: unknown key "${key}"`);
    }
    return { name, path: path.join(dir, name), data };
  });
}

/** One section of every budget file as a single map. A key in two files is an error. */
function joinSection(budgetFiles, section) {
  const joined = new Map();
  const owner = new Map();
  for (const { name, data } of budgetFiles) {
    for (const [key, value] of Object.entries(data[section] || {})) {
      if (joined.has(key)) throw new Error(`"${key}" is listed in both ${owner.get(key)} and ${name}. Keep it in one of them.`);
      const numbers = section === 'files' ? [value] : value;
      if (!Array.isArray(numbers) || numbers.length === 0 || !numbers.every(Number.isInteger)) {
        throw new Error(`${name}: "${key}" must be ${section === 'files' ? 'a line count' : 'a list of lengths'}`);
      }
      joined.set(key, value);
      owner.set(key, name);
    }
  }
  return joined;
}

function measureFiles(root) {
  const sizes = new Map();
  for (const dir of SOURCE_DIRS) {
    for (const file of collectFiles(root, dir, SOURCE_EXTENSIONS, GENERATED_DIRS)) {
      sizes.set(file, countLines(fs.readFileSync(path.join(root, file), 'utf8'), file));
    }
  }
  return sizes;
}

/** Every JavaScript function under src/ and build/shared/ over the limit. */
function measureLongFunctions(root, limit = FUNCTION_LINE_LIMIT) {
  const out = [];
  for (const file of ['src', 'build/shared'].flatMap((dir) => collectFiles(root, dir, new Set(['.js', '.cjs', '.mjs'])))) {
    const ast = parseJs(fs.readFileSync(path.join(root, file), 'utf8'), {
      file,
      sourceType: file.startsWith('src/renderer/') ? 'script' : 'commonjs',
    });
    for (const item of listFunctions(ast)) {
      if (item.ownLines > limit) {
        out.push({ name: item.name, file, line: item.startLine, ownLines: item.ownLines, totalLines: item.totalLines });
      }
    }
  }
  return out;
}

function compareFiles(sizes, recorded, limit = FILE_LINE_LIMIT) {
  const problems = [];
  for (const [file, size] of sizes) {
    const ceiling = recorded.get(file);
    if (ceiling === undefined) {
      if (size > limit) problems.push(`${file} has ${size} lines, over the limit of ${limit}. Split it.`);
    } else if (size > ceiling) {
      problems.push(`${file} has ${size} lines, over its ceiling of ${ceiling}. Put new code in another file.`);
    } else if (size <= limit) {
      problems.push(`${file} has ${size} lines and no longer needs a ceiling. Run: ${LOWER_COMMAND}`);
    } else if (size < ceiling) {
      problems.push(`${file} has ${size} lines but its ceiling is ${ceiling}. Run: ${LOWER_COMMAND}`);
    }
  }
  for (const file of recorded.keys()) {
    if (!sizes.has(file)) problems.push(`${file} has a ceiling but does not exist. Run: ${LOWER_COMMAND}`);
  }
  return problems;
}

/** Own lengths by name, longest first. */
function groupByName(functions) {
  const byName = new Map();
  for (const item of functions) {
    if (!byName.has(item.name)) byName.set(item.name, []);
    byName.get(item.name).push(item);
  }
  for (const items of byName.values()) items.sort((a, b) => b.ownLines - a.ownLines);
  return byName;
}

function compareFunctions(functions, recorded, limit = FUNCTION_LINE_LIMIT) {
  const problems = [];
  const byName = groupByName(functions);
  for (const [name, items] of byName) {
    const ceilings = [...(recorded.get(name) || [])].sort((a, b) => b - a);
    items.forEach((item, index) => {
      const where = `${name} (${item.file}:${item.line})`;
      const ceiling = ceilings[index];
      if (ceiling === undefined) {
        problems.push(`${where} has ${item.ownLines} own lines, over the limit of ${limit}. Split it.`);
      } else if (item.ownLines > ceiling) {
        problems.push(`${where} has ${item.ownLines} own lines, over its recorded length of ${ceiling}. Move the new code into another function.`);
      } else if (item.ownLines < ceiling) {
        problems.push(`${where} has ${item.ownLines} own lines but ${ceiling} is recorded. Run: ${LOWER_COMMAND}`);
      }
    });
    if (ceilings.length > items.length) {
      problems.push(`${name} is recorded ${ceilings.length} times but only ${items.length} such function is over the limit. Run: ${LOWER_COMMAND}`);
    }
  }
  for (const name of recorded.keys()) {
    if (!byName.has(name)) problems.push(`${name} is recorded but no function with that name is over the limit. Run: ${LOWER_COMMAND}`);
  }
  return problems;
}

module.exports = {
  BUDGET_DIR,
  FILE_LINE_LIMIT,
  FUNCTION_LINE_LIMIT,
  compareFiles,
  compareFunctions,
  countLines,
  groupByName,
  joinSection,
  measureFiles,
  measureLongFunctions,
  readBudgetFiles,
};
