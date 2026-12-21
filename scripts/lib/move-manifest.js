'use strict';

/**
 * The move manifest, and the pure text work behind scripts/check-move-only.js and
 * scripts/apply-move.js. The format is described in scripts/check-move-only.js.
 */

const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { parseJs, walk } = require('./js-source');

const MANIFEST_DIR = 'scripts/move-manifests';

class MoveError extends Error {}

function fail(message) {
  throw new MoveError(message);
}

// ---------------------------------------------------------------------------
// Manifest

function onlyKeys(value, allowed, where) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail(`${where} must be an object`);
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) fail(`${where}: unknown key "${key}" (allowed: ${allowed.join(', ')})`);
  }
}

function checkPath(value, where) {
  if (typeof value !== 'string' || !value || value.includes('\\') || path.posix.isAbsolute(value)
    || path.posix.normalize(value) !== value || value.startsWith('../')) {
    fail(`${where} must be a path from the repository root with forward slashes`);
  }
  return value;
}

function textLines(value, where) {
  if (value === undefined) return [];
  const lines = typeof value === 'string' ? value.split('\n') : value;
  if (!Array.isArray(lines) || !lines.every((line) => typeof line === 'string' && !line.includes('\n'))) {
    fail(`${where} must be a list of lines`);
  }
  return lines;
}

function parseLineRanges(value, where) {
  if (typeof value !== 'string') fail(`${where} must be text such as "120-180, 200-240"`);
  return value.split(',').map((part) => {
    const match = /^\s*(\d+)(?:\s*[-\u2013]\s*(\d+))?\s*$/.exec(part);
    if (!match) fail(`${where}: "${part.trim()}" is not a line range`);
    const start = Number(match[1]);
    const end = Number(match[2] || match[1]);
    if (start < 1 || end < start) fail(`${where}: ${start}-${end} is not a line range`);
    return { start, end };
  });
}

/** Checked targets, each with a flat list of ranges in the order they land. */
function parseManifest(text, name) {
  let data;
  try {
    data = JSON.parse(text);
  } catch (error) {
    fail(`${name} is not valid JSON: ${error.message}`);
  }
  onlyKeys(data, ['description', 'targets'], name);
  if (!Array.isArray(data.targets) || !data.targets.length) fail(`${name}: "targets" must be a list`);
  return data.targets.map((target, targetIndex) => {
    const where = `${name}: targets[${targetIndex}]`;
    onlyKeys(target, ['path', 'insertAfterLine', 'header', 'footer', 'ranges'], where);
    if (target.insertAfterLine !== undefined && !(Number.isInteger(target.insertAfterLine) && target.insertAfterLine >= 0)) {
      fail(`${where}.insertAfterLine must be a line number of the parent commit, or 0 for the top`);
    }
    if (!Array.isArray(target.ranges) || !target.ranges.length) fail(`${where}.ranges must be a list`);
    const ranges = target.ranges.flatMap((range, rangeIndex) => {
      const at = `${where}.ranges[${rangeIndex}]`;
      onlyKeys(range, ['source', 'lines', 'indent', 'before'], at);
      const indent = range.indent === undefined ? 0 : range.indent;
      if (!Number.isInteger(indent)) fail(`${at}.indent must be a number of columns, for example -2`);
      const before = range.before === undefined ? null : textLines(range.before, `${at}.before`);
      return parseLineRanges(range.lines, `${at}.lines`).map((lines, index) => ({
        source: checkPath(range.source, `${at}.source`),
        ...lines,
        indent,
        before: index === 0 ? before : null,
      }));
    });
    return {
      path: checkPath(target.path, `${where}.path`),
      insertAfterLine: target.insertAfterLine,
      header: textLines(target.header, `${where}.header`),
      footer: textLines(target.footer, `${where}.footer`),
      ranges,
    };
  });
}

// ---------------------------------------------------------------------------
// Text

function splitLines(text) {
  if (!text) return [];
  const lines = text.split('\n');
  if (lines[lines.length - 1] === '') lines.pop();
  return lines;
}

const describe = (range) => `${range.source}:${range.start}-${range.end}`;

