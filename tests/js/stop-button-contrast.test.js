'use strict';

/**
 * The Stop button and the labels after it must be easy to read in every state. Three rules in two
 * style sheets set the Stop colours, so one of them can drift from the others unseen.
 * This test applies the page's style sheets to the record controls as the browser would (order,
 * weight of the selector, !important, var(), inherited colours) and measures what comes out.
 * Rules inside @media count as if they applied, so none of them can hide a weaker colour.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const { listStyleSheets, readRendererFile } = require('./renderer-source-helpers');

const READABLE = 4.5; // WCAG AA for text of this size

/** Splits at a separator that is not inside brackets or quotes. */
function splitOutside(text, separator) {
  const parts = [''];
  let depth = 0;
  for (const [token] of text.matchAll(/"[^"]*"|'[^']*'|[\s\S]/g)) {
    if (token === '(' || token === '[') depth += 1;
    if (token === ')' || token === ']') depth -= 1;
    if (!depth && separator.test(token)) parts.push('');
    else parts[parts.length - 1] += token;
  }
  return parts.map((part) => part.trim()).filter(Boolean);
}

/** The rules of a style sheet in order: { file, selectors, declarations }. */
function parseRules(css, file) {
  const rules = [];
  let text = '';
  const open = [];
  for (const [token] of css.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/"[^"]*"|'[^']*'|[\s\S]/g)) {
    if (token === '{') {
      open.push(text.trim());
      text = '';
    } else if (token === '}') {
      const prelude = open.pop();
      if (!prelude.startsWith('@') && !open.some((outer) => /^@(-webkit-)?keyframes/.test(outer))) {
        const declarations = splitOutside(text, /;/).map((line) => {
          const colon = line.indexOf(':');
          const value = line.slice(colon + 1).trim();
          return { name: line.slice(0, colon).trim(), value: value.replace(/\s*!important$/, ''), important: /!important$/.test(value) };
        });
        rules.push({ file, selectors: splitOutside(prelude, /,/), declarations });
      }
      text = '';
    } else if (token === ';' && !open.length) text = '';
    else text += token;
  }
  return rules;
}

const element = (tag, { id = '', classes = '', states = [] } = {}, children = []) => {
  const made = { tag, id, classes: classes.split(' ').filter(Boolean), states, children, parent: null };
  for (const child of children) child.parent = made;
  return made;
};
const descendants = (el) => el.children.flatMap((child) => [child, ...descendants(child)]);

const SIMPLE = /::[\w-]+(?:\([^)]*\))?|:([\w-]+)(?:\(((?:[^()]|\([^()]*\))*)\))?|\[[^\]]*\]|#([\w-]+)|\.([\w-]+)|\*|([a-z][\w-]*)/gi;

/** The weight [ids, classes, tags] of a compound selector on this element, or null when it does not match. */
function matchCompound(compound, el) {
  const weight = [0, 0, 0];
  for (const [part, pseudo, inner, id, className, tag] of compound.matchAll(SIMPLE)) {
    if (part === '*') continue;
    // The page's rules for these controls use no attribute and no pseudo-element.
    if (part.startsWith('::') || part.startsWith('[')) return null;
    if (id || className || tag) {
      if (id && el.id !== id) return null;
      if (className && !el.classes.includes(className)) return null;
      if (tag && el.tag !== tag.toLowerCase()) return null;
      weight[id ? 0 : className ? 1 : 2] += 1;
    } else if (inner !== undefined) {
      const matches = splitOutside(inner, /,/).flatMap((selector) => (pseudo === 'has'
        ? descendants(el).map((child) => matchSelector(selector, child))
        : [matchSelector(selector, el)])).filter(Boolean).sort(compareWeights);
      if (pseudo === 'not') {
        if (matches.length) return null;
        weight[1] += 1; // Exact for :not() of one state or class, which is all these rules use.
      } else {
        if (!['has', 'is', 'where'].includes(pseudo) || !matches.length) return null;
        if (pseudo !== 'where') matches.at(-1).forEach((count, index) => { weight[index] += count; });
      }
    } else {
      if (pseudo === 'root' ? el.parent : !el.states.includes(pseudo)) return null;
      weight[1] += 1;
    }
  }
  return weight;
}

function matchSelector(selector, el) {
  const compounds = splitOutside(selector.replace(/\s*([>+~])\s*/g, ' $1 '), /\s/);
  const last = matchCompound(compounds.pop(), el);
  if (!last || !compounds.length) return last;
  const combinator = /^[>+~]$/.test(compounds.at(-1)) ? compounds.pop() : ' ';
  const siblings = el.parent ? el.parent.children : [];
  const before = siblings.slice(0, siblings.indexOf(el)).reverse();
  let candidates = combinator === '~' ? before : before.slice(0, 1);
  if (combinator === '>' || combinator === ' ') {
    candidates = [];
    for (let up = el.parent; up; up = combinator === '>' ? null : up.parent) candidates.push(up);
  }
  for (const candidate of candidates) {
    const rest = matchSelector(compounds.join(' '), candidate);
    if (rest) return last.map((count, index) => count + rest[index]);
  }
  return null;
}

