'use strict';

/**
 * Shared source-scan helpers for Phase 0 characterization tests.
 * Prefer scanning source over require()-ing Electron entrypoints under node --test.
 */

const fs = require('node:fs');
const path = require('node:path');
const { parseJs, walk } = require('../../scripts/lib/js-source');

const ROOT = path.resolve(__dirname, '../..');
const SRC_ROOT = path.join(ROOT, 'src');
const MAIN_ENTRY = path.join(SRC_ROOT, 'main.js');
const MAIN_SERVICES_DIR = path.join(SRC_ROOT, 'main');
/** What main shares with the build scripts. */
const SHARED_DIR = path.join(ROOT, 'build', 'shared');

function toPosix(relativePath) {
  return relativePath.split(path.sep).join('/');
}

function collectJsFiles(dir, out = []) {
  if (!fs.existsSync(dir)) {
    return out;
  }

  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      collectJsFiles(fullPath, out);
      continue;
    }
    if (entry.isFile() && entry.name.endsWith('.js')) {
      out.push(fullPath);
    }
  }

  return out;
}

/** Source text with LF endings: Windows checkouts use CRLF, which would break multi-line anchors. */
function readUtf8(filePath) {
  return fs.readFileSync(filePath, 'utf8').replace(/\r\n/g, '\n');
}

/**
 * Main-process sources that may host IPC handlers / compute-queue wiring.
 * Includes src/main.js and every .js file under src/main/ and build/shared/.
 */
function getMainProcessScanFiles() {
  const files = [MAIN_ENTRY, ...collectJsFiles(MAIN_SERVICES_DIR), ...collectJsFiles(SHARED_DIR)];
  return files
    .filter((filePath) => fs.existsSync(filePath))
    .sort((a, b) => a.localeCompare(b));
}

function readMainProcessSources() {
  return getMainProcessScanFiles().map((filePath) => ({
    filePath,
    relativePath: toPosix(path.relative(ROOT, filePath)),
    source: readUtf8(filePath),
  }));
}

function readCombinedMainProcessSource() {
  return readMainProcessSources()
    .map((entry) => `/* FILE: ${entry.relativePath} */\n${entry.source}`)
    .join('\n');
}

function extractQuotedStrings(source, pattern) {
  const values = new Set();
  for (const match of source.matchAll(pattern)) {
    values.add(match[1]);
  }
  return [...values].sort();
}

