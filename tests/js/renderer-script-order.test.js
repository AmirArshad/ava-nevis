'use strict';

/**
 * The order of the renderer scripts. check-free-identifiers.test.js already fails on a tag
 * without a file, a file without a tag and a top-level name declared in two scripts.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const { analyzeScopes, parseJs } = require('../../scripts/lib/js-source');
const { isHelperModule, listAppScripts, listRendererScripts, readRendererFile } = require('./renderer-source-helpers');

function scan({ file, text }) {
  const ast = parseJs(text, { sourceType: 'script', file });
  const { globalScope } = analyzeScopes(ast, { sourceType: 'script' });
  const declared = new Map(globalScope.variables.filter((variable) => variable.defs.length)
    .map((variable) => [variable.name, { file, hoisted: variable.defs[0].type === 'FunctionName', end: variable.defs[0].node.range[1] }]));
  const read = [];
  const visit = (scope) => {
    for (const { identifier } of scope.references) read.push({ name: identifier.name, at: identifier.range[0], line: identifier.loc.start.line });
    // The body of a function runs later. Blocks run while the script loads.
    for (const child of scope.childScopes) if (child.type !== 'function') visit(child);
  };
  visit(globalScope);
  return { file, ast, declared, read };
}

/** Names that a script reads while it loads, before the statement that declares them has run. */
function findEarlyReads(scripts) {
  const scanned = scripts.map(scan);
  const problems = [];
  scanned.forEach(({ file, declared, read }, index) => {
    for (const { name, at, line } of read) {
      const own = declared.get(name);
      const later = scanned.slice(index + 1).find((script) => script.declared.has(name));
      const early = own ? !own.hoisted && at < own.end && !isDeclaration(own, at, name, scanned[index]) : Boolean(later);
      if (early) problems.push(`${file}:${line}:${name}`);
    }
  });
  return problems;
}

/** The write in `const name = value` is a reference too, at the name itself. */
function isDeclaration(own, at, name, { ast }) {
  return ast.body.some((node) => node.type === 'VariableDeclaration' && at >= node.range[0] && at < node.range[1]
    && node.declarations.some((item) => at >= item.id.range[0] && at < item.id.range[1]));
}

const isWrapped = ({ ast }) => ast.body.every((node) => node.type === 'ExpressionStatement');

test('the helper modules load first, then the scripts that share one scope, app.js last', () => {
  const scripts = listRendererScripts();
  const app = listAppScripts();
  assert.deepEqual(scripts, [...scripts.filter(isHelperModule), ...app]);
  assert.equal(app.at(-1), 'app.js');
  for (const file of scripts) {
    // A module by its name but not by its text would be left out of readAppSource().
    assert.equal(isWrapped(scan({ file, text: readRendererFile(file) })), isHelperModule(file), file);
  }
});

test('no script reads a name of a later script, or a later name of its own, while it loads', () => {
  assert.deepEqual(findEarlyReads(listAppScripts().map((file) => ({ file, text: readRendererFile(file) }))), []);
});

test('an early read is found, and a read inside a function is not', () => {
  const find = (...texts) => findEarlyReads(texts.map((text, index) => ({ file: `${index + 1}.js`, text })));
  assert.deepEqual(find('const a = b;', 'const b = 1;'), ['1.js:1:b']);
  assert.deepEqual(find('let { c = b } = {};\nif (window.x) { d(); }', 'let b = 1;\nfunction d() {}'), ['1.js:1:b', '1.js:2:d']);
  assert.deepEqual(find('const a = b;\nconst b = 1;'), ['1.js:1:b']);
  assert.deepEqual(find('const a = 1;\nlet b = a;\nfunction f() { return c + g(); }\nconst h = () => c;', 'const c = b + f();\nfunction g() {}'), []);
});
