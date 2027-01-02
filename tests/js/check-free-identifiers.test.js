'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { checkMainFile, checkRendererScripts, checkTree } = require('../../scripts/check-free-identifiers');

const { checkConnections } = require('../../scripts/lib/js-connections');

const ROOT = path.resolve(__dirname, '..', '..');

test('every name under src/ resolves', () => {
  const { findings, files } = checkTree(ROOT);
  assert.deepEqual(findings, [], findings.map(({ file, line, name, reason }) => `\n${file}:${line}:${name} ${reason}`).join(''));
  assert.ok(files > 80);
});

const main = (...lines) => checkMainFile(lines.join('\n'), 'src/main/a.js').map(({ line, name }) => `${line}:${name}`);

test('names in scope are not reported', () => {
  assert.deepEqual(main(
    "'use strict';",
    'early(); var late; late = later;',
    'function early() { return hoisted; { var hoisted = 1; } }',
    'const later = function self(n) { return n ? self(n - 1) : arguments.length; };',
    'class Box extends Map { static #made = 0; #size = Box.#made; get size() { return this.#size; } static { Box.ready = true; } }',
    'try { early(); } catch ({ code, message: text = code }) { console.log(text); }',
    'try { early(); } catch { late = null; }',
    'const { a, b: { c = a } = {}, ...rest } = require("x");',
    'function f({ a: inner = b1, d = inner } = {}, b1 = c, [e] = rest) { return [inner, d, e]; }',
    'outer: for (const item of [f]) { for (let i = 0; i < 1; i += 1) continue outer; item.unknownMember; }',
    'module.exports = { Box, unknownKey: 1, unknownMethod() {}, [`${a}`]: a.unknownMember?.other };',
    'if (typeof process === "undefined") early();',
  ), []);
});

test('a lost name is reported wherever it stands', () => {
  assert.deepEqual(main('lost();'), ['1:lost']);
  assert.deepEqual(main("'use strict';", 'function f() {', '  lost = 1;', '}'), ['3:lost']);
  assert.deepEqual(main('lost += 1; ({ gone } = {}); [last] = [];'), ['1:lost', '1:gone', '1:last']);
  assert.deepEqual(main('function f() {', '  try { return 1; } catch (error) {', '    return report(error);', '  }', '}'), ['3:report']);
  assert.deepEqual(main('module.exports = { lost };'), ['1:lost']);
  assert.deepEqual(main('if (typeof lost === "function") lost();'), ['1:lost', '1:lost']);
  assert.deepEqual(main('function f(a = lost) { const lost = a; return lost; }'), ['1:lost']);
  assert.deepEqual(main('{ let inner = 1; f(inner); }', 'function f() { return inner; }'), ['2:inner']);
  assert.deepEqual(main('const f = function self() {}; self();'), ['1:self']);
  assert.deepEqual(main('window.close(); document.title;'), ['1:window', '1:document']);
});

test('a function that one scope has twice is reported, and one of another scope is not', () => {
  assert.deepEqual(main('function f() {}', 'function g() { function f() {} return f; }', '{ function g() {} }', 'g(f);'), []);
  assert.deepEqual(main('function f() {}', 'const other = 1;', 'function f() { return other; }'), ['3:f']);
  assert.deepEqual(main('function create() {', '  function run() {}', '  async function run() {}', '  return run;', '}', 'create();'), ['3:run']);
  const page = (text) => checkRendererScripts([{ file: 'a.js', text }]).map(({ line, name }) => `${line}:${name}`);
  assert.deepEqual(page('function show() {}\nfunction show() {}'), ['2:show']);
  assert.deepEqual(page('(function () {\n  function show() {}\n  function show() {}\n}());'), ['3:show']);
});

test('a name lost between two files is reported: export, context and result', () => {
  const connect = (service, part) => checkConnections(new Map([['src/service.js', service], ['src/parts/a.js', part]]))
    .map(({ file, line, name, reason }) => `${file}:${line}:${name} ${reason.replace(/ \(.*/, '')}`);
  const part = [
    'function createPart(context) {',
    '  const { fs, log = null } = context;',
    '  const run = () => { try { fs(); } catch { context.report(); } };',
    '  return { run };',
    '}',
    'function registerPart(ipcMain, context) { const { stop } = context; ipcMain.handle("x", stop); }',
    'module.exports = { createPart, registerPart };',
  ].join('\n');
  const service = (body) => `const { createPart, registerPart } = require('./parts/a');\n${body}`;

  assert.deepEqual(connect(service([
    'const fs = 1; const report = 2;',
    'const context = { fs };',
    'context.report = report;',
    'const { run } = createPart(context);',
    'registerPart({}, { ...context, stop: (...args) => run(...args) });',
  ].join('\n')), part), []);
  assert.deepEqual(connect(service('createPart({ fs: 1 });'), part), ['src/service.js:2:report is not passed to createPart, which reads it from its context']);
  assert.deepEqual(connect(service('registerPart({}, { run: 1 });'), part), ['src/service.js:2:stop is not passed to registerPart, which reads it from its context']);
  assert.deepEqual(connect(service('const { run, stop } = createPart({ fs: 1, report: 1 });'), part), ['src/service.js:2:stop is not returned by createPart']);
  assert.deepEqual(connect("const { createPart, other } = require('./parts/a');", part), ['src/service.js:1:other is not exported by src/parts/a.js']);
  assert.deepEqual(connect("const parts = require('./parts/a.js');\nparts.createPart; parts.other();", part), ['src/service.js:2:other is not exported by src/parts/a.js']);
  assert.deepEqual(connect("require('./parts/b');", part), ["src/service.js:1:./parts/b is required but does not exist"]);
  assert.deepEqual(checkConnections(new Map([['a.js', "require('./b');"], ['b.js', "require('./c');"]]), ['a.js']), []);
  // Keys that the source does not show are left alone.
  assert.deepEqual(connect(service('createPart(build()); function build() { return JSON.parse("{}"); }'), part), []);
});

