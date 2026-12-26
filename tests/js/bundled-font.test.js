'use strict';

/**
 * The monospaced face is part of the app: the files of an official release, unchanged, loaded from
 * the app's own folder. legal/CASCADIA-MONO.json says where they come from and what they hash to.
 * When the font moves to a newer release, that file, the licence text and the notices move with it.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const pkg = require('../../package.json');
const { stageLegalBundle } = require('../../build/prepare-resources');
const { listStyleSheets, readRendererFile } = require('./renderer-source-helpers');
const { ROOT, readUtf8 } = require('./source-scan-helpers');

const RENDERER_DIR = path.join(ROOT, 'src', 'renderer');
const PIN_FILE = 'legal/CASCADIA-MONO.json';
const pin = () => JSON.parse(readUtf8(path.join(ROOT, PIN_FILE)));
const sha256 = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');
const withoutComments = (css) => css.replace(/\/\*[\s\S]*?\*\//g, '');
const unquote = (text) => text.trim().replace(/^(["'])(.*)\1$/, '$2');

/** Every address a style sheet loads something from. */
const listAddresses = (css) => [...withoutComments(css).matchAll(/url\(\s*("[^"]*"|'[^']*'|[^)]*)\s*\)|@import\s+("[^"]*"|'[^']*')/gi)]
  .map((match) => unquote(match[1] ?? match[2]));

/** Why an address in this style sheet is not a file of the app, or null. */
function findOutsideAddress(address, sheet) {
  if (/^[a-z][a-z0-9+.-]*:/i.test(address) || /^[\\/]/.test(address)) return 'is not a relative path';
  const file = path.resolve(RENDERER_DIR, path.dirname(sheet), address);
  if (!file.startsWith(RENDERER_DIR + path.sep)) return 'leaves src/renderer';
  return fs.existsSync(file) && fs.statSync(file).isFile() ? null : 'does not exist';
}

/** The @font-face rules of the page, as objects of their descriptors. */
const listFontFaces = () => listStyleSheets().flatMap((sheet) => [...withoutComments(readRendererFile(sheet)).matchAll(/@font-face\s*\{([^}]*)\}/g)]
  .map((match) => ({
    sheet,
    ...Object.fromEntries(match[1].split(';').filter((line) => line.trim()).map((line) => {
      const colon = line.indexOf(':');
      return [line.slice(0, colon).trim(), line.slice(colon + 1).trim()];
    })),
  })));

test('the font files are the ones that were written down, byte for byte', () => {
  const { files } = pin();
  assert.ok(files.length);
  for (const file of files) {
    const bytes = fs.readFileSync(path.join(ROOT, file.path));
    assert.deepEqual({ size: bytes.length, sha256: sha256(bytes) }, { size: file.size, sha256: file.sha256 }, file.path);
  }
  const inFolder = fs.readdirSync(path.join(RENDERER_DIR, 'fonts')).map((name) => `src/renderer/fonts/${name}`);
  assert.deepEqual(inFolder.sort(), files.map((file) => file.path).sort(), 'no font without a source');
});

test('no style sheet can send a request out of the app', () => {
  const found = [];
  for (const sheet of listStyleSheets()) {
    const css = readRendererFile(sheet);
    for (const address of listAddresses(css)) {
      found.push(address);
      assert.equal(findOutsideAddress(address, sheet), null, `${sheet}: ${address}`);
    }
    assert.doesNotMatch(withoutComments(css), /:\/\//, `${sheet} names an address in another way`);
  }
  assert.ok(found.length, 'the fonts at least are loaded from a file');

  const sheet = 'styles/01-foundation.css';
  const outside = '@import "https://a.example/x.css"; .a { src: url(//b.example/x.woff2) } .b { src: url( "../../main.js" ), url(\'../fonts/none.woff2\') }';
  assert.deepEqual(listAddresses(outside).map((address) => findOutsideAddress(address, sheet)), [
    'is not a relative path', 'is not a relative path', 'leaves src/renderer', 'does not exist',
  ]);
});

test('the page asks for the bundled face by name, with every weight and style that the files hold', () => {
  const { name, files } = pin();
  const faces = listFontFaces();
  const described = faces.map((face) => {
    // A local() here would let a copy that is installed on the computer win over the pinned one.
    const [, address, format] = /^url\(([^)]*)\)\s*format\(([^)]*)\)$/.exec(face.src) || assert.fail(`${face.src} is one file and nothing else`);
    return {
      family: unquote(face['font-family']),
      style: face['font-style'],
      weights: face['font-weight'],
      format: unquote(format),
      path: path.posix.join('src/renderer', path.posix.dirname(face.sheet), unquote(address)),
    };
  });
  assert.deepEqual(described, files.map((file) => ({
    family: name, style: file.style, weights: file.weights.join(' '), format: 'woff2', path: file.path,
  })));
});

test('the system faces stay behind the bundled one', () => {
  const [value, ...others] = [...withoutComments(listStyleSheets().map(readRendererFile).join('')).matchAll(/--font-mono:([^;]*);/g)].map((match) => match[1]);
  assert.deepEqual(others, [], '--font-mono is set once');
  const families = value.split(',').map(unquote);
  assert.equal(families[0], pin().name);
  // Windows, macOS and Linux each find one of these when a character is not in the bundled face.
  for (const family of ['Consolas', 'Menlo', 'ui-monospace']) assert.ok(families.includes(family), family);
  assert.equal(families.at(-1), 'monospace');
});

test('the pin, the notices and the licence file tell one story', () => {
  const { name, release, archive, files, license } = pin();
  assert.equal(archive.downloadUrl, `https://github.com/microsoft/cascadia-code/releases/download/${release}/CascadiaCode-${release.slice(1)}.zip`);
  assert.match(archive.sha256, /^[0-9a-f]{64}$/);

  const row = readUtf8(path.join(ROOT, 'THIRD_PARTY_NOTICES.md')).split('\n').find((line) => line.startsWith(`| [${name}]`));
  const text = readUtf8(path.join(ROOT, license.file));
  for (const [where, contents] of [['notices', row], [license.file, text]]) {
    assert.ok(contents, where);
    assert.deepEqual([...new Set(contents.match(/\bv\d{4}\.\d+\b/g))], [release], where);
    assert.deepEqual(contents.match(/\b[0-9a-f]{64}\b/g).sort(), files.map((file) => file.sha256).sort(), where);
    assert.match(contents, /SIL Open Font License/i, where);
  }
  assert.ok(row.includes(`(${license.file})`) && row.includes(`(${PIN_FILE})`));
  assert.ok(row.includes(license.copyright));

  // Under the facts stands the licence of the font as the project published it, which ends its lines with CRLF.
  const original = text.slice(text.indexOf('Copyright (c)'));
  assert.equal(sha256(original.replace(/\r?\n/g, '\r\n')), license.sha256);
  assert.ok(original.replace(/\s+/g, ' ').startsWith(license.copyright));
  assert.ok(license.sourceUrl.includes(`/${release}/`));
});

test('the font goes into the app, and its licence and source into every installer', (t) => {
  assert.ok(pkg.build.files.includes('src/**/*'));
  assert.deepEqual(pkg.build.files.filter((pattern) => /^!.*(font|woff)/i.test(pattern)), []);
  const staged = fs.mkdtempSync(path.join(os.tmpdir(), 'font-legal-'));
  t.after(() => fs.rmSync(staged, { recursive: true, force: true }));
  stageLegalBundle(staged);
  for (const file of [PIN_FILE, pin().license.file]) {
    assert.deepEqual(fs.readFileSync(path.join(staged, path.basename(file))), fs.readFileSync(path.join(ROOT, file)));
  }
});
