'use strict';

/**
 * Shared parsing helpers for the source checks: the function length budget,
 * the free-identifier check, the move check and the state-object tools.
 * Development only. Nothing under src/ may require this file.
 */

const fs = require('node:fs');
const path = require('node:path');
const acorn = require('acorn');
const eslintScope = require('eslint-scope');

const ECMA_VERSION = 2025;
const FUNCTION_TYPES = new Set(['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression']);

/** Folders that never hold source, wherever they sit. */
const SKIPPED_DIRS = new Set(['node_modules', '__pycache__', '.build', 'target', 'vendor', '.git']);

/** Every file under `dir` with one of `extensions`, as sorted `/` paths relative to `root`, without the `skipped` folders. */
function collectFiles(root, dir, extensions, skipped = []) {
  const out = [];
  const walk = (relative) => {
    const absolute = path.join(root, relative);
    if (!fs.existsSync(absolute)) return;
    for (const entry of fs.readdirSync(absolute, { withFileTypes: true })) {
      const child = `${relative}/${entry.name}`;
      if (entry.isDirectory()) {
        if (!SKIPPED_DIRS.has(entry.name) && !skipped.includes(child)) walk(child);
      } else if (entry.isFile() && extensions.has(path.extname(entry.name).toLowerCase())) {
        out.push(child);
      }
    }
  };
  walk(dir);
  return out.sort();
}

/** `script` for a classic browser script, `commonjs` for a Node file. */
function parseJs(text, { sourceType = 'commonjs', file = 'source', onToken, onComment } = {}) {
  try {
    return acorn.parse(text, {
      ecmaVersion: ECMA_VERSION,
      sourceType,
      allowHashBang: true,
      locations: true,
      ranges: true,
      onToken,
      onComment,
    });
  } catch (error) {
    if (error instanceof SyntaxError) {
      error.message = `${file}: ${error.message}`;
    }
    throw error;
  }
}

function analyzeScopes(ast, { sourceType = 'commonjs' } = {}) {
  return eslintScope.analyze(ast, { ecmaVersion: 2024, sourceType });
}

const isNode = (value) => Boolean(value) && typeof value === 'object' && typeof value.type === 'string';

/** Child nodes in source order of the fields, each with the field name. */
function childNodes(node) {
  const out = [];
  for (const key of Object.keys(node)) {
    if (key === 'loc' || key === 'range') continue;
    const value = node[key];
    if (Array.isArray(value)) {
      for (const item of value) if (isNode(item)) out.push([item, key]);
    } else if (isNode(value)) {
      out.push([value, key]);
    }
  }
  return out;
}

/** Depth-first walk. `enter(node, parent, key)` may return false to skip the children. */
function walk(root, enter) {
  const visit = (node, parent, key) => {
    if (enter(node, parent, key) === false) return;
    for (const [child, childKey] of childNodes(node)) visit(child, node, childKey);
  };
  visit(root, null, null);
}

/** Sets `parent` on every node, hidden from code that walks the keys of a node. */
function linkParents(ast) {
  walk(ast, (node, parent) => { Object.defineProperty(node, 'parent', { value: parent, configurable: true }); });
  return ast;
}

function keyName(key, computed) {
  if (!computed && key.type === 'Identifier') return key.name;
  if (key.type === 'PrivateIdentifier') return `#${key.name}`;
  if (key.type === 'Literal') return String(key.value);
  return '[computed]';
}

function targetName(node) {
  if (node.type === 'Identifier') return node.name;
  if (node.type === 'MemberExpression') return keyName(node.property, node.computed);
  return null;
}

function calleeName(node) {
  if (node.type === 'Identifier') return node.name;
  if (node.type === 'MemberExpression') {
    const object = calleeName(node.object);
    return `${object ? `${object}.` : ''}${keyName(node.property, node.computed)}`;
  }
  return '';
}

/**
 * The name a function is listed under: its own name, else the variable, property
 * or method it is given to, else the call it is passed to, for example
 * `ipcMain.handle('start-recording')`. A function that is none of these takes
 * the name of the function around it.
 */
function functionName(node, parent, key, outerName) {
  if (node.id) return node.id.name;
  if (parent) {
    if (parent.type === 'VariableDeclarator' && parent.id.type === 'Identifier') return parent.id.name;
    if (['MethodDefinition', 'Property', 'PropertyDefinition'].includes(parent.type) && key === 'value') {
      return keyName(parent.key, parent.computed);
    }
    if (parent.type === 'AssignmentExpression' || parent.type === 'AssignmentPattern') {
      const name = targetName(parent.left);
      if (name) return name;
    }
    if ((parent.type === 'CallExpression' || parent.type === 'NewExpression') && key === 'arguments') {
      const callee = calleeName(parent.callee) || 'call';
      const first = parent.arguments[0];
      const label = first && first.type === 'Literal' && typeof first.value === 'string' ? `'${first.value}'` : '';
      return `${callee}(${label})`;
    }
  }
  return `${outerName || 'file'}>(anonymous)`;
}

/**
 * Every function of a file with its own length.
 *
 * Own lines = the lines from the first to the last line of the function, minus
 * the lines of every function written directly inside it (counted the same way,
 * first to last line). Methods, accessors, arrow functions and callbacks are all
 * functions. A line that holds a nested function and also text of the outer one
 * belongs to the nested function, so a one-line callback takes its line away.
 * It follows that a wrapper such as `createService(context)` is judged by its own
 * statements only, never by the functions it holds.
 */
function listFunctions(ast) {
  const out = [];
  const visit = (node, parent, key, outer) => {
    let current = outer;
    if (FUNCTION_TYPES.has(node.type)) {
      // A method starts where its key starts, so `async name(` on one line counts once.
      const start = parent && (parent.type === 'MethodDefinition' || (parent.type === 'Property' && (parent.method || parent.kind !== 'init')))
        ? parent.loc.start.line
        : node.loc.start.line;
      current = {
        name: functionName(node, parent, key, outer && outer.name),
        node,
        startLine: start,
        endLine: node.loc.end.line,
        nested: new Set(),
      };
      if (outer) {
        for (let line = start; line <= current.endLine; line += 1) outer.nested.add(line);
      }
      out.push(current);
    }
    for (const [child, childKey] of childNodes(node)) visit(child, node, childKey, current);
  };
  visit(ast, null, null, null);
  return out.map(({ nested, ...rest }) => ({
    ...rest,
    totalLines: rest.endLine - rest.startLine + 1,
    ownLines: rest.endLine - rest.startLine + 1 - nested.size,
  }));
}

/** The scripts of an HTML page in tag order, as paths relative to the page. */
function listScriptTags(html) {
  const withoutComments = html.replace(/<!--[\s\S]*?-->/g, '');
  return [...withoutComments.matchAll(/<script\b[^>]*?\bsrc\s*=\s*["']([^"']+)["'][^>]*>/gi)].map((match) => match[1]);
}

module.exports = {
  FUNCTION_TYPES,
  analyzeScopes,
  childNodes,
  collectFiles,
  linkParents,
  listFunctions,
  listScriptTags,
  parseJs,
  walk,
};
