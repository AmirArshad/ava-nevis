'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { execFileSync, spawnSync } = require('node:child_process');
const { compare, rewrite } = require('../../scripts/lib/state-object');

const ROOT = path.resolve(__dirname, '..', '..');
const OPTIONS = { scope: 'createService', object: 'serviceState' };

const SOURCE = `'use strict';

const LIMIT = 3;

function createService({ log, make }) {
  const seen = [];

  // How often it ran.
  let count = 0;
  let mode = LIMIT; // the start value
  let options = {
    deep: [1],
    text: \`a
  b\`,
  };

  const total = make(() => count);

  // Built by a call, so its place matters.
  let handle = make(() => 'handle');

  /** Set by the last run. */
  let last;
  let settle = null;

  function run(name) {
    count += 1;
    count++;
    last = { count, name, mode: mode };
    ({ last, mode = 4 } = { last, mode });
    [mode] = [mode + 1];
    for (last of seen) log(typeof last);
    if (typeof settle === 'function') settle(count);
    settle = () => \`\${count} of \${LIMIT}\`;
    return { last, total, handle, options };
  }

  function shadowed(count, { mode } = {}) {
    let last = count;
    last += mode;
    { const settle = last; seen.push(settle); }
    return ((options) => options)(last);
  }

  return { run, shadowed, get count() { return count; }, set count(value) { count = value; }, last: () => last, settle: () => settle() };
}

module.exports = { createService };
`;

const REWRITTEN = `'use strict';

const LIMIT = 3;

function createService({ log, make }) {
  const seen = [];

  // How often it ran.
  const serviceState = { count: 0,
    mode: LIMIT, // the start value
    options: {
      deep: [1],
      text: \`a
  b\`,
    },
    /** Set by the last run. */
    last: undefined,
    settle: null };

  const total = make(() => serviceState.count);

  // Built by a call, so its place matters.
  serviceState.handle = make(() => 'handle');


  function run(name) {
    serviceState.count += 1;
    serviceState.count++;
    serviceState.last = { count: serviceState.count, name, mode: serviceState.mode };
    ({ last: serviceState.last, mode: serviceState.mode = 4 } = { last: serviceState.last, mode: serviceState.mode });
    [serviceState.mode] = [serviceState.mode + 1];
    for (serviceState.last of seen) log(typeof serviceState.last);
    if (typeof serviceState.settle === 'function') serviceState.settle(serviceState.count);
    serviceState.settle = () => \`\${serviceState.count} of \${LIMIT}\`;
    return { last: serviceState.last, total, handle: serviceState.handle, options: serviceState.options };
  }

  function shadowed(count, { mode } = {}) {
    let last = count;
    last += mode;
    { const settle = last; seen.push(settle); }
    return ((options) => options)(last);
  }

  return { run, shadowed, get count() { return serviceState.count; }, set count(value) { serviceState.count = value; }, last: () => serviceState.last, settle: () => serviceState.settle() };
}

module.exports = { createService };
`;

test('every read and write is rewritten, shadowed names and other text are not', () => {
  const result = rewrite(SOURCE, OPTIONS);
  assert.equal(result.text, REWRITTEN);
  assert.equal(result.text.split('\n').length, SOURCE.split('\n').length, 'the file does not grow');
  assert.deepEqual(result.names, ['count', 'mode', 'options', 'handle', 'last', 'settle']);
  assert.equal(result.notes.length, 3);
  assert.match(result.notes[0], /line 33: settle\(\) is now called as a method/);
  assert.match(result.notes[1], /line 34: the function given to settle no longer gets the name/);
  assert.match(result.notes[2], /line 45: settle\(\)/);
});

test('the rewritten service behaves like the original', () => {
  const play = (source) => {
    const module = { exports: {} };
    const calls = [];
    vm.runInNewContext(source, { module });
    const service = module.exports.createService({ log: (item) => calls.push(item), make: (fn) => { calls.push('make'); return fn(); } });
    const results = [service.run('a'), service.shadowed(2, { mode: 5 }), service.run('b'), service.settle(), service.count, service.last()];
    service.count = 9;
    return JSON.stringify([calls, results, service.count, service.settle()]);
  };
  assert.equal(play(rewrite(SOURCE, OPTIONS).text), play(SOURCE));
});

