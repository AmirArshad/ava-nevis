'use strict';

/**
 * The faces are part of the app: the files of an official release, unchanged, loaded from the app's
 * own folder. A pin in legal/ says where each file comes from and what it hashes to. When a font
 * moves to a newer release, its pin, its licence text and the notices move with it.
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
/** What the page calls each pinned font, and the line ending that its licence was published with. */
const FONTS = [
  { pinFile: 'legal/CASCADIA-MONO.json', families: ['Cascadia Mono'], licenceEnd: '\r\n' },
  // One file under two names: the Arabic blocks only, and everything it holds for right-to-left lines.
  { pinFile: 'legal/VAZIRMATN.json', families: ['Vazirmatn', 'Vazirmatn Arabic'], licenceEnd: '\n' },
];
const FORMATS = { '.woff2': 'woff2', '.ttf': 'truetype' };
const readPin = (pinFile) => JSON.parse(readUtf8(path.join(ROOT, pinFile)));
const pinnedFiles = () => FONTS.flatMap(({ pinFile }) => readPin(pinFile).files);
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
  const files = pinnedFiles();
  for (const { pinFile } of FONTS) assert.ok(readPin(pinFile).files.length, pinFile);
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

test('the page asks for each bundled face by name, with every weight and style that the files hold', () => {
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
  const expected = FONTS.flatMap(({ pinFile, families }) => readPin(pinFile).files.flatMap((file) => families.map((family) => ({
    family, style: file.style, weights: file.weights.join(' '), format: FORMATS[path.extname(file.path)], path: file.path,
  }))));
  const inOrder = (list) => list.map((face) => JSON.stringify(face)).sort();
  assert.deepEqual(inOrder(described), inOrder(expected));
});

/** The code points of a `unicode-range` descriptor without wildcards, as [first, last] pairs. */
const readRanges = (text) => text.split(',').map((part) => {
  const [, first, last] = /^\s*U\+([0-9a-f]+)(?:-([0-9a-f]+))?\s*$/i.exec(part) || assert.fail(`${part} is a range`);
  return [parseInt(first, 16), parseInt(last || first, 16)];
});

test('in a left-to-right line, Vazirmatn takes the Arabic script and nothing that Cascadia Mono should draw', () => {
  const [face] = listFontFaces().filter((one) => unquote(one['font-family']) === 'Vazirmatn Arabic');
  const ranges = readRanges(face['unicode-range']);
  const takes = (point) => ranges.some(([first, last]) => point >= first && point <= last);
  const missing = (text) => [...text].filter((character) => !takes(character.codePointAt(0)));

  // Persian and Arabic letters, both kinds of digits, the Arabic marks of punctuation, the zero-width
  // (non-)joiner, and presentation forms such as the rial sign and lam-alef.
  assert.deepEqual(missing('سلام پچژگکی ۰۱۲۳۴۵۶۷۸۹ ٠١٢٣٤٥٦٧٨٩ ،؛؟٪ \u200c\u200d \uFB50\uFDFC\uFE8D\uFEFC'.replace(/ /g, '')), []);
  // Extended letters of other languages that use the script.
  assert.deepEqual(missing('\u0750\u08A0\u0870'), []);

  const arabic = [[0x600, 0x6ff], [0x750, 0x77f], [0x870, 0x89f], [0x8a0, 0x8ff], [0x200c, 0x200d], [0xfb50, 0xfdff], [0xfe70, 0xfeff]];
  for (const [first, last] of ranges) {
    // Latin letters, digits, spaces, full stops, quotes, dashes, Greek, Cyrillic and Hebrew are outside all of these.
    assert.ok(arabic.some(([low, high]) => first >= low && last <= high), `U+${first.toString(16)}-${last.toString(16)} is Arabic`);
  }
});

test('right-to-left lines get the whole of Vazirmatn', () => {
  const [face, ...others] = listFontFaces().filter((one) => unquote(one['font-family']) === 'Vazirmatn');
  assert.deepEqual(others, []);
  assert.equal(face['unicode-range'], undefined);
});

test('the page can load a font from the app only', () => {
  const [, policy] = /http-equiv="Content-Security-Policy" content="([^"]*)"/.exec(readRendererFile('index.html'));
  const directives = new Map(policy.split(';').map((part) => part.trim().split(/\s+/)).map(([name, ...values]) => [name, values]));
  assert.deepEqual(directives.get('font-src') || directives.get('default-src'), ["'self'"]);
});

