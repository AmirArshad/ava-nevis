'use strict';

/**
 * Each look is a set of tokens. A colour written anywhere else would stay as it is in the
 * other look, so style sheets, scripts and the page name a token.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { ROOT } = require('./source-scan-helpers');
const { listStyleSheets, readRendererFile } = require('./renderer-source-helpers');

/** The only files where a token may be given a literal colour. */
const TOKEN_SHEETS = new Set(['styles/01-foundation.css', 'styles/22-light-look.css', 'styles/23-more-contrast.css']);

// Hex, and colour functions that start with a number: rgba(var(--x-rgb), 0.5) is a token.
const LITERAL = /#(?:[0-9a-f]{8}|[0-9a-f]{6}|[0-9a-f]{3,4})(?![\w-])|\b(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch)\(\s*[\d.]/gi;
const NAMED = /(?<![-\w])(?:white|black|red|green|blue|yellow|orange|gray|grey|purple|pink|brown)(?![-\w(])/gi;

const stripComments = (text) => text.replace(/\/\*[\s\S]*?\*\//g, (comment) => comment.replace(/[^\n]/g, ''));

function findInStyles(css, isTokenSheet) {
  const found = [];
  stripComments(css).split(/(?<=[;{}])/).forEach((statement) => {
    const colon = statement.indexOf(':');
    const property = statement.slice(0, colon).trim();
    const value = statement.slice(colon + 1);
    if (colon < 0 || /[{]\s*$/.test(value) || /^(?:-webkit-)?mask(?:-image)?$/.test(property)) return;
    if (isTokenSheet && property.startsWith('--')) return;
    for (const match of [...value.matchAll(LITERAL), ...value.matchAll(NAMED)]) found.push(`${property}: ${match[0]}`);
  });
  return found;
}

test('no style sheet writes a colour outside the token definitions', () => {
  for (const sheet of listStyleSheets()) {
    assert.deepEqual(findInStyles(readRendererFile(sheet), TOKEN_SHEETS.has(sheet)), [], sheet);
  }
});

test('no script of the page and no markup writes a colour', () => {
  const dir = path.join(ROOT, 'src/renderer');
  const files = fs.readdirSync(dir).filter((file) => file.endsWith('.js') || file.endsWith('.html'));
  assert.ok(files.length > 50);
  for (const file of files) {
    // A link to a place of the page (#updates) and an entity (&#039;) are no colours.
    const source = readRendererFile(file).replace(/(?:href="|&)#[\w-]+|getElementById\([^)]*\)|querySelector(?:All)?\([^)]*\)/g, '');
    assert.deepEqual(source.match(LITERAL) || [], [], file);
  }
});

test('a colour written into a rule is found', () => {
  assert.deepEqual(findInStyles('.a { color: #fff; }', false), ['color: #fff']);
  assert.deepEqual(findInStyles('.a { background: rgba(0, 0, 0, 0.2) }', true), ['background: rgba(0']);
  assert.deepEqual(findInStyles('.a { border: 1px solid white; }', false), ['border: white']);
  assert.deepEqual(findInStyles('.a { --x: #101214; }', false), ['--x: #101214']);
  assert.deepEqual(findInStyles(':root { --x: #101214; } .a { color: rgba(var(--x-rgb), 0.4); white-space: nowrap; }', true), []);
});
