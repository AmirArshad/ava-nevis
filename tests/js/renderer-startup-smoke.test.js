'use strict';

/**
 * Opens the real page with stubbed answers from the main process, in every tab and wizard
 * step, and fails on anything the page reports. See tests/fixtures/electron/renderer-smoke.js.
 */

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { createElectronTestLaunch } = require('./electron-test-helpers');

const ROOT = path.resolve(__dirname, '../..');
const FIXTURE = path.join(ROOT, 'tests/fixtures/electron/renderer-smoke.js');
const VENDOR_FILES = ['node_modules/marked/lib/marked.umd.js', 'node_modules/dompurify/dist/purify.min.js'];

async function runSmoke(t, rendererDir = null) {
  const launch = createElectronTestLaunch(FIXTURE, {
    prefix: 'avanevis-renderer-smoke-',
    extraArgs: rendererDir ? [`--renderer-dir=${rendererDir}`] : [],
  });
  t.after(() => launch.cleanup());
  const output = await new Promise((resolve, reject) => {
    const child = spawn(launch.electronBinary, launch.args, { env: launch.env, windowsHide: true });
    t.signal.addEventListener('abort', () => child.kill('SIGKILL'), { once: true });
    let text = '';
    child.stdout.on('data', (chunk) => { text += chunk; });
    child.stderr.on('data', (chunk) => { text += chunk; });
    child.on('error', reject);
    child.on('close', () => resolve(text));
  });
  const line = output.split(/\r?\n/).find((item) => item.startsWith('RENDERER_SMOKE '));
  assert.ok(line, `the smoke gave no result:\n${output}`);
  return JSON.parse(line.slice('RENDERER_SMOKE '.length));
}

/** A copy of the page outside the repository, changed by `edit(file, change)`. */
function copyRenderer(t, change) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-renderer-copy-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const rendererDir = path.join(root, 'src/renderer');
  fs.cpSync(path.join(ROOT, 'src/renderer'), rendererDir, { recursive: true });
  for (const file of VENDOR_FILES) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.copyFileSync(path.join(ROOT, file), path.join(root, file));
  }
  change((file, replace) => {
    const target = path.join(rendererDir, file);
    const before = fs.readFileSync(target, 'utf8');
    const after = replace(before);
    assert.notEqual(after, before, `the change to ${file} did nothing`);
    fs.writeFileSync(target, after);
  });
  return rendererDir;
}

const withoutTag = (file) => (html) => html.split('\n').filter((line) => !line.includes(`${file}"`)).join('\n');

test('every tab and wizard step opens without an error', { timeout: 60000 }, async (t) => {
  const { problems, visited } = await runSmoke(t);
  assert.deepEqual(problems, []);

  const html = fs.readFileSync(path.join(ROOT, 'src/renderer/index.html'), 'utf8');
  const tabs = [...html.matchAll(/id="([a-z-]+)-tab"[^>]*class="[^"]*tab-pane|class="[^"]*tab-pane[^"]*"[^>]*id="([a-z-]+)-tab"/g)].map((match) => match[1] || match[2]);
  const steps = [...html.matchAll(/data-onboarding-step="([a-z-]+)"/g)].map((match) => match[1]);
  assert.ok(tabs.length >= 4 && steps.length >= 5, 'the tabs or steps were not found in index.html');
  for (const scenario of ['fresh', 'used', 'store']) assert.deepEqual([...visited[scenario].tabs].sort(), [...tabs].sort());
  assert.deepEqual([...new Set(visited.fresh.wizardSteps)].sort(), [...new Set(steps)].sort());
  assert.ok(visited.used.wizardSteps.length && visited.store.wizardSteps.length);
  assert.deepEqual(visited.used.dialogs, ['transcript-export-modal', 'import-audio-modal', 'data-export-zip-modal']);
});

const BREAKS = [
  ['the tag of a helper script is removed', (edit) => edit('index.html', withoutTag('canvas-helpers.js')), /does not load canvas-helpers\.js/],
  ['the tag of the main script is removed', (edit) => edit('index.html', withoutTag('app.js')), /does not load app\.js/],
  ['the tag of a library is removed', (edit) => edit('index.html', withoutTag('marked.umd.js')), /not rendered Markdown/],
  ['a script tag names a missing file', (edit) => edit('index.html', (html) => html.replace('src="canvas-helpers.js"', 'src="canvas-helper.js"')), /could not load .*canvas-helper\.js/],
  ['a script does not parse', (edit) => edit('app.js', (source) => `${source}\nfunction broken( {\n`), /SyntaxError/],
  ['a tab uses a lost name', (edit) => edit('app.js', (source) => `${source}\ndocument.querySelector('.rail-btn[data-tab="chat"]').addEventListener('click', () => lostName());\n`), /tab chat\].*lostName is not defined/],
  ['a promise is rejected without a handler', (edit) => edit('app.js', (source) => `${source}\nvoid Promise.reject(new Error('nobody listens'));\n`), /nobody listens/],
  ['a caught error is only a warning', (edit) => edit('app.js', (source) => `${source}\ntry { lostName(); } catch (error) { console.warn('Could not draw:', error.message); }\n`), /lostName is not defined/],
];

test('the smoke fails when', { timeout: 120000 }, async (t) => {
  for (const [name, change, expected] of BREAKS) {
    await t.test(name, async (inner) => {
      const { problems } = await runSmoke(inner, copyRenderer(inner, change));
      assert.match(problems.join('\n'), expected);
    });
  }
});

test('an unchanged copy of the page passes', { timeout: 60000 }, async (t) => {
  assert.deepEqual((await runSmoke(t, copyRenderer(t, () => {}))).problems, []);
});
