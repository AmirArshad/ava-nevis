#!/usr/bin/env node
'use strict';

/**
 * Every name in the JavaScript under src/ and build/shared/ must resolve to a declaration in scope, a
 * parameter or a known global. It catches a moved function that lost a name, also in
 * an error branch that no test runs.
 *
 * Usage: node scripts/check-free-identifiers.js [--root <dir>]
 *
 * Main side (everything outside src/renderer/, preload.js included): one file, one scope.
 * It also follows names from file to file (scripts/lib/js-connections.js): a name taken
 * from a require must be exported, a name a `create...(context)` or `register...(ipcMain,
 * context)` function reads from its context must be passed, and a name taken from the
 * result must be returned. The parameter has to be called `context` for this.
 * Renderer: the scripts of src/renderer/index.html share one global scope, so a name may
 * be declared at the top level of any of them or attached to window by a helper module.
 * A name declared at the top level of two scripts is reported as well, because the later
 * function silently wins and two `let` or `const` stop the second script.
 *
 * A function name that one scope has twice is reported: the second silently replaces the first.
 *
 * `typeof name` is held to the same rule. A lost name behind a typeof guard would
 * otherwise turn a feature off without an error.
 *
 * Prints file:line:name and exits 1 on any finding. If a reported name really is a
 * global of the platform, add it to the list below.
 */

const fs = require('node:fs');
const path = require('node:path');
const { checkConnections } = require('./lib/js-connections');
const { analyzeScopes, collectFiles, listScriptTags, parseJs, walk } = require('./lib/js-source');

const LANGUAGE_GLOBALS = [
  'Array', 'Atomics', 'BigInt', 'Boolean', 'Date', 'Error', 'Float32Array', 'Infinity', 'Int32Array', 'Intl', 'JSON',
  'Map', 'Math', 'NaN', 'Number', 'Object', 'Promise', 'Proxy', 'RangeError', 'RegExp', 'Set', 'SharedArrayBuffer', 'String',
  'Symbol', 'SyntaxError', 'TypeError', 'Uint32Array', 'Uint8Array', 'WeakMap', 'WeakSet', 'decodeURIComponent',
  'encodeURIComponent', 'globalThis', 'isNaN', 'parseFloat', 'parseInt', 'undefined',
  // Not part of the language, but the same in Node and in the browser.
  'AbortController', 'AbortSignal', 'TextDecoder', 'TextEncoder', 'URL', 'clearInterval', 'clearTimeout', 'console',
  'queueMicrotask', 'setInterval', 'setTimeout', 'structuredClone',
];

const NODE_GLOBALS = ['Buffer', '__dirname', '__filename', 'clearImmediate', 'exports', 'module', 'process', 'require', 'setImmediate'];

const BROWSER_GLOBALS = [
  'Audio', 'CSS', 'Event', 'IntersectionObserver', 'MutationObserver', 'Option', 'ResizeObserver', 'alert', 'cancelAnimationFrame', 'confirm', 'document',
  'getComputedStyle', 'localStorage', 'navigator', 'performance', 'requestAnimationFrame', 'sessionStorage', 'window',
];

/** Helper modules are wrapped and also run in Node, for their unit tests. */
const WRAPPED_MODULE_GLOBALS = ['module', 'require'];

/**
 * Names app.js reads behind a typeof guard although no script defines them, so the
 * fallback always runs. Recorded, not approved. Remove an entry with its last use.
 */
const GUARDED_MISSING = [
  'formatEtaForProgress',
  'formatSpeedForProgress',
];

/**
 * Names lost between two files today, as `file:name`. Each one is a defect that waits
 * for its own fix. Remove the entry with the fix, and change the path when the code moves.
 */
const KNOWN_LOST = [];

const RENDERER_DIR = 'src/renderer';
const PAGE = `${RENDERER_DIR}/index.html`;
const GLOBAL_OBJECTS = new Set(['window', 'globalThis', 'self', 'root']);

function scan(text, file, sourceType) {
  const ast = parseJs(text, { sourceType, file });
  const { globalScope, scopes } = analyzeScopes(ast, { sourceType });
  // In a script the top-level names are properties of the global scope, and the analyser
  // leaves references to them open.
  const declared = globalScope.variables.filter((variable) => variable.defs.length);
  const own = new Set(declared.map((variable) => variable.name));
  return {
    file,
    ast,
    declared: declared.map((variable) => ({ name: variable.name, line: variable.identifiers[0].loc.start.line })),
    open: globalScope.through
      .filter((reference) => !own.has(reference.identifier.name))
      .map(({ identifier }) => ({ name: identifier.name, line: identifier.loc.start.line })),
    twice: scopes.flatMap((scope) => scope.variables).flatMap((variable) => variable.defs
      .filter((definition) => definition.node.type === 'FunctionDeclaration' && definition.type === 'FunctionName')
      .slice(1)
      .map(({ name }) => finding(file, name.loc.start.line, name.name, 'is a function that this scope already has; the later one wins'))),
  };
}