/** Lines that begin inside a Python string. Follows replacement fields of f-strings. */
function pythonLiteralLines(text) {
  const found = new Set();
  // Frames: string { quote, format }, code { depth } (a replacement field), spec (after its colon).
  const stack = [];
  let line = 1;
  let index = 0;
  const top = () => stack[stack.length - 1];
  while (index < text.length) {
    const frame = top();
    const char = text[index];
    if (char === '\n') {
      line += 1;
      if (frame && frame.type === 'string' && frame.quote.length === 1) stack.pop(); // not valid Python
      else if (frame && frame.type !== 'code') found.add(line);
      index += 1;
    } else if (frame && frame.type !== 'code') {
      const string = frame.type === 'string' ? frame : frame.string;
      if (char === '\\' && !(string.format && /[{}]/.test(text[index + 1] || ''))) {
        if (string.format && !string.raw && text.startsWith('N{', index + 1)) {
          index = text.indexOf('}', index) + 1 || text.length;
        } else {
          if (text[index + 1] === '\n') { line += 1; found.add(line); }
          index += 2;
        }
      } else if (frame.type === 'string' && text.startsWith(frame.quote, index)) {
        stack.pop();
        index += frame.quote.length;
      } else if (string.format && char === '{') {
        if (frame.type === 'string' && text[index + 1] === '{') index += 2;
        else { stack.push({ type: 'code', depth: 0, string }); index += 1; }
      } else if (frame.type === 'spec' && char === '}') {
        stack.pop(); // the spec
        stack.pop(); // its replacement field
        index += 1;
      } else index += 1;
    } else if (char === '#') {
      const end = text.indexOf('\n', index);
      index = end === -1 ? text.length : end;
    } else if (char === '"' || char === "'") {
      const prefix = /(?:^|[^\w])([rRbBuUfFtT]{0,3})$/.exec(text.slice(Math.max(0, index - 4), index));
      const flags = prefix ? prefix[1].toLowerCase() : '';
      const quote = text.startsWith(char.repeat(3), index) ? char.repeat(3) : char;
      stack.push({ type: 'string', quote, format: /[ft]/.test(flags), raw: flags.includes('r') });
      index += quote.length;
    } else {
      if (frame) {
        if ('([{'.includes(char)) frame.depth += 1;
        else if (char === '}' && frame.depth === 0) stack.pop();
        else if (')]}'.includes(char)) frame.depth -= 1;
        else if (char === ':' && frame.depth === 0) stack.push({ type: 'spec', string: frame.string });
      }
      index += 1;
    }
  }
  return found;
}

function jsLiteralLines(text, file) {
  const found = new Set();
  const add = ({ loc }) => { for (let line = loc.start.line + 1; line <= loc.end.line; line += 1) found.add(line); };
  walk(parseJs(text, { file }), (node) => {
    if (node.type === 'TemplateElement' || (node.type === 'Literal' && typeof node.value === 'string')) add(node);
  });
  return found;
}

function cssLiteralLines(text) {
  const found = new Set();
  let line = 1;
  for (const [token] of text.matchAll(/\/\*[\s\S]*?\*\/|"(?:\\[\s\S]|[^"\\\n])*"|'(?:\\[\s\S]|[^'\\\n])*'|\n/g)) {
    const breaks = token.split('\n').length - 1;
    if (token[0] === '"' || token[0] === "'") for (let offset = 1; offset <= breaks; offset += 1) found.add(line + offset);
    line += breaks;
  }
  return found;
}

/**
 * Lines (from 1) that begin inside a string that spans lines. Their leading spaces
 * are part of the value, so they are never re-indented.
 */
function literalLines(text, file) {
  if (file.endsWith('.py')) return pythonLiteralLines(text);
  if (/\.[cm]?js$/.test(file)) return jsLiteralLines(text, file);
  if (file.endsWith('.css')) return cssLiteralLines(text);
  return fail(`${file}: "indent" is only supported for JavaScript, Python and CSS`);
}

