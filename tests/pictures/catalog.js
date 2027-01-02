'use strict';

/** catalog.json and CATALOG.md of a folder of pictures, made from the files that are in it. */

const fs = require('node:fs');
const path = require('node:path');

const FILE = /^(.+)--(dark|light)--([a-z0-9]+)\.png$/;
/** The window of each size name, in CSS pixels. The pictures have twice as many. */
const sizeOf = (file) => {
  const header = Buffer.alloc(24);
  const handle = fs.openSync(file, 'r');
  fs.readSync(handle, header, 0, 24, 0);
  fs.closeSync(handle);
  return [header.readUInt32BE(16) / 2, header.readUInt32BE(20) / 2];
};

function readScreens(out) {
  const { SCREENS } = require('./screens');
  const expected = new Map(SCREENS.map((screen) => [screen.contrast ? `${screen.name}-contrast` : screen.name, screen.expect]));
  const screens = new Map();
  const sizes = {};
  for (const file of fs.readdirSync(out).sort()) {
    const [, name, look, size] = FILE.exec(file) || [];
    if (!name) continue;
    if (!screens.has(name)) {
      const text = `text/${name.replace(/-contrast$/, '')}.txt`;
      screens.set(name, { screen: name, area: name.split('-')[0], shows: expected.get(name), text: fs.existsSync(path.join(out, text)) ? text : null, files: {} });
    }
    screens.get(name).files[`${look}-${size}`] = file;
    sizes[size] ??= sizeOf(path.join(out, file));
  }
  return { sizes, screens: [...screens.values()] };
}

function toMarkdown({ sizes, screens }) {
  const lines = [
    '# Pictures of the Electron page', '',
    'A picture is `<screen>--<dark|light>--<size>.png`. `text/<screen>.txt` has the words on it: search there to find a screen.',
    '`shows` is the CSS selector, in src/renderer, of what the screen is about. catalog.json has the same as data.', '',
    `Sizes in CSS pixels (files have twice as many): ${Object.entries(sizes).map(([size, [w, h]]) => `${size} ${w}x${h}`).join(', ')}.`,
  ];
  let area = '';
  for (const entry of screens) {
    if (entry.area !== area) lines.push('', `## ${area = entry.area}`, '', '| screen | shows | sizes |', '|---|---|---|');
    const found = [...new Set(Object.keys(entry.files).map((key) => key.split('-')[1]))];
    lines.push(`| ${entry.screen} | \`${entry.shows || ''}\` | ${found.join(' ')} |`);
  }
  return `${lines.join('\n')}\n`;
}

function writeCatalog(out) {
  const catalog = readScreens(out);
  fs.writeFileSync(path.join(out, 'catalog.json'), `${JSON.stringify(catalog, null, 1)}\n`);
  fs.writeFileSync(path.join(out, 'CATALOG.md'), toMarkdown(catalog));
}

module.exports = { writeCatalog };
