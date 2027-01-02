'use strict';

/**
 * The colours of "increase contrast", worked out from the style sheets, also for states that no screen of
 * more-contrast-renderer.test.js shows. And nothing of it may reach the two normal looks.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { listStyleSheets, readRendererFile } = require('./renderer-source-helpers');

const read = (sheet) => readRendererFile(`styles/${sheet}.css`).replace(/\/\*[\s\S]*?\*\//g, '');
const tokensOf = (text) => Object.fromEntries([...text.matchAll(/(--[\w-]+):\s*([^;]+);/g)].map(([, name, value]) => [name, value]));
const rootOf = (text) => tokensOf(/:root\s*\{([^}]*)\}/.exec(text)[1]);

const MORE = read('23-more-contrast');
const [, moreDark, moreLight] = MORE.split('@media').map((part) => (part.includes(':root') ? rootOf(part) : null));
const DARK = rootOf(read('01-foundation'));
const LIGHT = { ...DARK, ...rootOf(read('22-light-look')) };
const LOOKS = { dark: { ...DARK, ...moreDark }, light: { ...LIGHT, ...moreDark, ...moreLight } };

/** A colour with its tokens put in, as [r, g, b, a], or null for anything else. */
function resolve(value, tokens) {
  let text = value.replace('!important', '').trim();
  for (let match; (match = /var\((--[\w-]+)(?:,\s*((?:[^()]|\([^()]*\))*))?\)/.exec(text));) text = text.replace(match[0], tokens[match[1]] ?? match[2] ?? '');
  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(text)?.[1];
  if (hex) return [...(hex.length === 3 ? [...hex].map((digit) => digit + digit) : hex.match(/../g)).map((part) => parseInt(part, 16)), 1];
  const parts = /^rgba?\(([\d.,\s]+)\)$/.exec(text)?.[1].split(',').map(Number);
  return parts ? [...parts.slice(0, 3), parts[3] ?? 1] : null;
}
const over = (top, under) => [0, 1, 2].map((at) => top[at] * top[3] + under[at] * (1 - top[3])).concat(1);
const light = (color) => [0.2126, 0.7152, 0.0722].reduce((sum, share, at) => {
  const part = color[at] / 255;
  return sum + share * (part <= 0.04045 ? part / 12.92 : ((part + 0.055) / 1.055) ** 2.4);
}, 0);
function contrast(color, ground) {
  const [low, high] = [light(over(color, ground)), light(ground)].sort((a, b) => a - b);
  return (high + 0.05) / (low + 0.05);
}

/** Every rule outside the token sheets: where, its selector and its declarations. */
const RULES = listStyleSheets().filter((sheet) => !/23-/.test(sheet)).flatMap((sheet) => (
  [...readRendererFile(sheet).replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/([^{}]+)\{([^{}]*)\}/g)]
    .filter(([, selector]) => !selector.includes(':root'))
    .map(([, selector, body]) => ({
      rule: `${sheet} ${selector.trim().replace(/\s+/g, ' ')}`,
      set: Object.fromEntries([...body.matchAll(/(?:^|;)\s*([\w-]+):\s*([^;]+)/g)].map(([, name, value]) => [name, value.trim()])),
    }))
));
/** Inks that only stand on a fill, each with the fills it stands on. */
const ON_FILLS = {
  '--surface-0': ['--accent', '--accent-strong', '--crimson', '--emerald', '--emerald-hover-fill', '--amber'],
  '--on-fill': ['--accent', '--accent-deep'],
  '--discard-ink': ['--surface-1'],
};
/** Marks and icons, not words: 4.5 is enough. */
const MARKS = /\.meta-separator|\.search-icon|\.recording-row-day::after|\.gpu-cta-icon/;
/** These two only exist inside the recorder card, which is surface 1. */
const ON_THE_CARD = /\.track-mute-btn/;
/** On these, 22-light-look.css gives another ground, and the real page is measured. */
const MEASURED_ONLY = /\.error-details-text|\.meeting-item-snippet mark|\.chat-unload-model-btn:hover/;

