'use strict';

/**
 * Turn the shared `let` variables of a file or a service function into properties of
 * one object, and prove that nothing else changed. The command lines are
 * scripts/rewrite-state-object.js and scripts/check-state-object-roundtrip.js.
 *
 * How a declaration is rewritten:
 *   - The first run of target lets becomes `const <object> = { name: value, ... }` in
 *     place, as far as the values only read things (no call, no other target).
 *   - A later let with a value that does not depend on when it is built (null, a number,
 *     `{}`, `new Map()`, a function) joins that object, with the comments on it.
 *   - Any other let stays where it is as `<object>.name = value;`, so calls run in the
 *     order they do today.
 */

const { FUNCTION_TYPES, analyzeScopes, childNodes, linkParents, listFunctions, parseJs, walk } = require('./js-source');
const { literalLines } = require('./move-manifest');

class StateObjectError extends Error {}

function fail(message) {
  throw new StateObjectError(message);
}

const lineOf = (node) => node.loc.start.line;

/** Parses a file and finds the scope: `module`, or the body of the function with that name. */
function openScope(text, scopeName, label) {
  const comments = [];
  const tokens = [];
  const ast = linkParents(parseJs(text, { file: label, onComment: comments, onToken: tokens }));
  walk(ast, (node) => {
    if (node.type === 'WithStatement' || (node.type === 'CallExpression' && node.callee.type === 'Identifier' && node.callee.name === 'eval')) {
      fail(`${label}:${lineOf(node)} uses eval or with, so names cannot be resolved`);
    }
  });
  const manager = analyzeScopes(ast);
  let container = ast;
  let scope = manager.globalScope.childScopes[0];
  if (scopeName !== 'module') {
    const found = listFunctions(ast).filter((item) => item.name === scopeName);
    if (found.length !== 1) fail(`${label} has ${found.length} functions named ${scopeName}, not one`);
    if (found[0].node.body.type !== 'BlockStatement') fail(`${scopeName} has no body in braces`);
    container = found[0].node.body;
    scope = manager.acquire(found[0].node, true);
  }
  const resolved = new Map();
  for (const item of manager.scopes) {
    for (const reference of item.references) if (reference.resolved) resolved.set(reference.identifier, reference.resolved);
  }
  return { text, ast, comments, tokens, container, scope, resolved };
}

const isGlobal = (file, identifier) => !file.resolved.has(identifier);
const BUILDERS = new Set(['Map', 'Set', 'WeakMap', 'WeakSet', 'AbortController']);

/** True when the value is the same wherever in the scope it is built. */
function isTimeless(file, node) {
  if (!node) return true;
  const all = (items) => items.every((item) => item && isTimeless(file, item));
  switch (node.type) {
    case 'Literal':
    case 'FunctionExpression':
    case 'ArrowFunctionExpression':
      return true;
    case 'Identifier':
      return ['undefined', 'NaN', 'Infinity'].includes(node.name) && isGlobal(file, node);
    case 'TemplateLiteral':
      return node.expressions.length === 0;
    case 'UnaryExpression':
      return node.operator !== 'delete' && isTimeless(file, node.argument);
    case 'ArrayExpression':
      return all(node.elements);
    case 'ObjectExpression':
      return node.properties.every((property) => property.type === 'Property' && !property.computed && isTimeless(file, property.value));
    case 'NewExpression':
      return node.callee.type === 'Identifier' && BUILDERS.has(node.callee.name) && isGlobal(file, node.callee) && all(node.arguments);
    default:
      return false;
  }
}

/** True when the value only reads, and reads none of `isState` while it is built. */
function isQuiet(file, node, isState) {
  if (isTimeless(file, node)) return true;
  if (['CallExpression', 'TaggedTemplateExpression', 'AwaitExpression', 'YieldExpression', 'AssignmentExpression',
    'UpdateExpression', 'ClassExpression', 'ImportExpression', 'SpreadElement'].includes(node.type)) return false;
  if (node.type === 'NewExpression') return false;
  if (node.type === 'UnaryExpression' && node.operator === 'delete') return false;
  if (node.type === 'Identifier' && isState(node)) return false;
  if (FUNCTION_TYPES.has(node.type)) return true;
  return childNodes(node).every(([child]) => isQuiet(file, child, isState));
}

