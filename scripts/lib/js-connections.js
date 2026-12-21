'use strict';

/**
 * Names that pass between Node files as object keys. A scope check cannot see these:
 *
 *   const { sweep } = require('./temp-dirs');      // but temp-dirs.js does not export sweep
 *   createTempDirs({ fs });                        // but createTempDirs unpacks { fs, log } = context
 *   const { sweep } = createTempDirs({ fs, log }); // but it does not return sweep
 *
 * Each would give `undefined` and fail only when that line runs. An object whose keys
 * cannot be read from the source (built in a loop, spread from a call) is skipped.
 */

const path = require('node:path');
const { FUNCTION_TYPES, analyzeScopes, childNodes, linkParents, parseJs, walk } = require('./js-source');

const plainKey = (property) => (property.computed ? null : String(property.key.name ?? property.key.value));

/** The names `{ a, b: c, d = 1 }` takes out of an object. A name with a default may be missing. */
function patternKeys(pattern) {
  return pattern.properties
    .filter((property) => property.type === 'Property' && property.value.type !== 'AssignmentPattern' && plainKey(property))
    .map((property) => ({ name: plainKey(property), line: property.loc.start.line }));
}

function loadFile(file, text) {
  const ast = linkParents(parseJs(text, { file }));
  const manager = analyzeScopes(ast);
  const variables = new Map();
  for (const scope of manager.scopes) {
    for (const reference of scope.references) if (reference.resolved) variables.set(reference.identifier, reference.resolved);
  }
  return { file, ast, manager, variables };
}

function isRequire(node) {
  return Boolean(node) && node.type === 'CallExpression' && node.callee.type === 'Identifier' && node.callee.name === 'require'
    && node.arguments.length === 1 && node.arguments[0].type === 'Literal' && /^\.\.?\//.test(node.arguments[0].value);
}

/** The declarator of a `const name = value` that `identifier` refers to. */
function constInit(module, identifier) {
  const variable = module.variables.get(identifier);
  const definition = variable && variable.defs.length === 1 ? variable.defs[0] : null;
  return definition && definition.type === 'Variable' && definition.parent.kind === 'const'
    && definition.node.id.type === 'Identifier' ? { variable, init: definition.node.init } : null;
}

function createResolver(texts) {
  const modules = new Map();
  const load = (file) => {
    if (!modules.has(file)) modules.set(file, loadFile(file, texts.get(file)));
    return modules.get(file);
  };

  /** The file a relative require names: undefined when it does not exist, null when not JavaScript. */
  function requiredFile(module, node) {
    const base = path.posix.join(path.posix.dirname(module.file), node.arguments[0].value);
    if (/\.(json|node)$/.test(base)) return null;
    return [base, `${base}.js`, `${base}/index.js`].find((candidate) => texts.has(candidate));
  }

  /** The keys of an object expression or of a const that holds one, or null when unknown. */
  function objectKeys(module, node, seen = new Set()) {
    if (!node || seen.has(node)) return null;
    seen.add(node);
    if (node.type === 'ObjectExpression') {
      const keys = new Set();
      for (const property of node.properties) {
        if (property.type === 'SpreadElement') {
          const inner = objectKeys(module, property.argument, seen);
          if (!inner) return null;
          for (const key of inner) keys.add(key);
        } else {
          if (!plainKey(property)) return null;
          keys.add(plainKey(property));
        }
      }
      return keys;
    }
    if (isRequire(node)) {
      const file = requiredFile(module, node);
      return file ? exportedKeys(load(file), seen) : null;
    }
    if (node.type === 'CallExpression') {
      if (node.callee.type === 'MemberExpression' && node.callee.object.name === 'Object' && node.callee.property.name === 'freeze') {
        return objectKeys(module, node.arguments[0], seen);
      }
      const called = calledFunction(module, node);
      return called ? returnedKeys(called, seen) : null;
    }
    if (node.type === 'Identifier') {
      const constant = constInit(module, node);
      const keys = constant && objectKeys(module, constant.init, seen);
      if (!keys) return null;
      const all = new Set(keys);
      for (const { identifier } of constant.variable.references) {
        const member = identifier.parent;
        // `context.later = ...` adds a key. Object.assign(context, ...) adds unknown ones.
        if (member.type === 'MemberExpression' && member.object === identifier && member.parent.type === 'AssignmentExpression' && member.parent.left === member) {
          if (member.computed) return null;
          all.add(member.property.name);
        }
        if (member.type === 'CallExpression' && member.arguments[0] === identifier && member.callee.type === 'MemberExpression'
          && member.callee.object.name === 'Object' && /^(assign|definePropert)/.test(member.callee.property.name)) return null;
      }
      return all;
    }
    return null;
  }

  function exportedKeys(module, seen = new Set()) {
    if (module.exported !== undefined) return module.exported;
    module.exported = null; // a cycle of requires reads as unknown
    let keys = new Set();
    walk(module.ast, (node) => {
      if (node.type !== 'AssignmentExpression' || node.left.type !== 'MemberExpression') return;
      const { object, property, computed } = node.left;
      const isModuleExports = (item) => item.type === 'MemberExpression' && item.object.name === 'module' && item.property.name === 'exports';
      if (isModuleExports(node.left)) keys = objectKeys(module, node.right, seen);
      else if (object.name === 'exports' || isModuleExports(object)) {
        if (computed) keys = null;
        else if (keys) keys.add(property.name);
      }
    });
    module.exported = keys;
    return keys;
  }

  /** { module, node } of the function a call runs, when it is a function of this tree. */
  function calledFunction(module, call) {
    if (call.callee.type !== 'Identifier') return null;
    return functionOf(module, module.variables.get(call.callee));
  }

  function functionOf(module, variable) {
    const definition = variable && variable.defs.length === 1 ? variable.defs[0] : null;
    if (!definition) return null;
    if (definition.type === 'FunctionName') return { module, node: definition.node };
    if (definition.type !== 'Variable' || definition.parent.kind !== 'const') return null;
    const { id, init } = definition.node;
    if (id.type === 'Identifier' && init && FUNCTION_TYPES.has(init.type)) return { module, node: init };
    if (id.type !== 'ObjectPattern' || !isRequire(init)) return null;
    const file = requiredFile(module, init);
    const property = id.properties.find((item) => item.type === 'Property' && item.value === definition.name);
    if (!file || !property || !plainKey(property)) return null;
    const target = load(file);
    const topLevel = target.manager.globalScope.childScopes[0];
    // By its exported name, which is the name of the function in this code base.
    return topLevel ? functionOf(target, topLevel.set.get(plainKey(property))) : null;
  }

  function returnedKeys({ module, node }, seen) {
    if (node.async || node.generator) return null;
    if (node.body.type !== 'BlockStatement') return objectKeys(module, node.body, seen);
    const returned = [];
    const visit = (item) => {
      if (item.type === 'ReturnStatement') returned.push(item);
      for (const [child] of childNodes(item)) if (!FUNCTION_TYPES.has(child.type)) visit(child);
    };
    visit(node.body);
    return returned.length === 1 ? objectKeys(module, returned[0].argument, seen) : null;
  }

  /** What a `create…(context)` or `register…(ipcMain, context)` function reads from its context. */
  function contextNames({ module, node }) {
    const index = node.params.findIndex((param) => param.type === 'Identifier' && param.name === 'context');
    if (index === -1) return null;
    const variable = module.manager.getDeclaredVariables(node).find((item) => item.name === 'context');
    const names = [];
    for (const { identifier } of variable.references) {
      const { parent } = identifier;
      if (parent.type === 'VariableDeclarator' && parent.init === identifier && parent.id.type === 'ObjectPattern') names.push(...patternKeys(parent.id));
      else if (parent.type === 'MemberExpression' && parent.object === identifier && !parent.computed && !parent.optional
        && !(parent.parent.type === 'AssignmentExpression' && parent.parent.left === parent)) {
        names.push({ name: parent.property.name, line: identifier.loc.start.line });
      }
    }
    return { index, names };
  }

  return { calledFunction, contextNames, exportedKeys, load, objectKeys, requiredFile };
}