test('module scope, chosen names, own-line braces and CRLF', () => {
  const source = 'let a = null, b;\nlet c = 1;\nconst read = (c) => [a, b, c];\nfunction write() { a = c; }\nmodule.exports = { read, write };\n';
  const options = { scope: 'module', object: 'appState' };
  assert.equal(rewrite(source, options).text, 'const appState = { a: null, b: undefined,\n  c: 1 };\nconst read = (c) => [appState.a, appState.b, c];\nfunction write() { appState.a = appState.c; }\nmodule.exports = { read, write };\n');
  assert.equal(rewrite(source, { ...options, names: ['c'], expand: true }).text.split('\n').slice(0, 5).join('\n'), 'let a = null, b;\nconst appState = {\n  c: 1,\n};\nconst read = (c) => [a, b, c];');
  assert.equal(rewrite(source.replace(/\n/g, '\r\n'), options).text, rewrite(source, options).text.replace(/\n/g, '\r\n'));
  assert.throws(() => rewrite(source, { ...options, names: ['a'] }), /also declares a name that is not listed/);
  assert.throws(() => rewrite(source, { ...options, names: ['c', 'x'] }), /x is not a let written directly in/);
});

test('it refuses what it cannot do safely', () => {
  const run = (source, object = 'state') => rewrite(source, { scope: 'module', object });
  assert.throws(() => run('let a = 1;\nfunction f(state) { return state; }'), /state is already used/);
  assert.throws(() => run('let a = 1;\nf({ state: 1 });'), /already used/);
  assert.throws(() => run('let { a } = f();'), /by destructuring/);
  assert.throws(() => run('let a = 1; eval("a");'), /eval or with/);
  assert.throws(() => run('const a = 1;'), /no let to rewrite/);
  assert.throws(() => run('let a = f(), b = f();'), /several names with calls/);
  assert.throws(() => run('let a = 1;', 'not-a-name'), /is not a name/);
  assert.throws(() => rewrite('function f() { let a; } const o = { f() { let a; } };', { scope: 'f', object: 'state' }), /2 functions named f/);
});

test('a value that reads another target or calls something keeps its place', () => {
  const source = 'let a = 1;\nlet b = a + 1;\nlet c = f(() => b);\nlet d = null;\nfunction f(g) { return g(); }\nmodule.exports = () => [a, b, c, d];\n';
  const { text } = rewrite(source, { scope: 'module', object: 'state' });
  assert.match(text, /^const state = \{ a: 1,\n {2}d: null \};\nstate\.b = state\.a \+ 1;\nstate\.c = f\(\(\) => state\.b\);\n/);
  const module = { exports: null };
  vm.runInNewContext(text, { module });
  assert.equal(String(module.exports()), '1,2,2,');
});