for (const [look, tokens] of Object.entries(LOOKS)) {
  const surfaces = [0, 1, 2, 3, 4].map((step) => resolve(`var(--surface-${step})`, tokens));

  test(`${look}: every ink that a rule names reaches 7 to 1 on the surfaces and on the tint of its own rule`, () => {
    const low = [];
    let count = 0;
    for (const { rule, set } of RULES) {
      const ink = set.color && resolve(set.color, tokens);
      if (!ink || Object.keys(ON_FILLS).some((name) => set.color.includes(name)) || MEASURED_ONLY.test(rule)) continue;
      const fill = resolve(set.background || set['background-color'] || '', tokens);
      // No tint lies on the lightest surface, which is itself a state of a control.
      let grounds = fill ? surfaces.slice(0, 4).map((surface) => over(fill, surface)) : surfaces;
      if (ON_THE_CARD.test(rule)) grounds = [fill ? over(fill, surfaces[1]) : surfaces[1]];
      count += 1;
      const ratio = Math.min(...grounds.map((ground) => contrast(ink, ground)));
      if (ratio < (MARKS.test(rule) ? 4.5 : 7)) low.push(`${ratio.toFixed(2)} ${rule} ${set.color}`);
    }
    assert.ok(count > 300, `only ${count} inks`);
    assert.deepEqual(low, []);
  });

  test(`${look}: the inks on a fill reach 7 to 1`, () => {
    for (const [ink, fills] of Object.entries(ON_FILLS)) {
      for (const fill of fills) assert.ok(contrast(resolve(`var(${ink})`, tokens), resolve(`var(${fill})`, tokens)) >= 7, `${ink} on ${fill}`);
    }
  });

  test(`${look}: speakers reach 7 to 1, and dots of tags, lines and the full part of a bar 4.5 to 1`, () => {
    for (const speaker of [1, 2, 3, 4, 5, 6]) {
      for (const surface of surfaces) assert.ok(contrast(resolve(`var(--speaker-${speaker})`, tokens), surface) >= 7, `speaker ${speaker}`);
    }
    const tags = Object.keys(tokens).filter((name) => name.startsWith('--tag-'));
    assert.equal(tags.length, 11);
    for (const tag of tags) {
      const dot = resolve(tag.endsWith('-rgb') ? `rgba(var(${tag}), 1)` : `var(${tag})`, tokens);
      for (const surface of surfaces) assert.ok(contrast(dot, surface) >= 4.5, tag);
    }
    for (const fill of ['--accent', '--sky']) assert.ok(contrast(resolve(`var(${fill})`, tokens), resolve('var(--bar-empty)', tokens)) >= 4.5, fill);

    const low = [];
    let count = 0;
    for (const { rule, set } of RULES) {
      for (const [name, value] of Object.entries(set)) {
        // The ring that turns in a busy button is no line of a control, and what parts two halves of a filled button lies on the fill.
        if (!/^(?:border(?!-radius|-width|-style)|outline(?:-color)?$)/.test(name) || /is-loading|record-mode-toggle/.test(rule)) continue;
        const color = /(?:rgba?|var)\((?:[^()]|\((?:[^()]|\([^()]*\))*\))*\)/.exec(value)?.[0];
        const line = color && resolve(color, tokens);
        if (!line) continue;
        count += 1;
        const ratio = Math.min(...surfaces.map((surface) => contrast(line, surface)));
        if (ratio < 4.5) low.push(`${ratio.toFixed(2)} ${rule} ${name}: ${value}`);
      }
    }
    assert.ok(count > 200, `only ${count} lines`);
    assert.deepEqual(low, []);
  });
}

test('a ring that turns has one part that differs clearly from the rest, or it seems to stand still', () => {
  // The ring of a busy button lies on the fill of the button and keeps its own colours.
  const rings = RULES.filter(({ rule, set }) => set.border && set['border-top-color'] && /\bspin/.test(set.animation) && !/is-loading/.test(rule));
  assert.ok(rings.length >= 4, `only ${rings.length} rings`);
  const [, selector, body] = /([^{}]*\.loading-spinner[^{}]*)\{([^}]*)\}/.exec(MORE);
  const sides = [...body.matchAll(/border-(?:right|bottom|left)-color:\s*([^;]+);/g)].map((match) => match[1]);
  assert.equal(sides.length, 3);
  for (const { rule, set } of rings) {
    assert.ok(selector.split(',').some((name) => rule.endsWith(` ${name.trim()}`)), rule);
    for (const [look, tokens] of Object.entries(LOOKS)) {
      for (const side of sides) assert.ok(contrast(resolve(set['border-top-color'], tokens), resolve(side, tokens)) >= 4.5, `${look} ${rule}`);
    }
  }
});