/**
 * `texts` maps the path of every file that may be required to its source. `files` are
 * the ones to check, all of them by default.
 */
function checkConnections(texts, files = texts.keys()) {
  const findings = [];
  const resolver = createResolver(texts);
  for (const file of files) {
    const module = resolver.load(file);
    const report = (line, name, reason) => findings.push({ file, line, name, reason });
    walk(module.ast, (node) => {
      if (isRequire(node)) {
        const required = resolver.requiredFile(module, node);
        if (required === undefined) report(node.loc.start.line, node.arguments[0].value, 'is required but does not exist');
        const keys = required && resolver.exportedKeys(resolver.load(required));
        if (!keys) return;
        const { parent } = node;
        let used = [];
        if (parent.type === 'VariableDeclarator' && parent.id.type === 'ObjectPattern') used = patternKeys(parent.id);
        else if (parent.type === 'MemberExpression' && !parent.computed) used = [{ name: parent.property.name, line: parent.loc.start.line }];
        else if (parent.type === 'VariableDeclarator' && parent.id.type === 'Identifier') {
          const variable = module.manager.getDeclaredVariables(parent)[0];
          used = variable.references.map(({ identifier }) => identifier.parent)
            .filter((member) => member.type === 'MemberExpression' && !member.computed && member.object.name === variable.name)
            .map((member) => ({ name: member.property.name, line: member.loc.start.line }));
        }
        for (const { name, line } of used) if (!keys.has(name)) report(line, name, `is not exported by ${required}`);
        return;
      }
      if (node.type !== 'CallExpression') return;
      const called = resolver.calledFunction(module, node);
      if (!called) return;
      const name = node.callee.name;
      const context = resolver.contextNames(called);
      const given = context && resolver.objectKeys(module, node.arguments[context.index]);
      if (given) {
        for (const item of context.names) if (!given.has(item.name)) report(node.loc.start.line, item.name, `is not passed to ${name}, which reads it from its context (${called.module.file}:${item.line})`);
      }
      if (node.parent.type === 'VariableDeclarator' && node.parent.id.type === 'ObjectPattern') {
        const returned = resolver.objectKeys(module, node);
        if (returned) for (const item of patternKeys(node.parent.id)) if (!returned.has(item.name)) report(item.line, item.name, `is not returned by ${name}`);
      }
    });
  }
  return findings;
}

module.exports = { checkConnections };