const compareWeights = (a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];

const RULES = listStyleSheets().flatMap((file) => parseRules(readRendererFile(file), file));

/** The value that wins on this element for one of these properties, or undefined. */
function declared(el, names, rules = RULES) {
  let winner;
  for (const rule of rules) {
    const weight = rule.selectors.map((selector) => matchSelector(selector, el)).filter(Boolean).sort(compareWeights).at(-1);
    if (!weight) continue;
    for (const { name, value, important } of rule.declarations) {
      if (!names.includes(name)) continue;
      if (!winner || important > winner.important || (important === winner.important && compareWeights(weight, winner.weight) >= 0)) {
        winner = { value, important, weight };
      }
    }
  }
  return winner && resolveVars(winner.value, el, rules);
}

function resolveVars(value, el, rules = RULES) {
  return value.replace(/var\((--[\w-]+)\)/g, (_, name) => {
    for (let at = el; at; at = at.parent) {
      const found = declared(at, [name], rules);
      if (found !== undefined) return found;
    }
    throw new Error(`${name} is not defined`);
  });
}

function textColor(el, rules) {
  const own = declared(el, ['color'], rules);
  return own && own !== 'inherit' ? own : textColor(el.parent, rules);
}
const fill = (el, rules) => declared(el, ['background', 'background-color'], rules);