/** The lines a range must have in its target. */
function movedLines(range, sourceText) {
  const lines = splitLines(sourceText);
  if (range.end > lines.length) fail(`${describe(range)} ends after the last line (${lines.length}) of the file on the parent commit`);
  const moved = lines.slice(range.start - 1, range.end);
  if (!range.indent) return moved;
  const literal = literalLines(sourceText, range.source);
  return moved.map((line, offset) => {
    const number = range.start + offset;
    if (literal.has(number) || !line.trim()) return line;
    if (range.indent > 0) return ' '.repeat(range.indent) + line;
    if (line.slice(0, -range.indent).trim()) {
      fail(`${range.source}:${number} is indented by less than ${-range.indent} columns, so the block cannot be moved out by ${-range.indent}`);
    }
    return line.slice(-range.indent);
  });
}

function checkOverlaps(targets) {
  const bySource = new Map();
  for (const range of targets.flatMap((target) => target.ranges)) {
    if (!bySource.has(range.source)) bySource.set(range.source, []);
    bySource.get(range.source).push(range);
  }
  for (const ranges of bySource.values()) {
    ranges.sort((a, b) => a.start - b.start);
    for (let index = 1; index < ranges.length; index += 1) {
      if (ranges[index].start <= ranges[index - 1].end) fail(`${describe(ranges[index - 1])} and ${describe(ranges[index])} overlap`);
    }
  }
  return bySource;
}

const cutLines = (lines, ranges) => lines.filter((_line, index) => !ranges.some((range) => index + 1 >= range.start && index + 1 <= range.end));

// ---------------------------------------------------------------------------
// Checking

/** Finds `block` in `lines` at or after `from`. -1 when it is not there as one piece. */
function findBlock(lines, block, from) {
  for (let start = from; start + block.length <= lines.length; start += 1) {
    let offset = 0;
    while (offset < block.length && lines[start + offset] === block[offset]) offset += 1;
    if (offset === block.length) return start;
  }
  return -1;
}

/** Explains a block that is not in the target: the first line that differs at the best position. */
function explainMissing(range, block, target, lines, from) {
  if (findBlock(lines, block, 0) !== -1) {
    return `${describe(range)} is in ${target} but not in the order of the manifest`;
  }
  let best = { score: 0, start: 0 };
  for (let start = Math.max(0, from - block.length); start < lines.length; start += 1) {
    let score = 0;
    for (let offset = 0; offset < block.length && start + offset < lines.length; offset += 1) {
      if (block[offset].trim() && lines[start + offset].trim() === block[offset].trim()) score += 1;
    }
    if (score > best.score) best = { score, start };
  }
  if (!best.score) return `${describe(range)} is not in ${target}`;
  let offset = 0;
  while (lines[best.start + offset] === block[offset]) offset += 1;
  const got = lines[best.start + offset];
  const wanted = block[offset];
  const hint = got !== undefined && got.trim() === wanted.trim()
    ? ` Only the indentation differs: set "indent" of the range (now ${range.indent})${/^\s*$/.test(got) ? '' : ', and keep lines inside a multi-line string as they were'}.`
    : '';
  return `${describe(range)} is not in ${target} unchanged.${hint}\n`
    + `      moved from ${range.source}:${range.start + offset}: ${JSON.stringify(wanted)}\n`
    + `      found at   ${target}:${best.start + offset + 1}: ${got === undefined ? '(end of file)' : JSON.stringify(got)}`;
}

