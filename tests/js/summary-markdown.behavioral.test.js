'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadRendererPage } = require('./renderer-page-helpers');

const { page, document } = loadRendererPage();

/** The rendered children as short text: tag(text), with inline tags inside. */
function render(markdown) {
  const root = document.createElement('div');
  page.renderMarkdownInto(root, markdown, { aiLinkPolicy: true });
  const show = (node) => (node.tagName
    ? `${node.tagName.toLowerCase()}(${node.childNodes.map(show).join('')})`
    : node.text);
  return root.childNodes.map(show).join(' ');
}

test('a summary keeps the underscores inside names', () => {
  for (const [markdown, expected] of [
    ['Open some_file_name now', 'p(Open some_file_name now)'],
    ['## The some_file_name plan', 'h2(The some_file_name plan)'],
    ['- user_id and team_id', 'ul(li(user_id and team_id))'],
    ['1. MAX_ITEM_COUNT', 'ol(li(MAX_ITEM_COUNT))'],
    ['**some_file_name** is new', 'p(strong(some_file_name) is new)'],
    ['> see some_file_name', 'blockquote(p(see some_file_name))'],
    ['| some_file_name | user_id_2 |', 'p(| some_file_name | user_id_2 |)'],
    ['_private_name and __init__', 'p(_private_name and __init__)'],
    ['نام_فایل_جدید', 'p(نام_فایل_جدید)'],
    ['a _ b _ c', 'p(a _ b _ c)'],
  ]) assert.equal(render(markdown), expected);
});

test('real emphasis, code and raw HTML in a summary stay as they were', () => {
  for (const [markdown, expected] of [
    ['an _important_ word', 'p(an em(important) word)'],
    ['_all of some_file_name here_.', 'p(em(all of some_file_name here).)'],
    ['(_note_) and *this* and **that**', 'p((em(note)) and em(this) and strong(that))'],
    ['`some_file_name` and `_x_`', 'p(code(some_file_name) and code(_x_))'],
    ['_see `_x_` here_', 'p(em(see code(_x_) here))'],
    ['[some_file_name](https://example.com/a_b_c)', 'p(a(some_file_name))'],
    ['<img src=x onerror=alert(1)> _x_', 'p(<img src=x onerror=alert(1)> em(x))'],
  ]) assert.equal(render(markdown), expected);
});
