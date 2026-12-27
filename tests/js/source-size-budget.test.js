'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const budgets = require('../../scripts/lib/source-budgets');
const { lowerEntries } = require('../../scripts/update-source-budgets');

const ROOT = path.resolve(__dirname, '..', '..');

test('no source file is over 1,500 lines or over its recorded ceiling', () => {
  const recorded = budgets.joinSection(budgets.readBudgetFiles(ROOT), 'files');
  const problems = budgets.compareFiles(budgets.measureFiles(ROOT), recorded);
  assert.deepEqual(problems, [], `\n${problems.join('\n')}`);
});

// The files that were too long when the rule began, with the size they had. Only a file that leaves the list, or
// a smaller number, may change this: a new long file or function is split instead.
const HIGHEST = {
  'build/prepare-resources.js': 1631,
  'scripts/benchmarks/v0_5_performance_baseline.js': 2226,
  'scripts/build-msix.js': 1555,
  'src/renderer/index.html': 2484,
  'swift/AudioCaptureHelper/Sources/main.swift': 2038,
};

test('the recorded exceptions only shrink, and no function has one', () => {
  const recorded = budgets.readBudgetFiles(ROOT);
  for (const [file, ceiling] of budgets.joinSection(recorded, 'files')) {
    assert.ok(ceiling <= HIGHEST[file], `${file} is recorded with ${ceiling} lines and may have ${HIGHEST[file] ?? 'no exception'}`);
  }
  for (const section of ['functions', 'pythonFunctions']) {
    assert.deepEqual([...budgets.joinSection(recorded, section).keys()], [], `${section} have no exceptions`);
  }
});

test('a long file is found in every source folder, and not among built files', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-budget-dirs-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const long = ['src/a.js', 'backend/audio/a.py', 'scripts/a.ps1', 'swift/Helper/Sources/main.swift', 'native/cli/src/main.rs', 'build/a.js'];
  for (const file of [...long, 'build/resources/python/a.py', 'native/cli/target/a.rs', 'swift/Helper/.build/a.swift']) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), 'x\n'.repeat(1501));
  }
  const problems = budgets.compareFiles(budgets.measureFiles(root), new Map());
  assert.deepEqual(problems.map((line) => line.split(' ')[0]).sort(), [...long].sort());
});

test('a ceiling fails in both directions and when its file is gone or small enough', () => {
  const compare = (size, ceiling) => budgets.compareFiles(
    new Map(size === null ? [] : [['src/a.js', size]]),
    new Map(ceiling === null ? [] : [['src/a.js', ceiling]]),
  );
  assert.deepEqual(compare(1500, null), []);
  assert.deepEqual(compare(1800, 1800), []);
  assert.match(compare(1501, null)[0], /over the limit of 1500/);
  assert.match(compare(1801, 1800)[0], /over its ceiling of 1800/);
  assert.match(compare(1799, 1800)[0], /its ceiling is 1800\. Run: node scripts\/update-source-budgets\.js/);
  assert.match(compare(1500, 1800)[0], /no longer needs a ceiling.*update-source-budgets/);
  assert.match(compare(null, 1800)[0], /does not exist.*update-source-budgets/);
});

test('lines are counted alike for LF and CRLF, and tags that load a file do not count', () => {
  assert.equal(budgets.countLines('a\nb\n'), 2);
  assert.equal(budgets.countLines('a\r\nb\r\n'), 2);
  assert.equal(budgets.countLines('a\nb'), 2);
  const html = '<head>\n  <link rel="stylesheet" href="a.css" />\r\n  <script src="a.js" defer></script>\n<script>inline()</script>\n</head>\n';
  assert.equal(budgets.countLines(html, 'src/renderer/index.html'), 3);
});

test('an entry listed twice is an error, across files and inside one file', (t) => {
  const file = (name, files) => ({ name, data: { files } });
  assert.throws(
    () => budgets.joinSection([file('a.json', { 'src/x.js': 1600 }), file('b.json', { 'src/x.js': 1700 })], 'files'),
    /listed in both a\.json and b\.json/,
  );
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-budgets-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, budgets.BUDGET_DIR), { recursive: true });
  fs.writeFileSync(path.join(root, budgets.BUDGET_DIR, 'a.json'), '{"files": {"src/x.js": 1600, "src/x.js": 9000}}');
  assert.throws(() => budgets.readBudgetFiles(root), /listed twice/);
});

test('the update script lowers and removes entries and never raises one', () => {
  const item = (ownLines) => ({ ownLines });
  const result = lowerEntries({
    files: { 'src/shrunk.js': 3000, 'src/small.js': 1600, 'src/gone.js': 1700, 'src/grown.js': 1800, 'src/same.js': 1900 },
    functions: { shrunk: [400], small: [300], grown: [280], twice: [500, 260], another: [300] },
    pythonFunctions: { main: [275] },
  }, {
    sizes: new Map([['src/shrunk.js', 2000], ['src/small.js', 1500], ['src/grown.js', 1801], ['src/same.js', 1900]]),
    functions: new Map([
      ['shrunk', [item(390)]], ['grown', [item(281)]], ['twice', [item(499)]], ['another', [item(299), item(251)]],
    ]),
    pythonFunctions: null,
  });
  assert.deepEqual(result.next, {
    files: { 'src/shrunk.js': 2000, 'src/grown.js': 1800, 'src/same.js': 1900 },
    functions: { shrunk: [390], grown: [280], twice: [499], another: [300] },
    pythonFunctions: { main: [275] },
  });
  assert.equal(result.changes.length, 6);
  assert.deepEqual(result.refusals.map((line) => line.split(' ')[0]), ['src/grown.js', 'grown', 'another']);
});
