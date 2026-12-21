'use strict';

/** Reads the renderer source for the tests that check it as text. */

const path = require('node:path');
const { listScriptTags } = require('../../scripts/lib/js-source');
const { ROOT, readUtf8 } = require('./source-scan-helpers');

const RENDERER_DIR = path.join(ROOT, 'src', 'renderer');

/** The pure helper modules. Each is wrapped and has one global of its own. */
const isHelperModule = (file) => file.endsWith('-helpers.js') || file === 'formatters.js';

/** One file of src/renderer, with LF line endings. */
const readRendererFile = (file) => readUtf8(path.join(RENDERER_DIR, file));

/** The scripts of the page in load order, without the libraries. */
const listRendererScripts = () => listScriptTags(readRendererFile('index.html')).filter((source) => !source.startsWith('../'));

/** The scripts that share one scope: app.js, which is last, and the files split from it. */
const listAppScripts = () => listRendererScripts().filter((file) => !isHelperModule(file));

/** The text of those scripts, joined in load order. */
const readAppSource = () => listAppScripts().map(readRendererFile).join('\n');

/** The style sheets of the page in load order. */
const listStyleSheets = () => [...readRendererFile('index.html').matchAll(/<link rel="stylesheet" href="([^"]+)" \/>/g)].map((match) => match[1]);

/** The text of the style sheets, joined in load order. */
const readStyles = () => listStyleSheets().map(readRendererFile).join('');

module.exports = { isHelperModule, listAppScripts, listRendererScripts, listStyleSheets, readAppSource, readRendererFile, readStyles };
