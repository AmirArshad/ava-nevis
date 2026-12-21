'use strict';

/**
 * The style sheets were cut out of one file, and later rules override earlier ones, so their
 * order is part of the design. They load by the number in their name. Each must be whole on
 * its own: a cut inside a rule or a comment makes the browser drop the rule after it.
 * Nothing here is recorded, so a change to the styles needs no change to this test.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { ROOT } = require('./source-scan-helpers');
const { listStyleSheets, readRendererFile } = require('./renderer-source-helpers');

const RENDERER_DIR = path.join(ROOT, 'src/renderer');

/** Why a style sheet cannot stand on its own, or null. */
function findOpenEnd(css) {
  let depth = 0;
  let statement = false; // text of a rule or an at-rule that is not finished yet
  for (const [token] of css.matchAll(/\/\*[\s\S]*?\*\/|"(?:\\[\s\S]|[^"\\\n])*"|'(?:\\[\s\S]|[^'\\\n])*'|\/\*|\*\/|\s+|[\s\S]/g)) {
    if (/^\s/.test(token) || (token.startsWith('/*') && token.length > 2)) continue;
    if (token === '/*') return 'ends inside a comment';
    if (token === '*/') return 'starts inside a comment';
    if (token === '"' || token === "'") return 'has a string that does not end';
    if (token === '{') depth += 1;
    if (token === '}') depth -= 1;
    if (depth < 0) return 'closes a rule that it did not open';
    statement = !'{};'.includes(token);
  }
  if (depth) return 'ends inside a rule';
  return statement ? 'ends inside a selector or a declaration' : null;
}

test('the page loads every style sheet of the folder, in the order of the numbers', () => {
  const sheets = listStyleSheets();
  const files = fs.readdirSync(RENDERER_DIR, { recursive: true }).filter((file) => file.endsWith('.css')).map((file) => file.split(path.sep).join('/'));
  assert.deepEqual(sheets, files.sort());
  sheets.forEach((file, index) => assert.match(file, new RegExp(`^styles/${String(index + 1).padStart(2, '0')}-[a-z-]+\\.css$`)));
  // Any other way to load one would escape the check above.
  assert.equal((readRendererFile('index.html').match(/<link\b|<style\b/g) || []).length, sheets.length);
  for (const file of sheets) assert.doesNotMatch(readRendererFile(file), /@import/, file);
});

test('each style sheet starts and ends outside any rule and any comment', () => {
  for (const file of listStyleSheets()) {
    const css = readRendererFile(file);
    assert.equal(findOpenEnd(css), null, file);
    assert.match(css, /^\/\*/, `${file} starts with a comment that says what it holds`);
    assert.ok(css.endsWith('\n'), `${file} ends with a line break`);
  }
});

test('a cut in the wrong place is found', () => {
  const css = '/* ====\n   Title } "\n   ==== */\n.a::before {\n  content: "}/*";\n}\n@media (x) {\n  .b, .c { color: red }\n}\n';
  assert.equal(findOpenEnd(css), null);
  const lines = css.split('\n');
  const standsAlone = (part) => findOpenEnd(part.join('\n')) === null;
  // Only the lines after the comment and after the first rule are good places for a cut.
  for (let count = 1; count < 9; count += 1) {
    const good = count === 3 || count === 6;
    assert.deepEqual([standsAlone(lines.slice(0, count)), standsAlone(lines.slice(count))], [good, good], `cut after line ${count}`);
  }
  assert.equal(findOpenEnd('a comment\n==== */\n.a { color: red }\n'), 'starts inside a comment');
  assert.equal(findOpenEnd('.a,\n'), 'ends inside a selector or a declaration');
});
