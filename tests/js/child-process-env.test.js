'use strict';

/** What the Python children get from the environment of the user, on every system. */

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { makeTempDir } = require('./temp-dir');
const { downloadHuggingFaceSummaryArtifact } = require('../../src/ai-addon/download-helpers');
const { createPythonRuntime } = require('../../src/main/python-runtime');

const HUGGING_FACE = {
  HF_TOKEN: 'hf_of_the_user',
  HUGGINGFACE_HUB_TOKEN: 'hf_of_the_user',
  HUGGING_FACE_HUB_TOKEN: 'hf_of_the_user',
  HF_TOKEN_PATH: '/home/me/hf_of_the_user',
  HF_ENDPOINT: 'https://hub.example',
  HF_HUB_OFFLINE: '1',
  HF_HOME: '/home/me/hub',
  HF_HUB_CACHE: '/home/me/hub-cache',
};

function setEnv(t, values) {
  for (const [name, value] of Object.entries(values)) {
    const before = process.env[name];
    process.env[name] = value;
    t.after(() => {
      if (before === undefined) delete process.env[name];
      else process.env[name] = before;
    });
  }
}

function spawnEnvs(platform, isPackaged) {
  const envs = [];
  const runtime = createPythonRuntime({
    app: { isPackaged, getPath: () => '/data' }, path, fs, platform, dirname: path.join(__dirname, '../../src'),
    spawn: (_exe, _args, options) => { envs.push(options.env); return new EventEmitter(); },
  });
  runtime.spawnTrackedPython(['-V']);
  runtime.spawnTrackedPython(['-V'], { env: { LANG: 'C' } });
  runtime.spawnTrackedPython(['-V'], { env: { ...process.env }, isolatedPythonPath: true });
  runtime.spawnParakeetPython(['-V'], { runtimeDir: '/runtime' });
  return envs;
}

for (const platform of ['win32', 'darwin', 'linux']) {
  for (const isPackaged of [true, false]) {
    test(`no Python child on ${platform} (${isPackaged ? 'installed' : 'from source'}) gets a token or another encoding`, (t) => {
      const resources = process.resourcesPath;
      process.resourcesPath = '/app/resources';
      t.after(() => { if (resources === undefined) delete process.resourcesPath; else process.resourcesPath = resources; });
      setEnv(t, { ...HUGGING_FACE, PYTHONIOENCODING: 'latin-1' });
      for (const env of spawnEnvs(platform, isPackaged)) {
        assert.equal(JSON.stringify(env).includes('hf_of_the_user'), false);
        assert.equal(env.HF_TOKEN, '');
        // An empty path would make huggingface_hub read the working folder.
        assert.equal(env.HF_TOKEN_PATH, os.devNull);
        assert.equal(env.PYTHONIOENCODING, 'utf-8');
      }
    });
  }
}

test('real Python exchanges text of any language, whatever encoding the user has set', (t) => {
  setEnv(t, { PYTHONIOENCODING: 'latin-1' });
  const runtime = createPythonRuntime({
    app: { isPackaged: false }, path, fs, dirname: path.join(__dirname, '../../src'), spawn: () => new EventEmitter(),
  });
  if (!runtime.pythonConfig.virtualEnv) {
    t.skip('no Python environment here');
    return;
  }
  const text = 'سلام Zażółć 会議';
  const code = `import sys; assert sys.stdin.read() == ${JSON.stringify(text)}; sys.stdout.write(${JSON.stringify(text)})`;
  const result = spawnSync(runtime.pythonConfig.pythonExe, ['-c', code], { env: runtime.buildPythonEnv(), input: text });
  assert.equal(result.stdout.toString('utf8'), text, result.stderr.toString());
});

test('the model download gets no Hugging Face setting of the user, only those of the app', async (t) => {
  setEnv(t, { ...HUGGING_FACE, TRANSFORMERS_OFFLINE: '1' });
  let env;
  const dir = makeTempDir('avanevis-hf-env-');
  await assert.rejects(downloadHuggingFaceSummaryArtifact({
    artifact: { source: { provider: 'huggingface', repo: 'o/m', revision: 'a', fileName: 'm.gguf' }, sha256: 'a' },
    destinationPath: path.join(dir, 'm.gguf'), userDataDir: dir, pythonExe: 'python', backendPath: '/app/backend',
    fsModule: { ...fs, __spawn: (_exe, _args, options) => { env = options.env; throw new Error('seen'); } },
  }), /seen/);
  const names = Object.keys(env).filter((name) => /^(HF_|HUGGING|TRANSFORMERS)/.test(name)).sort();
  assert.deepEqual(names, [
    'HF_HUB_DISABLE_IMPLICIT_TOKEN', 'HF_HUB_DISABLE_PROGRESS_BARS', 'HF_HUB_DISABLE_TELEMETRY', 'HF_HUB_DISABLE_XET',
    'HF_TOKEN', 'HF_TOKEN_PATH', 'HUGGINGFACE_HUB_TOKEN', 'HUGGING_FACE_HUB_TOKEN',
  ]);
  assert.equal(JSON.stringify(env).includes('hf_of_the_user'), false);
  assert.ok(env.PATH || env.Path, 'the rest of the environment stays');
  assert.match(env.PYTHONPATH, /backend/);
});
