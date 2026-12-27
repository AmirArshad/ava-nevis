'use strict';

/** Letters of several bytes that arrive in two pieces, from real programs and through the real readers. */

const test = require('node:test');
const assert = require('node:assert/strict');
const childProcess = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const { makeTempDir } = require('./temp-dir');
const { downloadHuggingFaceSummaryArtifact } = require('../../src/ai-addon/download-helpers');
const { createStartupDiagnostics } = require('../../src/main/startup-diagnostics');
const { createPythonRuntime } = require('../../src/main/python-runtime');
const {
  appendSpawnJsonResultBuffer,
  appendCappedSpawnLogBuffer,
} = require('../../src/main-process-helpers');

const WORD = 'سلام Привет 会議 🎧';

/** A real child that writes every byte of the word alone, so each letter is cut. */
const byteByByte = (line) => `
const bytes = Buffer.from(${JSON.stringify(JSON.stringify(line))});
let at = 0;
const next = () => {
  if (at === bytes.length) return;
  process.stderr.write(bytes.subarray(at, at + 1));
  process.stdout.write(bytes.subarray(at, at + 1), () => setTimeout(next, 3));
  at += 1;
};
next();
`;

function createRuntime(spawn = childProcess.spawn, { platform = process.platform, isPackaged = false } = {}) {
  return createPythonRuntime({
    app: { isPackaged }, spawn, path, fs, platform, dirname: path.join(__dirname, '../../src'),
  });
}

test('letters that a Python child sends in pieces arrive whole, also when the reader changes in between', async () => {
  // Node takes the place of Python; everything else is the way the app starts and reads a child.
  const runtime = createRuntime((_exe, _args, options) => childProcess.spawn(
    process.execPath, ['-e', byteByByte({ word: WORD })], { ...options, env: { ...options.env, ELECTRON_RUN_AS_NODE: '1' } },
  ));
  const child = runtime.spawnTrackedPython(['ignored']);
  let stdout = '';
  let stderr = '';
  let pieces = 0;
  // The recorder changes its reader at Stop. This one is changed after every piece.
  const listen = () => child.stdout.once('data', (data) => {
    pieces += 1;
    stdout = appendSpawnJsonResultBuffer(stdout, data).buffer;
    listen();
  });
  listen();
  child.stderr.on('data', (data) => { stderr = appendCappedSpawnLogBuffer(stderr, data); });
  const code = await new Promise((resolve) => { child.on('close', resolve); });
  assert.equal(code, 0);
  assert.ok(pieces > 5, 'the output came in several pieces');
  assert.equal(JSON.parse(stdout).word, WORD);
  assert.equal(JSON.parse(stderr).word, WORD);
});

test('the check at the start and the model download keep letters whole too', async () => {
  const { runProcessWithTimeout } = createStartupDiagnostics({ appendSpawnLogBuffer: appendCappedSpawnLogBuffer });
  const checked = await runProcessWithTimeout(process.execPath, ['-e', byteByByte({ word: WORD })]);
  assert.equal(JSON.parse(checked.stdout).word, WORD);

  const dir = makeTempDir('avanevis-letters-');
  const messages = [];
  await assert.rejects(downloadHuggingFaceSummaryArtifact({
    artifact: { source: { provider: 'huggingface', repo: 'o/m', revision: 'a', fileName: 'm.gguf' }, sha256: 'a' },
    destinationPath: path.join(dir, 'm.gguf'), userDataDir: dir, pythonExe: 'python', backendPath: dir,
    onProgress: ({ message }) => messages.push(message),
    fsModule: { ...fs, __spawn: (_exe, _args, options) => childProcess.spawn(
      process.execPath, ['-e', byteByByte({ type: 'progress', message: WORD })], options,
    ) },
  }), /did not produce/);
  assert.deepEqual(messages, [WORD]);
});