function extractIpcMainHandleChannels(source) {
  return extractQuotedStrings(
    source,
    /ipcMain\.handle\(\s*['"]([a-z0-9-]+)['"]/g,
  );
}

function extractIpcMainHandleChannelOccurrences(source) {
  const counts = new Map();
  for (const match of String(source || '').matchAll(/ipcMain\.handle\(\s*['"]([a-z0-9-]+)['"]/g)) {
    const channel = match[1];
    counts.set(channel, (counts.get(channel) || 0) + 1);
  }
  return counts;
}

function findDuplicateIpcMainHandleChannels(source) {
  return [...extractIpcMainHandleChannelOccurrences(source).entries()]
    .filter(([, count]) => count > 1)
    .map(([channel]) => channel)
    .sort();
}

function resolveAiAddonProgressChannelLiteral() {
  // Resolve from the exported constant so preload↔main divergence cannot hide
  // behind a hardcoded heuristic string (Phase 0.1 / Phase 4 pin).
  // Lazy require keeps this helper usable from pure source-scan unit tests.
  // eslint-disable-next-line global-require
  const { AI_ADDON_PROGRESS_CHANNEL } = require('../../src/ai-addon-setup');
  return AI_ADDON_PROGRESS_CHANNEL;
}

function extractWebContentsSendChannels(source, {
  resolveAiAddonProgressChannel = resolveAiAddonProgressChannelLiteral,
} = {}) {
  // Direct sends plus sendToRenderer('channel', ...) used throughout main.js.
  const channels = new Set([
    ...extractQuotedStrings(source, /webContents\.send\(\s*['"]([a-z0-9-]+)['"]/g),
    ...extractQuotedStrings(source, /sendToRenderer\(\s*['"]([a-z0-9-]+)['"]/g),
  ]);

  // AI_ADDON_PROGRESS_CHANNEL is imported as a constant; resolve its live value.
  if (/sendToRenderer\(\s*AI_ADDON_PROGRESS_CHANNEL\b/.test(source)
    || /webContents\.send\(\s*AI_ADDON_PROGRESS_CHANNEL\b/.test(source)) {
    channels.add(resolveAiAddonProgressChannel());
  }

  return [...channels].sort();
}

function extractPreloadInvokeChannels(preloadSource) {
  return extractQuotedStrings(
    preloadSource,
    /ipcRenderer\.invoke\(\s*['"]([a-z0-9-]+)['"]/g,
  );
}

function extractPreloadListenerChannels(preloadSource) {
  return extractQuotedStrings(
    preloadSource,
    /add(?:Once)?Listener\(\s*['"]([a-z0-9-]+)['"]/g,
  );
}

/** The files of a joined source (`readCombinedMainProcessSource`), or the one source that was given. */
const splitFiles = (source) => source.split(/^(?=\/\* FILE: )/m);

const parsedSources = new Map();

/** The text of the first node that `matches`, in the files that hold `word`. Null when there is none. */
function findNodeSource(source, word, matches) {
  for (const text of splitFiles(source)) {
    if (!text.includes(word)) continue;
    if (!parsedSources.has(text)) parsedSources.set(text, parseJs(text));
    let found = null;
    walk(parsedSources.get(text), (node) => {
      if (!found && matches(node)) found = node;
      return !found;
    });
    if (found) return text.slice(found.start, found.end);
  }
  return null;
}

/** Whether a handler for the channel is registered in the source. */
function hasIpcHandler(source, channel) {
  return extractIpcMainHandleChannels(source).includes(channel);
}

/** The whole `ipcMain.handle('channel', ...)` call. Throws when the source has none. */
function extractIpcHandlerSource(combinedSource, channel) {
  const found = findNodeSource(combinedSource, channel, (node) => node.type === 'CallExpression'
    && node.callee.type === 'MemberExpression' && node.callee.object.name === 'ipcMain' && node.callee.property.name === 'handle'
    && node.arguments[0]?.value === channel);
  if (!found) throw new Error(`No ipcMain.handle('${channel}') in this source`);
  return found;
}

function handlerEnqueuesComputeAction(handlerSource) {
  if (!handlerSource) {
    return false;
  }
  return /\benqueueAiComputeAction\s*\(/.test(handlerSource)
    || /\baiComputeActionQueue\.enqueue\s*\(/.test(handlerSource);
}

/** The source of the first `function name(...) { ... }`, also one inside another function. Throws when there is none. */
function extractTopLevelFunctionSource(source, functionName) {
  const found = findNodeSource(source, functionName, (node) => node.type === 'FunctionDeclaration' && node.id?.name === functionName);
  if (!found) throw new Error(`No function ${functionName} in this source`);
  return found;
}

function loadExtractedFunctions(appSource, functionNames) {
  const parts = [];
  for (const name of functionNames) {
    const fnSource = extractTopLevelFunctionSource(appSource, name);
    if (/\bdocument\./.test(fnSource) || /\bwindow\./.test(fnSource)) {
      throw new Error(`Refusing to characterize non-pure helper ${name} (touches document/window)`);
    }
    parts.push(fnSource);
  }

  // eslint-disable-next-line no-new-func
  const factory = new Function(`${parts.join('\n\n')}\nreturn { ${functionNames.join(', ')} };`);
  return factory();
}

// The steps that two engines share, as each of them runs them.
const SHARED_STEPS = 'src/main/transcription/attempt-steps.js';
const SHARED_STEP_ENGINES = [['Qwen3-ASR', 'QWEN3_ASR'], ['TinyASR', 'TINYASR']];
const asRunBy = ([label, codePrefix], source) => source.replaceAll('${label}', label).replace(/nameCode\('([A-Z_]+)'\)/g, `'${codePrefix}_$1'`);

/** The files of main that can refuse or run the transcription of a recording. Set-up and removal belong to Settings. */
const TRANSCRIPTION_SOURCES_RE = /^(?:src\/main|build\/shared)\/(?:transcription\/(?!engine-setup)|parakeet\/|parakeet-runtime|qwen3-asr-(?:runtime|catalog)|transcription-engine-)/;

/**
 * Every `{ code, text }` that main can throw when it transcribes a recording, as written in its source. A code that
 * the source only passes on is not in it, and a changing part of a text is the word "sample".
 */
function readThrownTranscriptionErrors() {
  const text = (name) => String.raw`(?<${name}>['"\x60])(?<text>(?:\\.|(?!\k<${name}>)[^\\])*)\k<${name}>`;
  const code = String.raw`[^;'\n]*'(?<code>[A-Z][A-Z0-9_]+)'`;
  const patterns = [
    String.raw`create(?:Parakeet|Qwen3Asr|TinyAsr|)Error\(\s*${text('q')}\s*,\s*${code}`,
    String.raw`\b(?:fail|failure)\(\s*${code}\s*,\s*${text('q')}`,
    String.raw`\bcode: ${code},\s*message: ${text('q')}`,
    String.raw`new Error\(\s*${text('q')},?\s*\);\s*\w+\.code = ${code}`,
  ];
  const found = new Map();
  const sources = readMainProcessSources().filter(({ relativePath }) => TRANSCRIPTION_SOURCES_RE.test(relativePath))
    .flatMap((file) => (file.relativePath === SHARED_STEPS
      ? SHARED_STEP_ENGINES.map((engine) => ({ source: asRunBy(engine, file.source) }))
      : [file]));
  for (const { source } of sources) {
    for (const pattern of patterns) {
      for (const { groups } of source.matchAll(new RegExp(pattern, 'g'))) {
        const thrown = { code: groups.code, text: groups.text.replace(/\$\{(?:[^{}]|\{[^}]*\})*\}/g, 'sample') };
        found.set(`${thrown.code} ${thrown.text}`, thrown);
      }
    }
    // One place picks both the text and the code by the device.
    for (const [, first, second, firstCode, secondCode] of source.matchAll(
      /\?\s*'([^'\n]+)'\s*:\s*'([^'\n]+)',\s*[^?;]*\?\s*'([A-Z][A-Z0-9_]+)'\s*:\s*'([A-Z][A-Z0-9_]+)'/g,
    )) {
      found.set(`${firstCode} ${first}`, { code: firstCode, text: first });
      found.set(`${secondCode} ${second}`, { code: secondCode, text: second });
    }
  }
  return [...found.values()];
}

module.exports = {
  ROOT,
  SRC_ROOT,
  MAIN_ENTRY,
  SHARED_DIR,
  collectJsFiles,
  readUtf8,
  getMainProcessScanFiles,
  readMainProcessSources,
  readThrownTranscriptionErrors,
  readCombinedMainProcessSource,
  extractIpcMainHandleChannels,
  extractIpcMainHandleChannelOccurrences,
  findDuplicateIpcMainHandleChannels,
  extractWebContentsSendChannels,
  resolveAiAddonProgressChannelLiteral,
  extractPreloadInvokeChannels,
  extractPreloadListenerChannels,
  extractIpcHandlerSource,
  handlerEnqueuesComputeAction,
  hasIpcHandler,
  extractTopLevelFunctionSource,
  loadExtractedFunctions,
  toPosix,
};
