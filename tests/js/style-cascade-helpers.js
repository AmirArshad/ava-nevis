'use strict';

/**
 * Which declarations of the page's style sheets win for one element, so that a test can check a look
 * and not the text of a rule. It knows ids, classes, tags, `:not()`, `:is()`, states such as
 * `:disabled`, `[hidden]`, pseudo-elements and the combinators ' ', '>' and '+'. A selector with
 * anything else, and every rule inside an at-rule, does not count. Nothing is inherited.
 */

const { readStyles } = require('./renderer-source-helpers');

/** Splits at commas that are not inside brackets. */
const splitList = (text) => text.split(/,(?![^(]*\))/).map((part) => part.trim());

function parseRules(css) {
  const rules = [];
  let depth = 0;
  let start = 0;
  let head = '';
  const text = css.replace(/\/\*[\s\S]*?\*\//g, '');
  for (const { 0: mark, index } of text.matchAll(/[{}]/g)) {
    if (mark === '{') {
      if (depth === 0) { head = text.slice(start, index).trim(); start = index + 1; }
      depth += 1;
    } else {
      depth -= 1;
      if (depth === 0) {
        if (!head.startsWith('@')) rules.push({ selectors: splitList(head), body: text.slice(start, index) });
        start = index + 1;
      }
    }
  }
  return rules;
}

/** The weight of one compound such as `button.a:disabled` for the element, or null when it does not match. */
function weigh(compound, element) {
  const parts = compound.match(/::?[\w-]+(?:\([^)]*\))?|[.#]?[\w-]+|\[[^\]]+\]|\*|./g) || [];
  let weight = 0;
  let pseudo = null;
  for (const part of parts) {
    const [, name, list] = part.match(/^:(not|is)\((.*)\)$/) || [];
    if (part.startsWith('::')) {
      pseudo = part.slice(2);
      weight += 1;
    } else if (name) {
      const inner = splitList(list).map((item) => weigh(item, element));
      const met = inner.filter((value) => value !== null);
      if ((name === 'is') !== (met.length > 0)) return null;
      weight += name === 'is' ? Math.max(...met) : 10;
    } else if (/^[#.:[]/.test(part)) {
      const known = part.startsWith('#') ? element.id === part.slice(1)
        : part.startsWith('.') ? element.classes.includes(part.slice(1)) : (element.states || []).includes(part);
      if (!known) return null;
      weight += part.startsWith('#') ? 100 : 10;
    } else if (part !== '*') {
      if (element.tag !== part) return null;
      weight += 1;
    }
  }
  return pseudo === (element.pseudo || null) ? weight : null;
}

function weighSelector(selector, element) {
  const steps = selector.replace(/\s*([>+])\s*/g, ' $1 ').split(/\s+(?![^(]*\))/);
  const weight = weigh(steps.pop(), element);
  if (weight === null || steps.length === 0) return weight;
  const combinator = ['>', '+'].includes(steps.at(-1)) ? steps.pop() : ' ';
  const rest = steps.join(' ');
  for (let other = combinator === '+' ? element.previous : element.parent; other; other = combinator === ' ' ? other.parent : null) {
    const outer = weighSelector(rest, other);
    if (outer !== null) return weight + outer;
  }
  return null;
}

const rules = parseRules(readStyles());

/** `element`: { tag, id, classes, states, pseudo, parent, previous }. Returns the declarations that win. */
function getStyle(element) {
  const won = {};
  for (const { selectors, body } of rules) {
    const weights = selectors.map((selector) => weighSelector(selector, element)).filter((weight) => weight !== null);
    if (weights.length === 0) continue;
    for (const line of body.split(';')) {
      const [, property, text] = line.match(/^\s*([\w-]+)\s*:\s*([\s\S]+?)\s*$/) || [];
      if (!property) continue;
      const weight = Math.max(...weights) + (text.includes('!important') ? 10000 : 0);
      if (!won[property] || weight >= won[property].weight) won[property] = { weight, value: text };
    }
  }
  return Object.fromEntries(Object.entries(won).map(([property, { value }]) => [property, value]));
}

module.exports = { getStyle };
