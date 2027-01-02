'use strict';

/**
 * The state objects are shared: the service and the files split from it read and write the
 * same object. A copy would run without an error and miss every later change, so this test
 * allows only `state.name` and passing the object on under its own name.
 */

const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');
const { collectFiles, linkParents, parseJs, walk } = require('../../scripts/lib/js-source');
const { ROOT, readUtf8 } = require('./source-scan-helpers');

const STATE_OBJECTS = new Set(['appState', 'recorderState', 'qaState', 'startAttempt', 'storageState', 'parakeetJobState', 'speakerState', 'attemptState', 'qwen3AsrSetupState', 'chatTurn', 'summarySetupState']);

function isAllowed(node, parent, key) {
  if (parent.type === 'MemberExpression') return key === 'object' || !parent.computed;
  // `{ appState }` both passes the object and unpacks it. A key with its own value is judged by that value.
  // In a pattern that value would unpack the object, or give it another name.
  if (parent.type === 'Property') return parent.shorthand || (key === 'key' && !parent.computed && parent.parent.type !== 'ObjectPattern');
  if (parent.type === 'VariableDeclarator') return key === 'id';
  // `recorderState && recorderState.stopInProgress`
  return parent.type === 'LogicalExpression' && key === 'left' && parent.operator === '&&';
}

function findOtherUses(source, file) {
  const found = [];
  walk(linkParents(parseJs(source, { file })), (node, parent, key) => {
    if (node.type !== 'Identifier' || !STATE_OBJECTS.has(node.name) || isAllowed(node, parent, key)) return;
    found.push(`${file}:${node.loc.start.line} ${node.name}`);
  });
  return found;
}

test('the state objects are only passed on as themselves', () => {
  // app-state.js only creates appState and returns it.
  const files = ['src/main.js', ...['src/main', 'src/ai-addon', 'build/shared'].flatMap((folder) => collectFiles(ROOT, folder, new Set(['.js'])))]
    .filter((file) => file !== 'src/main/app-state.js');
  const sources = files.map((file) => [file, readUtf8(path.join(ROOT, file))]);
  for (const name of STATE_OBJECTS) {
    assert.ok(sources.some(([, source]) => source.includes(`const ${name} =`)), `${name} is gone: update this test`);
  }
  assert.deepEqual(sources.flatMap(([file, source]) => findOtherUses(source, file)), []);
});

test('a copied or renamed state object is found', () => {
  for (const line of [
    'createSession({ qaState: { ...qaState } });',
    'createSession({ qaState: Object.assign({}, qaState) });',
    'createSession({ state: qaState });',
    'createSession(qaState);',
    'const state = qaState;',
    'const { active } = qaState;',
    'function get() { return qaState; }',
    'function step({ qaState: { active } }) {}',
    'const { qaState: state } = context;',
  ]) assert.equal(findOtherUses(line, 'example.js').length, 1, line);
  assert.deepEqual(findOtherUses('const qaState = {}; const { appState } = context; create({ qaState }); qaState.active = null;', 'example.js'), []);
});