const page = (...texts) => checkRendererScripts(texts.map((text, index) => ({ file: `${index + 1}.js`, text })))
  .map(({ file, line, name }) => `${file}:${line}:${name}`);

test('renderer scripts share their top-level names, in both directions', () => {
  assert.deepEqual(page(
    '(function (root) { const api = { x: 1 }; if (typeof module === "object") module.exports = api; root.someHelpers = api; }(globalThis));',
    'let state = null;\nfunction show() { later(); state = someHelpers.x; }',
    'function later() { document.title = state; show(); }',
  ), []);
  assert.deepEqual(page('function show() {\n  hidden();\n}', '(function () { function hidden() {} }());'), ['1.js:2:hidden']);
  assert.deepEqual(page('function a() { require("fs"); process.exit(); }'), ['1.js:1:require', '1.js:1:process']);
  assert.deepEqual(page('let shared = 1;\nfunction twice() {}', 'const other = 1;\n\nfunction twice() {}'), ['2.js:3:twice']);
});

test('a guarded name that is defined again must leave the recorded list', () => {
  const scripts = [{ file: 'a.js', text: 'if (typeof gone === "function") gone();' }];
  assert.deepEqual(checkRendererScripts(scripts, { guardedMissing: ['gone'] }), []);
  assert.match(checkRendererScripts([{ file: 'a.js', text: 'f(); function f() {}' }], { guardedMissing: ['gone'] })[0].reason, /no longer needed/);
});

test('a script without a tag and a tag without a script are reported', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-names-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'src/renderer/parts'), { recursive: true });
  fs.mkdirSync(path.join(root, 'src/main/deep'), { recursive: true });
  fs.writeFileSync(path.join(root, 'src/renderer/index.html'), '<!-- <script src="old.js"></script> -->\n<script src="app.js" defer></script><script defer src="gone.js"></script>');
  fs.writeFileSync(path.join(root, 'src/renderer/app.js'), 'untagged();');
  fs.writeFileSync(path.join(root, 'src/renderer/parts/untagged.js'), 'function untagged() {}');
  fs.writeFileSync(path.join(root, 'src/main/deep/a.js'), 'lost();');
  assert.deepEqual(checkTree(root, { guardedMissing: [], knownLost: [] }).findings.map(({ file, name }) => `${file} ${name}`), [
    'src/main/deep/a.js lost',
    'src/renderer/index.html src/renderer/gone.js',
    'src/renderer/index.html src/renderer/parts/untagged.js',
    'src/renderer/app.js untagged',
  ]);
});

test('the parser is a development dependency and neither it nor the checks are packaged', () => {
  const pkg = require('../../package.json');
  const lock = require('../../package-lock.json').packages;
  for (const name of ['acorn', 'eslint-scope']) {
    assert.match(pkg.devDependencies[name], /^\d+\.\d+\.\d+$/);
    assert.equal(pkg.dependencies[name], undefined);
    assert.equal(lock[`node_modules/${name}`].dev, true);
    for (const dependency of Object.keys(lock[`node_modules/${name}`].dependencies || {})) {
      assert.equal(lock[`node_modules/${dependency}`].dev, true, dependency);
    }
  }
  const included = pkg.build.files.filter((pattern) => !pattern.startsWith('!'));
  assert.ok(included.includes('src/**/*'));
  assert.deepEqual(included.filter((pattern) => /^(\*|scripts|tests|node_modules)/.test(pattern)), []);
  for (const file of ['src', 'build/shared'].flatMap((dir) => collectSourceFiles(path.join(ROOT, dir)))) {
    assert.doesNotMatch(fs.readFileSync(file, 'utf8'), /require\(['"](acorn|eslint-scope|[./]+\/scripts\/[^'"]*)['"]\)/, file);
  }
});

function collectSourceFiles(dir) {
  return fs.readdirSync(dir, { recursive: true }).filter((file) => file.endsWith('.js')).map((file) => path.join(dir, file));
}