test('each pin, the notices and the licence file tell one story', () => {
  for (const { pinFile, licenceEnd } of FONTS) {
    const { name, release, files, license } = readPin(pinFile);
    const row = readUtf8(path.join(ROOT, 'THIRD_PARTY_NOTICES.md')).split('\n').find((line) => line.startsWith(`| [${name}]`));
    const text = readUtf8(path.join(ROOT, license.file));
    for (const [where, contents] of [[`${name} in the notices`, row], [license.file, text]]) {
      assert.ok(contents, where);
      assert.deepEqual([...new Set(contents.match(/\bv\d+\.\d+\b/g))], [release], where);
      assert.deepEqual(contents.match(/\b[0-9a-f]{64}\b/g).sort(), files.map((file) => file.sha256).sort(), where);
      assert.match(contents, /SIL Open Font License/i, where);
    }
    assert.ok(row.includes(`(${license.file})`) && row.includes(`(${pinFile})`), name);
    assert.ok(row.includes(license.copyright), name);

    // Under the facts stands the licence of the font as the project published it, with its own line ending.
    const original = text.slice(text.indexOf('\nCopyright ') + 1);
    assert.equal(sha256(original.replace(/\r?\n/g, licenceEnd)), license.sha256, name);
    assert.ok(original.replace(/\s+/g, ' ').startsWith(license.copyright), name);
    assert.ok(license.sourceUrl.includes(`/${release}/`), name);
  }
});

test('the pins name the official release of each file', () => {
  const cascadia = readPin('legal/CASCADIA-MONO.json');
  assert.equal(cascadia.archive.downloadUrl, `https://github.com/microsoft/cascadia-code/releases/download/${cascadia.release}/CascadiaCode-${cascadia.release.slice(1)}.zip`);
  assert.match(cascadia.archive.sha256, /^[0-9a-f]{64}$/);

  // Vazirmatn is one file of a tag, under a name without brackets here.
  const vazirmatn = readPin('legal/VAZIRMATN.json');
  for (const file of vazirmatn.files) {
    const original = file.originalPath.split('/').map(encodeURIComponent).join('/');
    assert.equal(file.downloadUrl, `https://raw.githubusercontent.com/rastikerdar/vazirmatn/${vazirmatn.release}/${original}`);
    assert.doesNotMatch(path.basename(file.path), /[[\]]/);
  }
});

test('the fonts go into the app, and their licences and sources into every installer', (t) => {
  assert.ok(pkg.build.files.includes('src/**/*'));
  assert.deepEqual(pkg.build.files.filter((pattern) => /^!.*(font|woff|ttf)/i.test(pattern)), []);
  const staged = fs.mkdtempSync(path.join(os.tmpdir(), 'font-legal-'));
  t.after(() => fs.rmSync(staged, { recursive: true, force: true }));
  stageLegalBundle(staged);
  for (const file of FONTS.flatMap(({ pinFile }) => [pinFile, readPin(pinFile).license.file])) {
    assert.deepEqual(fs.readFileSync(path.join(staged, path.basename(file))), fs.readFileSync(path.join(ROOT, file)));
  }
});

test('the window of the new app has the same fonts, one file for each weight, and their pins lead to these', () => {
  const folder = path.join(ROOT, 'native', 'app', 'fonts');
  const made = [];
  for (const { pinFile } of FONTS) {
    const page = readPin(pinFile);
    const pin = readPin(`native/app/fonts/${path.basename(pinFile)}`);
    assert.equal(pin.release, page.release);
    assert.ok(page.files.some((file) => file.path === pin.source.path && file.sha256 === pin.source.sha256), pin.name);
    assert.deepEqual(pin.license, { id: page.license.id, copyright: page.license.copyright, file: page.license.file });
    assert.deepEqual(pin.files.map((file) => file.weight), [400, 600]);
    for (const file of pin.files) {
      const bytes = fs.readFileSync(path.join(ROOT, file.path));
      assert.deepEqual({ size: bytes.length, sha256: sha256(bytes) }, { size: file.size, sha256: file.sha256 }, file.path);
      made.push(path.basename(file.path));
    }
  }
  assert.deepEqual(fs.readdirSync(folder).filter((name) => name.endsWith('.ttf')).sort(), made.sort(), 'no font without a source');
});