test('the normal looks get nothing of it, and the surfaces stay', () => {
  const queries = [...MORE.matchAll(/@media ([^{]+)\{/g)].map((match) => match[1].trim());
  assert.deepEqual(queries, ['(prefers-contrast: more)', '(prefers-contrast: more) and (prefers-color-scheme: light)']);
  assert.equal(MORE.slice(0, MORE.indexOf('@media')).trim(), '');
  for (const name of Object.keys({ ...moreDark, ...moreLight })) assert.doesNotMatch(name, /^--surface-/);

  // A token that only exists with more contrast needs the usual value beside it, wherever a rule names it.
  const own = Object.keys({ ...moreDark, ...moreLight }).filter((name) => !(name in LIGHT));
  assert.deepEqual(own.sort(), ['--bar-empty', '--discard-ink', '--faded-strength', '--line-strength']);
  for (const sheet of listStyleSheets().filter((file) => !file.includes('23-'))) {
    for (const name of own) assert.doesNotMatch(readRendererFile(sheet), new RegExp(`${name}(?:\\)|:)`), `${sheet} ${name}`);
  }
});

test('every token of the light look that is a colour has its own value with more contrast in light', () => {
  // Otherwise the value for the dark look would reach it.
  const dark = Object.keys(moreDark).filter((name) => !(name in moreLight));
  assert.deepEqual(dark.sort(), ['--bar-empty', '--faded-strength', '--line-strength']);
});

/** How far apart two colours look (the distance in OKLab). */
function distance(one, other) {
  const [a, b] = [one, other].map((color) => {
    const [red, green, blue] = color.map((part) => { const share = part / 255; return share <= 0.04045 ? share / 12.92 : ((share + 0.055) / 1.055) ** 2.4; });
    const long = Math.cbrt(0.4122214708 * red + 0.5363325363 * green + 0.0514459929 * blue);
    const middle = Math.cbrt(0.2119034982 * red + 0.6806995451 * green + 0.1073969566 * blue);
    const short = Math.cbrt(0.0883024619 * red + 0.2817188376 * green + 0.6299787005 * blue);
    return [0.2104542553 * long + 0.793617785 * middle - 0.0040720468 * short, 1.9779984951 * long - 2.428592205 * middle + 0.4505937099 * short, 0.0259040371 * long + 0.7827717662 * middle - 0.808675766 * short];
  });
  return Math.hypot(...a.map((part, at) => part - b[at]));
}

test('speakers and tags are as easy to tell apart as in the normal look', () => {
  for (const [look, normal] of Object.entries({ dark: DARK, light: LIGHT })) {
    for (const kind of ['speaker', 'tag']) {
      const names = Object.keys(DARK).filter((name) => new RegExp(`^--${kind}-(\\d|[a-z-]+-rgb|other)$`).test(name));
      assert.ok(names.length >= 6, `${names.length} of ${kind}`);
      const closest = (tokens) => {
        const colors = names.map((name) => resolve(name.endsWith('-rgb') ? `rgb(${tokens[name]})` : tokens[name], tokens));
        return Math.min(...colors.flatMap((color, at) => colors.slice(at + 1).map((other) => distance(color, other))));
      };
      const [more, usual] = [closest(LOOKS[look]), closest(normal)];
      assert.ok(more >= usual, `${look} ${kind}: ${more.toFixed(3)}, usually ${usual.toFixed(3)}`);
    }
  }
});

test('a button or device list that cannot be used lies on the lowest ground, because its ink alone hardly tells', () => {
  const [, selector, body] = /([^{}]*\.btn:disabled[^{}]*)\{([^}]*)\}/.exec(MORE) || [];
  assert.ok(selector?.includes('select.device-select:disabled'));
  const ground = /background:\s*([^;]+) !important;/.exec(body)[1];
  for (const [look, tokens] of Object.entries(LOOKS)) {
    assert.notDeepEqual(resolve(ground, tokens), resolve('var(--surface-3)', tokens), look);
    assert.ok(contrast(resolve('var(--text-tertiary)', tokens), resolve(ground, tokens)) >= 7, look);
  }
});

test('the theme of the new window has the colours of this page, in all four looks', () => {
  const theme = fs.readFileSync(path.join(__dirname, '../../native/app/crates/window/src/theme.rs'), 'utf8');
  const rows = Object.fromEntries([...theme.matchAll(/^ {4}(\w+): ((?:0x[0-9a-f]{8}(?:, )?){4});$/gm)]
    .map(([, name, values]) => [name, values.split(', ').map((value) => value.slice(2))]));
  const inHex = ([r, g, b, a]) => [r, g, b, Math.round(a * 255)].map((part) => part.toString(16).padStart(2, '0')).join('');
  let count = 0;
  for (const [at, tokens] of [DARK, LIGHT, LOOKS.dark, LOOKS.light].entries()) {
    for (const [token, value] of Object.entries(tokens)) {
      const color = resolve(/^\d+, \d+, \d+$/.test(value) ? `rgb(${value})` : value, tokens);
      if (!color) continue;
      const name = token.slice(2).replace(/-rgb$/, '').replaceAll('-', '_');
      assert.equal(rows[name]?.[at], inHex(color), `${token}, look ${at}`);
      count += 1;
    }
  }
  assert.ok(count > 400, `only ${count} colours were compared`);
});
