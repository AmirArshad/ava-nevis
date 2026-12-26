'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const test = require('node:test');
const { hideLinks } = require('./fake-element-links');

/** Runs in a process of its own with little memory, because the fault this guards against fills it. */
function failOnLinkedElements(helpersPath) {
  const strict = require('node:assert/strict');
  const { createFakePage } = require(helpersPath);
  const { document } = createFakePage();
  const rows = Array.from({ length: 40 }, () => document.createElement('div'));
  document.body.append(...rows);
  for (const row of rows) row.append(...Array.from({ length: 49 }, () => document.createElement('span')));
  const [first, second] = rows[0].children;
  first.addEventListener('click', () => second);
  const attempt = (name, left, right) => {
    const start = performance.now();
    try { strict[name](left, right); } catch (error) { return [error.code, Math.round(performance.now() - start)]; }
    return ['no failure', 0];
  };
  const results = [
    attempt('equal', first, second), attempt('deepEqual', first, second), attempt('deepEqual', [first], [second]),
    attempt('equal', document, first), attempt('deepEqual', rows, [...rows].reverse()),
  ];
  strict.equal(first, rows[0].firstChild);
  strict.deepEqual(rows[0].children, [...rows[0].childNodes]);
  process.stdout.write(JSON.stringify(results));
}

test('a failing assertion on linked page elements fails fast and with little memory', () => {
  const { NODE_OPTIONS: _ignored, ...env } = process.env;
  const child = spawnSync(process.execPath, [
    '--max-old-space-size=128', '-e', `(${failOnLinkedElements})(${JSON.stringify(require.resolve('./renderer-page-helpers'))})`,
  ], { env, encoding: 'utf8', timeout: 60_000 });
  assert.equal(child.status, 0, child.stderr.slice(-600));
  const results = JSON.parse(child.stdout);
  assert.deepEqual(results.map(([code]) => code), Array(5).fill('ERR_ASSERTION'));
  assert.ok(results.every(([, duration]) => duration < 5000), child.stdout);
});

test('hidden links still work, and two elements of the same shape are not equal', () => {
  class Node { get firstChild() { return 'from the class'; } }
  const parent = hideLinks({ tagName: 'DIV', children: [] });
  const child = hideLinks({ tagName: 'P', parentNode: null });
  const twin = hideLinks({ tagName: 'P', parentNode: null });
  child.parentNode = parent;
  child.parentElement = parent;
  parent.children = [child];

  assert.ok(child.parentNode === parent && child.parentElement === parent && parent.children[0] === child);
  assert.deepEqual([Object.keys(parent), Object.keys(child)], [['tagName', 'fakeElementNumber'], ['tagName', 'fakeElementNumber']]);
  assert.notDeepEqual(child, twin);
  assert.equal(hideLinks(new Node()).firstChild, 'from the class');
});