const BROKEN = [
  ['a missed write', 'serviceState.count += 1;', 'count += 1;', /count was not rewritten/],
  ['a missed read in a closure', '`${serviceState.count} of', '`${count} of', /count was not rewritten/],
  ['a missed shorthand', 'handle: serviceState.handle, options', 'handle, options', /handle was not rewritten/],
  ['a rewritten shadowed local', 'let last = count;', 'let last = serviceState.count;', /count is another variable here/],
  ['a rewritten shadowed parameter', '((options) => options)', '((options) => serviceState.options)', /options is another variable here/],
  ['the wrong property', 'set count(value) { serviceState.count', 'set count(value) { serviceState.last', /count was not rewritten to serviceState\.count/],
  ['a changed first value', 'count: 0', 'count: 1', /raw changed|first value/],
  ['a changed first value that reads a constant', 'mode: LIMIT', 'mode: 3', /mode/],
  ['a changed value inside an object', 'deep: [1]', 'deep: [2]', /changed/],
  ['a changed multi-line string', 'text: `a\n  b`', 'text: `a\n    b`', /value changed/],
  ['a dropped first value', 'last: undefined', 'last: null', /first value of last/],
  ['a missing property', '    settle: null };', ' };', /settle/],
  ['a call that moved into the object', 'count: 0,', "count: 0, handle: make(() => 'handle'),", /runs code/],
  ['a moved assignment', "  serviceState.handle = make(() => 'handle');\n", '', /handle|removed or moved/],
  ['a changed operator', 'serviceState.count++', 'serviceState.count--', /operator changed/],
  ['another change in the file', 'seen.push(settle)', 'seen.unshift(settle)', /name changed/],
  ['a removed statement', '    last += mode;\n', '', /number of body changed/],
  ['the object passed on as a whole', 'return { run,', 'return { run, serviceState,', /other than as serviceState\.name/],
  ['a shadowed object', 'function run(name) {', 'function run(name, serviceState = {}) {', /./],
  ['an object that can be replaced', 'const serviceState = {', 'let serviceState = {', /no `const serviceState/],
];

for (const [title, from, to, pattern] of BROKEN) {
  test(`the check fails for ${title}`, () => {
    assert.deepEqual(compare(SOURCE, REWRITTEN, OPTIONS).problems, []);
    assert.ok(REWRITTEN.includes(from));
    const { problems } = compare(SOURCE, REWRITTEN.replace(from, () => to), OPTIONS);
    assert.match(problems.join('\n'), pattern);
  });
}

test('the object may not be declared later than the first let was', () => {
  const block = /  const serviceState = \{[\s\S]*?settle: null \};\n/.exec(REWRITTEN)[0];
  const later = REWRITTEN.replace(block, '').replace("  // Built by a call", () => `${block}  // Built by a call`);
  assert.match(compare(SOURCE, later, OPTIONS).problems.join('\n'), /added, removed or moved/);
});

test('both commands work on a repository, before and after the commit', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-state-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const env = { ...process.env, GIT_CONFIG_GLOBAL: path.join(root, 'none'), GIT_CONFIG_NOSYSTEM: '1' };
  for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE']) delete env[key];
  const git = (...args) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', ...args], { cwd: root, env, stdio: 'ignore' });
  const run = (script, ...args) => {
    const result = spawnSync(process.execPath, [path.join(ROOT, 'scripts', script), 'service.js', '--scope', 'createService', '--object', 'serviceState', ...args], { cwd: root, env, encoding: 'utf8' });
    return { status: result.status, text: result.stdout + result.stderr };
  };
  const file = path.join(root, 'service.js');
  git('init', '-q');
  fs.writeFileSync(file, SOURCE);
  git('add', '-A');
  git('commit', '-qm', 'base');

  assert.equal(run('rewrite-state-object.js', '--dry-run').status, 0);
  assert.equal(fs.readFileSync(file, 'utf8'), SOURCE);
  assert.equal(run('rewrite-state-object.js').status, 0);
  assert.equal(fs.readFileSync(file, 'utf8'), REWRITTEN);
  assert.match(run('check-state-object-roundtrip.js').text, /OK: 6 variables/);
  git('add', '-A');
  git('commit', '-qm', 'state object');
  assert.equal(run('check-state-object-roundtrip.js', '--commit', 'HEAD').status, 0);

  fs.writeFileSync(file, SOURCE);
  git('add', '-A');
  git('commit', '-qm', 'back');
  fs.writeFileSync(file, REWRITTEN.replace('log(typeof', 'lgo(typeof'));
  const broken = run('check-state-object-roundtrip.js');
  assert.equal(broken.status, 1);
  assert.match(broken.text, /:lgo is not declared/);
});

test('the service files that need a state object can be rewritten', () => {
  // Their variable names, once rewritten, leave nothing for this test to do.
  for (const [file, scope] of [['src/main/recorder-service.js', 'createRecorderService'], ['src/main/history-qa-service.js', 'createHistoryQaService']]) {
    const text = fs.readFileSync(path.join(ROOT, file), 'utf8').replace(/\r\n/g, '\n');
    if (!/^ {2}let \w+ = /m.test(text.slice(text.indexOf(`function ${scope}(`)))) continue;
    assert.ok(rewrite(text, { scope, object: 'checkedState', label: file }).names.length > 0);
  }
});