/** WCAG 2 contrast of two opaque hex colours. */
function contrast(first, second) {
  const [light, dark] = [first, second].map((color) => {
    const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(color)?.[1];
    assert.ok(hex, `${color} is an opaque hex colour`);
    const full = hex.length === 3 ? hex.replace(/./g, '$&$&') : hex;
    const [r, g, b] = [0, 2, 4].map((at) => parseInt(full.slice(at, at + 2), 16) / 255)
      .map((c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  }).sort((a, b) => b - a);
  return (light + 0.05) / (dark + 0.05);
}

/** The record controls of the page, with the button in one state. */
function recordControls(kind, states = []) {
  const icon = element('span', { classes: 'button-icon' });
  const label = element('span', { classes: 'button-text' });
  const button = element('button', { id: 'record-btn', classes: `record-button ${kind}`, states }, [icon, label]);
  const cap = element('button', { id: 'record-mode-toggle', classes: 'record-mode-toggle' });
  const split = element('div', { classes: 'record-split-control' }, [button, cap]);
  const discard = element('button', { id: 'discard-recording-btn', classes: 'record-button discard-recording-btn' });
  const group = element('div', { classes: 'controls-group' }, [split, discard]);
  const section = element('section', { classes: 'card recording-section' }, [element('div', { classes: 'recording-controls-row' }, [group])]);
  element('html', {}, [element('body', {}, [section])]);
  return { icon, label, button, cap, discard };
}

/** Nothing on the way to the page makes this element paler than its colours say. */
function assertNotDimmed(el, where) {
  for (let at = el; at; at = at.parent) {
    assert.ok([undefined, '1'].includes(declared(at, ['opacity'])), `${where}: ${at.tag}.${at.classes} has an opacity`);
    assert.ok([undefined, 'none'].includes(declared(at, ['filter'])), `${where}: ${at.tag}.${at.classes} has a filter`);
  }
}

const STATES = [[], ['hover'], ['hover', 'active'], ['focus-visible'], ['focus-visible', 'hover'], ['focus-visible', 'active'], ['disabled'], ['disabled', 'hover']];

test('Stop is dark on crimson in every state, on its label, its symbol and the cap beside it', () => {
  for (const states of STATES) {
    const { icon, label, button, cap } = recordControls('recording', states);
    for (const [part, box] of [[label, button], [icon, button], [cap, cap]]) {
      const where = `${part.classes} ${states.join('+') || 'at rest'}`;
      assert.equal(textColor(part), resolveVars('var(--surface-0)', part), where);
      assert.equal(fill(box), resolveVars('var(--crimson)', box), where);
      const ratio = contrast(textColor(part), fill(box));
      assert.ok(ratio >= READABLE, `${where}: ${ratio.toFixed(2)}`);
      assertNotDimmed(part, where);
    }
  }
});

test('each rule that fills the Stop button carries a readable text colour of its own', () => {
  const { button } = recordControls('recording');
  const places = RULES.filter((rule) => rule.selectors.some((selector) => /\.recording\b/.test(selector) && matchSelector(selector, button))
    && rule.declarations.some(({ name }) => /^background(-color)?$/.test(name)));
  assert.equal(places.length, 3, places.map((rule) => `${rule.file} ${rule.selectors}`).join('\n'));
  for (const rule of places) {
    const own = (pattern) => rule.declarations.findLast(({ name }) => pattern.test(name))?.value;
    const [text, background] = [own(/^color$/), own(/^background(-color)?$/)];
    const where = `${rule.file} ${rule.selectors[0]}`;
    assert.ok(text, `${where} sets the fill and leaves the text to another rule`);
    const ratio = contrast(resolveVars(text, button), resolveVars(background, button));
    assert.ok(ratio >= READABLE, `${where}: ${ratio.toFixed(2)}`);
    assert.deepEqual([text, background], ['var(--surface-0)', 'var(--crimson)'], where);
  }
});

test('the rules for the recording state take every colour from the tokens', () => {
  const rules = RULES.filter(({ selectors }) => selectors.some((selector) => /\.record-button\.recording\b/.test(selector)));
  assert.ok(rules.length >= 3);
  for (const { file, selectors, declarations } of rules) {
    for (const { name, value } of declarations) {
      assert.doesNotMatch(value, /#[0-9a-f]{3,8}\b|\b(?:rgb|hsl)a?\(|\b(?:white|black)\b/i, `${file} ${selectors[0]} { ${name} }`);
    }
  }
});

test('hover draws an edge of 1 px inside the Stop button and a press 2 px, also with the focus ring', () => {
  const shadow = (states) => declared(recordControls('recording', states).button, ['box-shadow']);
  const edge = (states) => Number(/inset 0 0 0 (\d+)(?:px)? #101214/.exec(shadow(states))?.[1] || 0);
  assert.deepEqual([[], ['hover'], ['active'], ['hover', 'active']].map(edge), [0, 1, 2, 2]);
  assert.deepEqual([['focus-visible'], ['focus-visible', 'hover'], ['focus-visible', 'active']].map(edge), [0, 1, 2]);
  assert.deepEqual([['disabled', 'hover'], ['disabled', 'active']].map(edge), [0, 0], 'a disabled button does not answer');
  for (const states of STATES.filter((list) => list.includes('focus-visible'))) {
    const { button } = recordControls('recording', states);
    assert.ok(shadow(states).includes(resolveVars('var(--focus-ring)', button)), states.join('+'));
    assert.match(declared(button, ['outline']), /^2px solid /);
    assert.equal(declared(button, ['outline-offset']), '2px');
  }
});

test('the label after Stop is readable while the recording is saved or discarded', () => {
  for (const states of [['disabled'], ['disabled', 'hover']]) {
    const { icon, label, button, cap } = recordControls('processing', states);
    for (const [part, box] of [[label, button], [icon, button], [cap, cap]]) {
      const ratio = contrast(textColor(part), fill(box));
      assert.equal(textColor(part), resolveVars('var(--text-secondary)', part));
      assert.ok(ratio >= READABLE, `${part.classes}: ${ratio.toFixed(2)}`);
      assertNotDimmed(part, part.classes);
    }
  }
  // The rule under the split rule says the same, so a button outside the split cannot be paler.
  const { button } = recordControls('processing');
  for (const rule of RULES.filter(({ selectors }) => selectors.some((s) => /\.processing\b/.test(s) && matchSelector(s, button)))) {
    const color = rule.declarations.find(({ name }) => name === 'color')?.value;
    if (color) assert.equal(color, 'var(--text-secondary)', rule.file);
  }
});

test('the source choice stays hidden while recording and saving, and Discard keeps its colours', () => {
  const display = (kind) => declared(recordControls(kind).cap, ['display']);
  assert.deepEqual(['recording', 'processing', 'idle'].map(display), ['none', 'none', 'inline-flex']);
  const { discard } = recordControls('recording');
  assert.equal(textColor(discard), '#fff');
  assert.equal(fill(discard), resolveVars('var(--surface-3)', discard));
});

test('the measuring itself: weight, order, !important, var() and the known contrast of black on white', () => {
  const rules = parseRules(`
    :root { --ink: #000; --paper: #fff }
    .a .b { color: var(--ink) } .b { color: red }
    .b:hover { color: blue } @media (x) { .a > .b:not(:disabled):hover { color: var(--paper) } }
    :where(.b):focus-visible { color: green !important }
    @keyframes k { from { color: pink } }`, 'made up');
  const color = (states) => {
    const b = element('i', { classes: 'b', states });
    element('html', {}, [element('div', { classes: 'a' }, [b])]);
    return textColor(b, rules);
  };
  assert.deepEqual([[], ['hover'], ['hover', 'disabled'], ['hover', 'focus-visible']].map(color), ['#000', '#fff', 'blue', 'green']);
  assert.equal(contrast('#000', '#ffffff'), 21);
  assert.equal(contrast('#ffffff', '#b84c4c').toFixed(2), '5.03');
});