const finding = (file, line, name, reason) => ({ file, line, name, reason });

function checkMainFile(text, file) {
  const known = new Set([...LANGUAGE_GLOBALS, ...NODE_GLOBALS]);
  const { open, twice } = scan(text, file, 'commonjs');
  return [
    ...open.filter(({ name }) => !known.has(name)).map(({ name, line }) => finding(file, line, name, 'is not declared')),
    ...twice,
  ];
}

/** `scripts` is [{ file, text }] in the order the page loads them. */
function checkRendererScripts(scripts, { guardedMissing = [] } = {}) {
  const findings = [];
  const shared = new Set([...LANGUAGE_GLOBALS, ...BROWSER_GLOBALS]);
  const owner = new Map();
  const scanned = scripts.map(({ file, text }) => scan(text, file, 'script'));
  for (const { file, ast, declared, twice } of scanned) {
    findings.push(...twice);
    for (const { name, line } of declared) {
      if (owner.has(name)) findings.push(finding(file, line, name, `is also declared in ${owner.get(name)}`));
      else owner.set(name, file);
      shared.add(name);
    }
    walk(ast, (node) => {
      if (node.type === 'AssignmentExpression' && node.left.type === 'MemberExpression' && !node.left.computed
        && node.left.object.type === 'Identifier' && GLOBAL_OBJECTS.has(node.left.object.name)) {
        shared.add(node.left.property.name);
      }
    });
  }
  const unused = new Set(guardedMissing);
  for (const { file, ast, open } of scanned) {
    const wrapped = ast.body.every((node) => node.type === 'ExpressionStatement');
    for (const { name, line } of open) {
      if (shared.has(name) || (wrapped && WRAPPED_MODULE_GLOBALS.includes(name))) continue;
      if (guardedMissing.includes(name)) unused.delete(name);
      else findings.push(finding(file, line, name, 'is not declared in any script of the page'));
    }
  }
  for (const name of unused) findings.push(finding('scripts/check-free-identifiers.js', 0, name, 'is listed in GUARDED_MISSING but no longer needed there'));
  return findings;
}

function checkTree(root, { guardedMissing = GUARDED_MISSING, knownLost = KNOWN_LOST } = {}) {
  const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');
  const all = ['src', 'build/shared'].flatMap((dir) => collectFiles(root, dir, new Set(['.js', '.cjs', '.mjs'])));
  const renderer = all.filter((file) => file.startsWith(`${RENDERER_DIR}/`));
  const main = all.filter((file) => !renderer.includes(file));
  const tags = listScriptTags(read(PAGE))
    .filter((source) => !source.startsWith('../../node_modules/'))
    .map((source) => path.posix.join(RENDERER_DIR, source));
  const texts = new Map(all.map((file) => [file, read(file)]));
  const findings = main.flatMap((file) => checkMainFile(texts.get(file), file));
  const lost = checkConnections(texts, main);
  const isKnown = (item) => knownLost.includes(`${item.file}:${item.name}`);
  findings.push(...lost.filter((item) => !isKnown(item)));
  for (const known of knownLost) {
    if (!lost.some((item) => `${item.file}:${item.name}` === known)) findings.push(finding('scripts/check-free-identifiers.js', 0, known, 'is listed in KNOWN_LOST but no longer needed there'));
  }
  for (const file of tags) if (!renderer.includes(file)) findings.push(finding(PAGE, 0, file, 'is loaded but does not exist'));
  for (const file of renderer) if (!tags.includes(file)) findings.push(finding(PAGE, 0, file, 'exists but has no script tag, so it is not checked'));
  const scripts = tags.filter((file) => renderer.includes(file)).map((file) => ({ file, text: read(file) }));
  findings.push(...checkRendererScripts(scripts, { guardedMissing }));
  return { findings, files: main.length + scripts.length };
}

function main(argv) {
  const root = argv.length === 2 && argv[0] === '--root' ? path.resolve(argv[1]) : path.resolve(__dirname, '..');
  if (argv.length && argv[0] !== '--root') {
    console.error('Usage: node scripts/check-free-identifiers.js [--root <dir>]');
    return 2;
  }
  const { findings, files } = checkTree(root);
  for (const { file, line, name, reason } of findings) console.error(`${file}:${line}:${name} ${reason}`);
  console.log(findings.length ? `${findings.length} problem(s) in ${files} files` : `Every name resolves in ${files} files`);
  return findings.length ? 1 : 0;
}

if (require.main === module) process.exitCode = main(process.argv.slice(2));

module.exports = { checkMainFile, checkRendererScripts, checkTree };
