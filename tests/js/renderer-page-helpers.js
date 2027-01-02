'use strict';

/**
 * The page's own scripts over a small fake page, for tests that check what the renderer
 * shows, which listeners it adds and what it calls. All scripts share one scope, as in the
 * app, so a test does not depend on the file that holds a function. Nothing starts by itself.
 */

const vm = require('node:vm');
const { hideLinks } = require('./fake-element-links');
const { listRendererScripts, readRendererFile } = require('./renderer-source-helpers');

/** The start-up calls at the end of app.js begin here. */
const START_BLOCK = '\nsetupChatWorkspace();\n';

const ATTRIBUTE_PROPERTIES = ['type', 'title', 'tabIndex', 'href', 'name'];

function matchesCompound(element, selector) {
  const parts = selector.match(/\[[^\]]+\]|[.#]?[\w-]+/g) || [];
  return parts.every((part) => {
    if (part.startsWith('.')) return element.classList.contains(part.slice(1));
    if (part.startsWith('#')) return element.id === part.slice(1);
    if (part.startsWith('[')) {
      const [, name, value] = part.match(/^\[([\w-]+)(?:="?([^"\]]*)"?)?\]$/) || [];
      const current = name?.startsWith('data-')
        ? element.dataset[name.slice(5).replace(/-(\w)/g, (_, letter) => letter.toUpperCase())]
        : (element.getAttribute(name) ?? element[name]);
      return value === undefined ? current != null && current !== false : String(current) === value;
    }
    return element.tagName === part.toUpperCase();
  });
}

function matches(element, selector) {
  return selector.split(',').some((option) => {
    const chain = option.trim().split(/\s+/);
    if (!matchesCompound(element, chain.pop())) return false;
    let parent = element.parentElement;
    while (chain.length) {
      while (parent && !matchesCompound(parent, chain.at(-1))) parent = parent.parentElement;
      if (!parent) return false;
      chain.pop();
      parent = parent.parentElement;
    }
    return true;
  });
}

/** `onListen({ target, type, options })` and `onUnlisten` report every listener in order. */
function createFakePage({ missing = [], onListen = () => {}, onUnlisten = () => {} } = {}) {
  const document = {};
  const absent = new Set(missing);
  const byId = new Map();
  const bySelector = new Map();

  function makeTarget(target, label) {
    target.listeners = [];
    target.addEventListener = (type, handler, options) => {
      target.listeners.push({ type, handler, options });
      onListen({ target: label(), type, options });
    };
    target.removeEventListener = (type, handler) => {
      target.listeners = target.listeners.filter((entry) => entry.type !== type || entry.handler !== handler);
      onUnlisten({ target: label(), type });
    };
    /** Runs the listeners in order and returns the event with what they did to it. */
    target.fire = (type, init = {}) => {
      const event = {
        type, target, currentTarget: target, defaultPrevented: false, stopped: false, immediateStopped: false,
        preventDefault() { event.defaultPrevented = true; },
        stopPropagation() { event.stopped = true; },
        stopImmediatePropagation() { event.stopped = true; event.immediateStopped = true; },
        ...init,
      };
      event.results = [];
      for (const entry of [...target.listeners]) {
        if (entry.type !== type) continue;
        event.results.push(entry.handler(event));
        if (event.immediateStopped) break;
      }
      return event;
    };
    return target;
  }

  function createElement(tag, id = '') {
    const classes = new Set();
    const attributes = new Map();
    const element = {
      tagName: tag.toUpperCase(), id, dataset: {}, childNodes: [], parentElement: null,
      hidden: false, disabled: false, checked: false, value: '', offsetParent: {}, scrollHeight: 0,
      style: { setProperty(name, value) { this[name] = value; }, removeProperty(name) { delete this[name]; } },
      get children() { return element.childNodes.filter((node) => node.tagName); },
      get firstChild() { return element.childNodes[0] || null; },
      get firstElementChild() { return element.children[0] || null; },
      get className() { return [...classes].join(' '); },
      set className(value) { classes.clear(); String(value).split(/\s+/).filter(Boolean).forEach((name) => classes.add(name)); },
      get textContent() { return element.childNodes.map((node) => (node.tagName ? node.textContent : node.text)).join(''); },
      set textContent(value) { element.replaceChildren(...(value == null || value === '' ? [] : [document.createTextNode(value)])); },
      get isConnected() { return true; },
      classList: {
        add: (...names) => names.forEach((name) => classes.add(name)),
        remove: (...names) => names.forEach((name) => classes.delete(name)),
        contains: (name) => classes.has(name),
        toggle(name, force = !classes.has(name)) { if (force) classes.add(name); else classes.delete(name); return Boolean(force); },
      },
      setAttribute: (name, value) => { attributes.set(name, String(value)); },
      setAttributeNS: (_, name, value) => { attributes.set(name, String(value)); },
      getAttribute: (name) => (attributes.has(name) ? attributes.get(name) : null),
      hasAttribute: (name) => attributes.has(name),
      removeAttribute: (name) => { attributes.delete(name); },
      toggleAttribute(name, force = !attributes.has(name)) { if (force) attributes.set(name, ''); else attributes.delete(name); },
      append(...nodes) {
        for (const node of nodes) {
          if (node?.tagName === '#FRAGMENT') { element.append(...node.childNodes.splice(0)); continue; }
          const child = typeof node === 'object' ? node : document.createTextNode(node);
          child.remove?.();
          child.parentElement = element;
          element.childNodes.push(child);
        }
      },
      appendChild(node) { element.append(node); return node; },
      prepend(...nodes) { const rest = element.childNodes.splice(0); element.append(...nodes); element.childNodes.push(...rest); },
      insertBefore(node, before) {
        element.append(node);
        element.childNodes.pop();
        element.childNodes.splice(before ? element.childNodes.indexOf(before) : element.childNodes.length, 0, node);
        return node;
      },
      after(node) {
        node.remove?.();
        const siblings = element.parentElement.childNodes;
        siblings.splice(siblings.indexOf(element) + 1, 0, node);
        node.parentElement = element.parentElement;
      },
      removeChild(node) { node.remove(); return node; },
      replaceChildren(...nodes) { element.childNodes.splice(0).forEach((node) => { node.parentElement = null; }); element.append(...nodes); },
      remove() {
        const siblings = element.parentElement?.childNodes;
        if (siblings) siblings.splice(siblings.indexOf(element), 1);
        element.parentElement = null;
      },
      contains(node) { for (let next = node; next; next = next.parentElement) if (next === element) return true; return false; },
      closest(selector) { for (let next = element; next; next = next.parentElement) if (matches(next, selector)) return next; return null; },
      matches: (selector) => matches(element, selector),
      querySelectorAll: (selector) => element.children.flatMap((child) => [...(matches(child, selector) ? [child] : []), ...child.querySelectorAll(selector)]),
      querySelector: (selector) => element.querySelectorAll(selector)[0] || null,
      getBoundingClientRect: () => ({ left: 0, right: 0, top: 0, bottom: 0, width: 0, height: 0 }),
      getContext: () => null,
      focus(options) { document.activeElement = element; element.focusOptions = options; },
      blur() { if (document.activeElement === element) document.activeElement = document.body; },
      select() { element.selected = true; },
      scrollIntoView() {},
      click() { return element.fire('click'); },
    };
    element.attributes = attributes;
    // console.log prints the short outline. A failing assertion ignores it, so the links are hidden as well.
    Object.defineProperty(element, Symbol.for('nodejs.util.inspect.custom'), { value: () => outline(element) });
    makeTarget(element, () => (element.id ? `#${element.id}` : (element.name || `${tag}${element.className ? `.${element.className}` : ''}`)));
    return hideLinks(element);
  }

  Object.assign(document, {
    readyState: 'loading', visibilityState: 'visible', hidden: false,
    createElement: (tag) => createElement(tag),
    createElementNS: (_, tag) => createElement(tag),
    createDocumentFragment: () => createElement('#fragment'),
    createTextNode: (text) => hideLinks({ text: String(text), parentElement: null, remove() {} }),
    /** An element of index.html. Every id exists unless the test lists it as missing. */
    getElementById(id) {
      if (absent.has(id)) return null;
      if (!byId.has(id)) byId.set(id, createElement('div', id));
      return byId.get(id);
    },
    querySelector(selector) {
      if (absent.has(selector)) return null;
      if (/^#[\w-]+$/.test(selector)) return document.getElementById(selector.slice(1));
      if (!bySelector.has(selector)) {
        const element = createElement('div');
        element.name = selector;
        bySelector.set(selector, element);
      }
      return bySelector.get(selector);
    },
    querySelectorAll: () => [],
    execCommand: () => false,
    hasFocus: () => true,
  });
  makeTarget(document, () => 'document');
  document.body = createElement('body');
  document.documentElement = createElement('html');
  document.activeElement = document.body;
  hideLinks(document, ['body', 'documentElement', 'activeElement']);
  return { document, makeTarget, absent };
}

/** A short text of an element: tag, classes, state, attributes, text and children. */
function outline(node) {
  if (!node.tagName) return JSON.stringify(node.text);
  const tag = node.tagName.toLowerCase();
  const state = ['hidden', 'disabled', 'checked'].filter((name) => node[name]).map((name) => ` ${name}`).join('');
  const values = [
    ...ATTRIBUTE_PROPERTIES.filter((name) => node[name] !== undefined && node[name] !== '').map((name) => [name, node[name]]),
    ...node.attributes, ...Object.entries(node.dataset).map(([name, value]) => [`data-${name}`, value]),
    ...(node.value ? [['value', node.value]] : []),
  ].map(([name, value]) => ` ${name}=${value}`).join('');
  const listeners = node.listeners.length ? ` on:${node.listeners.map((entry) => entry.type).join(',')}` : '';
  const classes = node.className ? `.${node.className.replace(/ /g, '.')}` : '';
  return `<${tag}${node.id ? `#${node.id}` : ''}${classes}${values}${state}${listeners}>${node.childNodes.map(outline).join('')}</${tag}>`;
}

/**
 * Loads every script of the page. Replace a function of the page by assigning it on `page`,
 * and read or set its variables with `run('name')`.
 */
function loadRendererPage({ electronAPI = {}, globals = {}, readScript = readRendererFile, scripts = listRendererScripts(), ...options } = {}) {
  const fake = createFakePage(options);
  const storage = new Map();
  const page = {
    document: fake.document, electronAPI,
    navigator: { platform: 'Linux x86_64', userAgent: '', clipboard: { writeText: async () => {} } },
    localStorage: {
      getItem: (key) => (storage.has(key) ? storage.get(key) : null),
      setItem: (key, value) => { storage.set(key, String(value)); },
      removeItem: (key) => { storage.delete(key); },
    },
    matchMedia: (query) => fake.makeTarget({ matches: false, media: query }, () => `media ${query}`),
    IntersectionObserver: class { observe() {} disconnect() {} },
    getComputedStyle: () => ({ getPropertyValue: () => '' }),
    requestAnimationFrame: () => 0, cancelAnimationFrame() {},
    setTimeout: () => 0, clearTimeout() {}, setInterval: () => 0, clearInterval() {},
    alert() {}, confirm: () => false,
    CSS: { escape: String }, console: { log() {}, info() {}, warn() {}, error() {}, debug() {} },
    URL, AbortController, structuredClone, queueMicrotask, performance: { now: () => page.Date?.now?.() ?? Date.now() },
    ...globals,
  };
  fake.makeTarget(page, () => 'window');
  page.window = page;
  page.globalThis = page;
  hideLinks(page, ['document', 'window', 'globalThis']);
  vm.createContext(page);
  for (const script of scripts) {
    let source = readScript(script);
    if (script === 'app.js') {
      if (!source.includes(START_BLOCK)) throw new Error('app.js no longer starts with setupChatWorkspace()');
      source = source.slice(0, source.indexOf(START_BLOCK));
    }
    vm.runInContext(source, page, { filename: script });
  }
  const run = (code) => vm.runInContext(code, page);
  /** Sets variables of the page, also those declared with `let`. */
  const set = (values) => {
    for (const [name, value] of Object.entries(values)) {
      page.__value = value;
      run(`${name} = __value`);
    }
    delete page.__value;
  };
  return { page, document: fake.document, absent: fake.absent, run, set, byId: fake.document.getElementById };
}

/** Lets pending promises finish. */
const settle = () => new Promise((resolve) => { setImmediate(resolve); });

/** A copy with this realm's prototypes, so that deepEqual compares values from the page. */
const plain = (value) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));

module.exports = { createFakePage, loadRendererPage, outline, plain, settle };