const isAnonymous = (node) => Boolean(node) && ((FUNCTION_TYPES.has(node.type) || node.type === 'ClassExpression') && !node.id);

/** Places where a property access is not quite the same as a name. `node` is the access. */
function describeUse(node, name) {
  const { parent } = node;
  if ((parent.type === 'CallExpression' && parent.callee === node) || (parent.type === 'TaggedTemplateExpression' && parent.tag === node)) {
    return `line ${lineOf(node)}: ${name}() is now called as a method, so \`this\` is the state object inside it`;
  }
  if ((parent.type === 'AssignmentExpression' || parent.type === 'AssignmentPattern') && parent.left === node && isAnonymous(parent.right)) {
    return `line ${lineOf(node)}: the function given to ${name} no longer gets the name "${name}"`;
  }
  return null;
}

const simpleLets = (file) => file.container.body.filter((statement) => statement.type === 'VariableDeclaration' && statement.kind === 'let');

/** The new text of a file. `names` null takes every let written directly in the scope. */
function rewrite(text, { scope: scopeName, object, names = null, expand = false, label = 'file' }) {
  if (!/^[A-Za-z_$][\w$]*$/.test(object)) fail(`${object} is not a name`);
  if (new RegExp(`(?<![\\w$])${object.replace(/\$/g, '\\$')}(?![\\w$])`).test(text)) fail(`${object} is already used in ${label}. Choose a name that is not in the file.`);
  const file = openScope(text, scopeName, label);

  // The declarations.
  const wanted = names && new Set(names);
  const targets = new Map(); // variable -> name
  const statements = [];
  for (const statement of simpleLets(file)) {
    const picked = statement.declarations.filter((item) => item.id.type !== 'Identifier' || !wanted || wanted.has(item.id.name));
    if (wanted && !picked.some((item) => item.id.type === 'Identifier')) continue;
    if (picked.some((item) => item.id.type !== 'Identifier')) fail(`${label}:${lineOf(statement)} declares its names by destructuring. Rewrite it by hand first, or leave it out with --names.`);
    if (picked.length !== statement.declarations.length) fail(`${label}:${lineOf(statement)} also declares a name that is not listed. Split the statement first.`);
    for (const item of picked) {
      if (item.id.name === '__proto__') fail('__proto__ cannot be a property');
      targets.set(file.scope.set.get(item.id.name), item.id.name);
    }
    statements.push(statement);
  }
  const found = new Set(targets.values());
  for (const name of wanted || []) if (!found.has(name)) fail(`${name} is not a let written directly in ${scopeName === 'module' ? label : scopeName}`);
  if (!statements.length) fail(`no let to rewrite in ${scopeName === 'module' ? label : scopeName}`);
  const isTarget = (identifier) => targets.has(file.resolved.get(identifier));

  // Every read and write.
  const edits = [];
  const notes = [];
  for (const [variable, name] of targets) {
    for (const reference of variable.references) {
      const node = reference.identifier;
      // A default in a pattern gives two references to the same place.
      if (reference.init || edits.some((edit) => edit.start === node.start)) continue;
      const holder = node.parent.type === 'AssignmentPattern' && node.parent.left === node ? node.parent : node;
      const shorthand = holder.parent.type === 'Property' && holder.parent.shorthand && holder.parent.value === holder;
      edits.push({ start: node.start, end: node.end, text: `${shorthand ? `${name}: ` : ''}${object}.${name}` });
      const note = describeUse(node, name);
      if (note) notes.push({ line: lineOf(node), note });
    }
  }

  // Which declaration goes where.
  const body = file.container.body;
  const isLet = (statement) => statements.includes(statement);
  const values = (statement) => statement.declarations.map((item) => item.init);
  const literal = [];
  let index = body.indexOf(statements[0]);
  const first = index;
  while (index < body.length && isLet(body[index]) && values(body[index]).every((init) => isQuiet(file, init, isTarget))) {
    literal.push(body[index]);
    index += 1;
  }
  const hoisted = []; // runs of statements
  for (; index < body.length; index += 1) {
    const statement = body[index];
    if (!isLet(statement)) continue;
    if (values(statement).every((init) => isTimeless(file, init))) {
      const run = hoisted[hoisted.length - 1];
      if (run && run[run.length - 1] === body[index - 1]) run.push(statement);
      else hoisted.push([statement]);
    } else {
      if (statement.declarations.length > 1) fail(`${label}:${lineOf(statement)} declares several names with calls. Split the statement first.`);
      edits.push({ start: statement.start, end: statement.declarations[0].start, text: `${object}.` });
      if (isAnonymous(statement.declarations[0].init)) notes.push({ line: lineOf(statement), note: `line ${lineOf(statement)}: ${statement.declarations[0].id.name} is declared with a function without a name` });
    }
  }

  // `let a = 1, b;` -> `a: 1, b: undefined,`
  const inObject = [...literal, ...hoisted.flat()];
  for (const statement of inObject) {
    const firstItem = statement.declarations[0];
    edits.push({ start: statement.start, end: firstItem.start, text: '' });
    for (const item of statement.declarations) {
      if (!item.init) edits.push({ start: item.id.end, end: item.id.end, text: ': undefined' });
      else {
        const equals = file.tokens.find((token) => token.start >= item.id.end && token.value === '=');
        edits.push({ start: item.id.end, end: equals.end, text: ':' });
      }
    }
    const lastItem = statement.declarations[statement.declarations.length - 1];
    const semicolon = text[statement.end - 1] === ';' && statement.end > lastItem.end;
    edits.push({ start: semicolon ? statement.end - 1 : statement.end, end: statement.end, text: ',', closing: statement });
  }
  edits.sort((a, b) => a.start - b.start || a.end - b.end);

  const lineStart = (offset) => text.lastIndexOf('\n', offset - 1) + 1;
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const lineEnd = (offset) => (text.indexOf(eol, offset) === -1 ? text.length : text.indexOf(eol, offset));
  const literalLineNumbers = literalLines(text, 'a.js');
  /** Text with its edits. `indent` adds columns to every line after the first one. */
  const render = (from, to, indent = '') => {
    let out = '';
    let at = from;
    const copy = (end) => {
      out += indent
        ? text.slice(at, end).replace(/\n/g, (_match, offset) => {
          const next = at + offset + 1;
          const keep = /^\r?(\n|$)/.test(text.slice(next, next + 2)) || literalLineNumbers.has(text.slice(0, next).split('\n').length);
          return keep ? '\n' : `\n${indent}`;
        })
        : text.slice(at, end);
    };
    for (const edit of edits) {
      if (edit.start < from || edit.end > to) continue;
      copy(edit.start);
      out += edit.text;
      at = edit.end;
    }
    copy(to);
    return out;
  };

  // The block of a run that joins the object: whole lines, with the comments right above it.
  const blocks = hoisted.map((run) => {
    let start = lineStart(run[0].start);
    const end = lineEnd(run[run.length - 1].end);
    if (text.slice(start, run[0].start).trim() || body.some((statement) => !run.includes(statement) && statement.start < end && statement.end > start)) {
      fail(`${label}:${lineOf(run[0])} shares its line with another statement. Put it on its own line first.`);
    }
    for (let comment; (comment = file.comments.find((item) => item.end <= start && !text.slice(item.end, start).trim()
      && text.slice(item.end, start).split('\n').length === 2 && !text.slice(lineStart(item.start), item.start).trim())); ) {
      start = lineStart(comment.start);
    }
    return { start, end: Math.min(end + eol.length, text.length) };
  });

  const anchor = body[first];
  const margin = /^[ \t]*/.exec(text.slice(lineStart(anchor.start)))[0];
  const step = '  ';
  const lastStatement = inObject[inObject.length - 1];
  for (const edit of edits) if (edit.closing === lastStatement) edit.text = expand ? ',' : ' };';
  let head = `const ${object} = {${expand ? `${eol}${margin}${step}` : ' '}`;
  const literalEnd = literal.length ? lineEnd(literal[literal.length - 1].end) : anchor.start;
  if (literal.length) head += render(anchor.start, literalEnd, step).trimEnd();
  for (const block of blocks) {
    const piece = render(block.start, block.end, step).trimEnd();
    head += `${eol}${step}${piece}`;
  }
  if (!inObject.length) head = `const ${object} = {};`;
  else if (expand) head += `${eol}${margin}};`;
  if (!literal.length) head += `${eol}${margin}`;

  let result = '';
  let at = 0;
  const pieces = [{ start: anchor.start, end: literalEnd, text: head }, ...blocks.map((block) => ({ ...block, text: '' }))];
  for (const piece of pieces.sort((a, b) => a.start - b.start)) {
    result += render(at, piece.start) + piece.text;
    at = piece.end;
  }
  result += render(at, text.length);

  const proof = compare(text, result, { scope: scopeName, object, label });
  if (proof.problems.length) fail(`${label}: the rewrite does not pass its own check, nothing was written:\n  ${proof.problems.join('\n  ')}`);
  return { text: result, names: [...found], notes: notes.sort((a, b) => a.line - b.line).map((item) => item.note) };
}