/** Line changes from `before` to `after` as [{ sign, line, text }], numbered in each file. */
function diffLines(before, after) {
  let prefix = 0;
  while (prefix < before.length && prefix < after.length && before[prefix] === after[prefix]) prefix += 1;
  if (prefix === before.length && prefix === after.length) return [];
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-move-'));
  try {
    const write = (name, lines) => {
      const file = path.join(dir, name);
      fs.writeFileSync(file, lines.map((line) => `${line}\n`).join(''));
      return file;
    };
    let output = '';
    try {
      output = execFileSync('git', [
        '-c', 'core.autocrlf=false', '-c', 'core.safecrlf=false', 'diff', '--no-index', '--no-ext-diff', '--no-textconv',
        '--no-color', '--text', '-U0', '--', write('before', before), write('after', after),
      ], { encoding: 'utf8', maxBuffer: 1 << 28, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (error) {
      if (error.status !== 1) throw error; // 1 only says that the files differ
      output = error.stdout;
    }
    const changes = [];
    let oldLine = 0;
    let newLine = 0;
    let inHunk = false;
    for (const row of output.split('\n')) {
      const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(row);
      if (hunk) {
        oldLine = Number(hunk[1]);
        newLine = Number(hunk[2]);
        inHunk = true;
      } else if (inHunk && row[0] === '-') {
        changes.push({ sign: '-', line: oldLine, text: row.slice(1) });
        oldLine += 1;
      } else if (inHunk && row[0] === '+') {
        changes.push({ sign: '+', line: newLine, text: row.slice(1) });
        newLine += 1;
      }
    }
    return changes;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const solid = (lines) => lines.map((line) => line.trim()).filter(Boolean);
/** False for brackets, and for the lines of a name list such as `fs,` or `path: nodePath,`. */
const saysSomething = (line) => !/^(?:[\w$]+(?:\s*:\s*[\w$.]+)?,?|[^\w$]*)$/.test(line);

function countSequence(lines, sequence) {
  const text = `\n${lines.join('\n')}\n`;
  const wanted = `\n${sequence.join('\n')}\n`;
  let count = 0;
  for (let at = text.indexOf(wanted); at !== -1; at = text.indexOf(wanted, at + 1)) count += 1;
  return count;
}

/**
 * Reasons to believe that a moved range was copied and not only moved. `before` is the
 * file without its moved ranges, `after` the committed file without the moved blocks.
 */
function findCopies(file, before, after, changes, blocks) {
  const problems = [];
  const oldLines = solid(before);
  const newLines = solid(after);
  const added = changes.filter((change) => change.sign === '+' && change.text.trim());
  for (const { range, block } of blocks) {
    const wanted = solid(block);
    if (!wanted.some(saysSomething)) continue;
    if (countSequence(newLines, wanted) > countSequence(oldLines, wanted)) {
      problems.push(`${describe(range)} was moved, but a copy of it is in ${file}`);
      continue;
    }
    // Part of a range: consecutive added lines that are consecutive in the range too.
    const positions = new Map();
    wanted.forEach((line, index) => {
      if (!positions.has(line)) positions.set(line, []);
      positions.get(line).push(index);
    });
    let runs = new Map(); // index in the range of the last matched line -> { length, telling, start }
    let best = null;
    added.forEach((change, index) => {
      const next = new Map();
      const previous = added[index - 1];
      const joined = previous && !after.slice(previous.line, change.line - 1).some((line) => line.trim());
      for (const position of positions.get(change.text.trim()) || []) {
        const run = (joined && runs.get(position - 1)) || { length: 0, telling: 0, start: change.line };
        const grown = { length: run.length + 1, telling: run.telling + (saysSomething(change.text.trim()) ? 1 : 0), start: run.start };
        next.set(position, grown);
        if (grown.length >= 4 && grown.telling >= 3 && (!best || grown.length > best.length)) best = grown;
      }
      runs = next;
    });
    if (best) problems.push(`${describe(range)} was moved, but ${best.length} of its lines are also in ${file} from line ${best.start}`);
  }
  return problems;
}

/**
 * Checks one commit. `readBase(path)` and `readNew(path)` give the text of a file before
 * and after it, or null. `changedFiles` lists every file the commit touches.
 */
function checkMove({ targets, readBase, readNew, changedFiles }) {
  const problems = [];
  const bySource = checkOverlaps(targets);
  const incoming = new Map();
  const blocks = [];
  for (const target of targets) {
    for (const range of target.ranges) {
      const text = readBase(range.source);
      if (text === null) fail(`${range.source} does not exist on the parent commit`);
      const item = { range, target: target.path, block: movedLines(range, text) };
      blocks.push(item);
      if (!incoming.has(target.path)) incoming.set(target.path, []);
      incoming.get(target.path).push(item);
    }
  }

  const moves = [];
  const wiring = [];
  const otherFiles = [];
  const files = [...new Set([...bySource.keys(), ...incoming.keys(), ...changedFiles])].sort();
  for (const file of files) {
    const involved = bySource.has(file) || incoming.has(file);
    if (!involved && !/^(src|backend)\//.test(file)) {
      if (!file.startsWith(`${MANIFEST_DIR}/`)) otherFiles.push(file);
      continue;
    }
    const newText = readNew(file);
    const before = cutLines(splitLines(readBase(file)), bySource.get(file) || []);
    const committed = splitLines(newText);
    const taken = new Set();
    let cursor = 0;
    for (const item of incoming.get(file) || []) {
      const start = findBlock(committed, item.block, cursor);
      if (start === -1) {
        problems.push(explainMissing(item.range, item.block, file, committed, cursor));
        continue;
      }
      cursor = start + item.block.length;
      for (let index = start; index < cursor; index += 1) taken.add(index);
      moves.push({ range: item.range, target: file, start: start + 1, end: cursor });
    }
    const numbers = [];
    const rest = committed.filter((_line, index) => !taken.has(index) && numbers.push(index + 1));
    const changes = diffLines(before, rest);
    problems.push(...findCopies(file, before, rest, changes, blocks));
    // Print the line numbers of the committed file, not of the file without its blocks.
    const shown = changes.map((change) => (change.sign === '+' ? { ...change, line: numbers[change.line - 1] } : change));
    if (newText && !newText.endsWith('\n')) shown.push({ sign: '+', line: committed.length, text: '(no newline at the end of the file)' });
    if (shown.length) wiring.push({ file, changes: shown });
  }
  const lines = wiring.flatMap((entry) => entry.changes).filter((change) => change.text.trim());
  return {
    problems,
    moves,
    wiring,
    otherFiles,
    movedLineCount: blocks.reduce((sum, item) => sum + item.block.length, 0),
    added: lines.filter((change) => change.sign === '+').length,
    removed: lines.filter((change) => change.sign === '-').length,
  };
}

// ---------------------------------------------------------------------------
// Applying

/** The new text of every file of the manifest, built from the parent commit's text. */
function applyMove({ targets, readBase }) {
  const bySource = checkOverlaps(targets);
  const warnings = [];
  const inserts = new Map();
  for (const target of targets) {
    const base = splitLines(readBase(target.path));
    const after = target.insertAfterLine === undefined ? base.length : target.insertAfterLine;
    if (after > base.length) fail(`${target.path}: insertAfterLine ${after} is after the last line (${base.length})`);
    const block = [...target.header];
    target.ranges.forEach((range, index) => {
      const text = readBase(range.source);
      if (text === null) fail(`${range.source} does not exist`);
      const moved = movedLines(range, text);
      const above = splitLines(text)[range.start - 2] || '';
      if (/^\s*(\/\/|\/\*|\*|#)/.test(above)) warnings.push(`${range.source}:${range.start - 1}, directly above the range ${range.start}-${range.end}, is a comment and stays behind: ${above.trim()}`);
      if (range.before) block.push(...range.before);
      else if (index > 0 && block[block.length - 1].trim() && moved[0].trim()) block.push('');
      block.push(...moved);
    });
    block.push(...target.footer);
    if (!inserts.has(target.path)) inserts.set(target.path, []);
    inserts.get(target.path).push({ after, block });
  }

  const outputs = new Map();
  for (const file of new Set([...bySource.keys(), ...inserts.keys()])) {
    const base = splitLines(readBase(file));
    const cuts = bySource.get(file) || [];
    const added = inserts.get(file) || [];
    const out = [];
    let afterCut = false;
    const insertAt = (line) => {
      for (const { after, block } of added) {
        if (after === line) { out.push(...block); afterCut = false; }
      }
    };
    insertAt(0);
    base.forEach((line, index) => {
      const number = index + 1;
      if (cuts.some((range) => number >= range.start && number <= range.end)) {
        afterCut = true;
      } else {
        // A cut between two blank lines would leave both. Keep one.
        const doubled = afterCut && !line.trim() && (!out.length || !out[out.length - 1].trim());
        if (!doubled) out.push(line);
        afterCut = false;
      }
      insertAt(number);
    });
    outputs.set(file, out.length ? `${out.join('\n')}\n` : '');
  }
  return { outputs, warnings };
}

module.exports = {
  MANIFEST_DIR,
  MoveError,
  applyMove,
  checkMove,
  describe,
  literalLines,
  parseManifest,
};
