'use strict';

/** What leads from a fake element to another one, to the document or to the page. */
const LINKS = [
  'parentNode', 'parentElement', 'offsetParent', 'childNodes', 'children', 'firstChild', 'firstElementChild',
  'ownerDocument', 'listeners',
];

let made = 0;

/**
 * Keeps the links of a fake element out of printing. When an assertion fails, Node prints both values nearly
 * without a depth limit and ignores a custom `inspect`. With visible links it prints the whole page again for
 * every way through it, which took gigabytes. Reading and setting a link works as before.
 *
 * deepEqual compares only what is visible, so every element gets a number: two elements are never equal.
 */
function hideLinks(element, more = []) {
  for (const name of [...LINKS, ...more]) {
    const own = Object.getOwnPropertyDescriptor(element, name);
    if (own) Object.defineProperty(element, name, { ...own, enumerable: false });
    // A link that is set later stays hidden too; an accessor of the class is not visible anyway.
    else if (!(name in element)) Object.defineProperty(element, name, { value: undefined, writable: true, configurable: true });
  }
  made += 1;
  element.fakeElementNumber = made;
  return element;
}

module.exports = { hideLinks };