/**
 * Proves that `after` is `before` with some lets of the scope turned into properties.
 * Every access is read back as the name it stands for. The two trees must then be equal,
 * a name that meant the variable before must be an access now, and no other name may be.
 */
function compare(before, after, { scope: scopeName, object, label = 'file' }) {
  const problems = [];
  const notes = [];
  const base = openScope(before, scopeName, `${label} (before)`);
  const next = openScope(after, scopeName, `${label} (after)`);

  const isObjectDeclaration = (statement) => statement.type === 'VariableDeclaration' && statement.declarations.length === 1 && statement.declarations[0].id.name === object;
  const holder = next.container.body.find(isObjectDeclaration);
  if (!holder || holder.kind !== 'const' || !holder.declarations[0].init || holder.declarations[0].init.type !== 'ObjectExpression') {
    return { problems: [`${label}: no \`const ${object} = { ... }\` directly in ${scopeName}`], notes, names: [] };
  }
  const objectVariable = next.scope.set.get(object);

  const stillLet = new Set(simpleLets(next).flatMap((statement) => statement.declarations.map((item) => item.id.name)));
  const targets = new Map(); // name -> variable
  for (const item of simpleLets(base).flatMap((statement) => statement.declarations)) {
    if (item.id.type === 'Identifier' && !stillLet.has(item.id.name)) targets.set(item.id.name, base.scope.set.get(item.id.name));
  }

  /** The property name when a node is `<object>.name` of the real object. */
  const accessName = (node) => (node.type === 'MemberExpression' && !node.computed && !node.optional && node.object.type === 'Identifier'
    && next.resolved.get(node.object) === objectVariable ? node.property.name : null);
  walk(next.ast, (node) => {
    if (node.type !== 'Identifier' || node.name !== object || node === holder.declarations[0].id) return;
    const name = node.parent.type === 'MemberExpression' && node.parent.object === node ? accessName(node.parent) : null;
    if (name === null) problems.push(`${label}:${lineOf(node)} uses ${object} other than as ${object}.name`);
    else if (!targets.has(name)) problems.push(`${label}:${lineOf(node)} ${object}.${name} does not stand for a let of the file before`);
    else {
      const note = describeUse(node.parent, name);
      if (note) notes.push(note);
    }
  });

  // The object.
  const properties = new Map();
  const readsState = (node) => next.resolved.get(node) === objectVariable;
  for (const property of holder.declarations[0].init.properties) {
    if (property.type !== 'Property' || property.computed || property.method || property.kind !== 'init' || property.key.type !== 'Identifier') {
      problems.push(`${label}:${lineOf(property)} the object may only hold name: value`);
      continue;
    }
    const { name } = property.key;
    if (properties.has(name)) problems.push(`${label}:${lineOf(property)} ${name} is in the object twice`);
    if (!targets.has(name)) problems.push(`${label}:${lineOf(property)} ${name} was not a let of the file before`);
    if (!isQuiet(next, property.value, readsState)) problems.push(`${label}:${lineOf(property)} the value of ${name} runs code or reads ${object}, which does not exist yet. Assign it where the let was.`);
    properties.set(name, property.value);
  }

  // The statements of the scope with the declarations in one comparable form.
  const marker = { marker: true };
  const floating = { base: new Map(), next: new Map() };
  const baseList = [];
  for (const statement of base.container.body) {
    if (statement.type !== 'VariableDeclaration' || statement.kind !== 'let' || !statement.declarations.some((item) => targets.has(item.id.name))) {
      baseList.push(statement);
      continue;
    }
    if (!baseList.includes(marker)) baseList.push(marker);
    for (const item of statement.declarations) {
      if (!targets.has(item.id.name)) problems.push(`${label}: the statement on line ${lineOf(statement)} before was rewritten only in part`);
      else if (properties.has(item.id.name) && isTimeless(base, item.init)) floating.base.set(item.id.name, item.init);
      else baseList.push({ declares: item.id.name, init: item.init, at: item });
    }
  }
  const nextList = [];
  const assigned = new Set();
  for (const statement of next.container.body) {
    if (statement === holder) {
      nextList.push(marker);
      for (const [name, value] of properties) {
        if (isTimeless(next, value)) floating.next.set(name, value);
        else nextList.push({ declares: name, init: value, at: value });
      }
      continue;
    }
    const assignment = statement.type === 'ExpressionStatement' && statement.expression.type === 'AssignmentExpression'
      && statement.expression.operator === '=' ? statement.expression : null;
    const name = assignment && accessName(assignment.left);
    if (name && !properties.has(name) && !assigned.has(name)) {
      assigned.add(name);
      nextList.push({ declares: name, init: assignment.right, at: statement });
    } else nextList.push(statement);
  }

  const isUndefined = (node) => !node || (node.type === 'Identifier' && node.name === 'undefined');
  const differs = (a, b, reason) => {
    const where = (item) => (item && item.loc ? lineOf(item) : '?');
    problems.push(`${label}: line ${where(a)} before and line ${where(b)} after: ${reason}`);
    return false;
  };
  const sameInit = (a, b, name, at) => {
    if (isUndefined(a) && isUndefined(b)) return true;
    if (!a || !b) return differs(at, b || a, `the first value of ${name} changed`);
    return same(a, b);
  };
  function sameList(a, b) {
    for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
      const [left, right] = [a[index], b[index]];
      if (left === marker && right === marker) continue;
      if (!left || !right || left === marker || right === marker || Boolean(left.declares) !== Boolean(right.declares) || left.declares !== right.declares) {
        const at = (item) => (item && (item.at || (item === marker ? holder : item)));
        return differs(at(left), at(right), `a statement or a declaration was added, removed or moved${left && left.declares ? ` (${left.declares})` : ''}`);
      }
      if (!(left.declares ? sameInit(left.init, right.init, left.declares, left.at) : same(left, right))) return false;
    }
    return true;
  }
  function same(a, b) {
    if (a === base.container) {
      if (b !== next.container) return differs(a, b, 'the scope is in another place');
      return sameList(baseList, nextList);
    }
    const target = a.type === 'Identifier' && targets.get(a.name);
    if (target && base.resolved.get(a) === target) {
      return accessName(b) === a.name || differs(a, b, `${a.name} was not rewritten to ${object}.${a.name}`);
    }
    if (a.type === 'Identifier' && accessName(b)) return differs(a, b, `${a.name} is another variable here and must not become ${object}.${accessName(b)}`);
    if (a.type !== b.type) return differs(a, b, `${a.type} became ${b.type}`);
    const keys = (node) => Object.keys(node).filter((key) => !['start', 'end', 'loc', 'range', 'shorthand', 'regex'].includes(key) && !(node.type === 'Literal' && key === 'value'));
    for (const key of new Set([...keys(a), ...keys(b)])) {
      const [left, right] = [a[key], b[key]];
      if (Array.isArray(left) && Array.isArray(right)) {
        if (left.length !== right.length) return differs(a, b, `the number of ${key} changed`);
        for (let index = 0; index < left.length; index += 1) {
          if (!left[index] || !right[index]) {
            if (left[index] !== right[index]) return differs(a, b, `${key} changed`);
          } else if (!same(left[index], right[index])) return false;
        }
      } else if (left && right && left.type && right.type) {
        if (!same(left, right)) return false;
      } else if (JSON.stringify(left) !== JSON.stringify(right) || typeof left !== typeof right) {
        return differs(a, b, `${key} changed`);
      }
    }
    return true;
  }
  same(base.ast, next.ast);
  for (const [name, init] of floating.base) {
    if (floating.next.has(name)) sameInit(init, floating.next.get(name), name, init);
    else differs(init, properties.get(name), `the first value of ${name} changed`);
  }

  const texts = (file) => file.comments.map((comment) => comment.value.replace(/\s+/g, ' ').trim()).sort();
  if (String(texts(base)) !== String(texts(next))) notes.push('comments changed');
  return { problems, notes: [...new Set(notes)], names: [...targets.keys()] };
}

module.exports = { StateObjectError, compare, rewrite };
