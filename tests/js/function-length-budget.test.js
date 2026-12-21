'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const budgets = require('../../scripts/lib/source-budgets');
const { listFunctions, parseJs } = require('../../scripts/lib/js-source');

const ROOT = path.resolve(__dirname, '..', '..');

test('no function under src/ has over 250 lines of its own or more than its recorded length', () => {
  const recorded = budgets.joinSection(budgets.readBudgetFiles(ROOT), 'functions');
  const problems = budgets.compareFunctions(budgets.measureLongFunctions(ROOT), recorded);
  assert.deepEqual(problems, [], `\n${problems.join('\n')}`);
});

const own = (source) => Object.fromEntries(listFunctions(parseJs(source)).map((item) => [item.name, item.ownLines]));

test('own lines leave out nested functions, methods and callbacks', () => {
  assert.deepEqual(own([
    'function createService(context) {', // 1
    '  const { fs } = context;', // 2
    '  async function start(', // start 1
    '    options,',
    '  ) {',
    '    return fs;',
    '  }', // start 5
    '  const stop = () => {',
    '    ipc.on("x", () => {',
    '      fs();',
    '    });',
    '  };',
    '  return {', // 3
    '    start,', // 4
    '    get value() {',
    '      return 1;',
    '    },',
    '  };', // 5
    '}', // 6
  ].join('\n')), { createService: 6, start: 5, stop: 2, "ipc.on('x')": 3, value: 3 });
});

test('functions are named after where they are kept or the call they are given to', () => {
  const names = Object.keys(own([
    'const a = function () {};',
    'exports.b = () => {};',
    'class C { d() {} #e() {} static f = () => {}; }',
    "ipcMain.handle('start-recording', async () => {});",
    'function g(h = () => 1) { return () => () => h; }',
    '(function named() {})();',
  ].join('\n')));
  assert.deepEqual(names, [
    'a', 'b', 'd', '#e', 'f', "ipcMain.handle('start-recording')", 'g', 'h', 'g>(anonymous)', 'g>(anonymous)>(anonymous)', 'named',
  ]);
});

test('a length fails in both directions, and functions that share a name are matched by length', () => {
  const item = (name, ownLines, file = 'src/a.js') => ({ name, ownLines, file, line: 1 });
  const compare = (items, recorded) => budgets.compareFunctions(items, new Map(Object.entries(recorded)));
  assert.deepEqual(compare([item('main', 300), item('main', 260, 'src/b.js')], { main: [260, 300] }), []);
  assert.deepEqual(compare([item('main', 300, 'src/moved/elsewhere.js')], { main: [300] }), []);
  assert.match(compare([item('main', 300)], {})[0], /over the limit of 250/);
  assert.match(compare([item('main', 301)], { main: [300] })[0], /over its recorded length of 300/);
  assert.match(compare([item('main', 299)], { main: [300] })[0], /300 is recorded\. Run: node scripts\/update-source-budgets\.js/);
  assert.match(compare([item('main', 300), item('main', 251)], { main: [300] })[0], /has 251 own lines, over the limit/);
  assert.match(compare([item('main', 300)], { main: [300, 260] })[0], /recorded 2 times/);
  assert.match(compare([], { main: [300] })[0], /no function with that name/);
});
