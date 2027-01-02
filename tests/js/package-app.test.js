'use strict';

/** What build/package-app.js puts beside the program of v0.6.0. */

const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { HELPER_FILES, VERSION, assertNoDriver, copyExtraResources, copyHelper } = require('../../build/package-app');
const manifest = require('../../package.json');

const ROOT = path.join(__dirname, '..', '..');

function folder(t) {
  const made = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-package-'));
  t.after(() => fs.rmSync(made, { recursive: true, force: true, maxRetries: 10 }));
  return made;
}

test('all code of the helper is loaded from the files of the package alone', (t) => {
  const made = folder(t);
  const app = path.join(made, 'app');
  copyHelper(manifest, app);
  assert.equal(fs.existsSync(path.join(app, 'src/renderer/fonts')), false);
  const userData = path.join(made, 'profile');
  const start = { protocol: 1, userData, dataFolder: userData, resources: made, isPackaged: true, version: VERSION, languages: ['en'] };
  const { stderr } = spawnSync(process.execPath, [path.join(app, 'src/helper/start.js')], {
    cwd: made, input: `${JSON.stringify({ start })}\n`, encoding: 'utf8', timeout: 60_000, env: { ...process.env, NODE_PATH: '', NODE_OPTIONS: '' },
  });
  // It ends after that: this package has no Python.
  assert.match(stderr, /Main process started/);
  assert.doesNotMatch(stderr, /Cannot find module/);
});

test('every module that the helper can load later is in the package too', (t) => {
  const app = path.join(folder(t), 'app');
  copyHelper(manifest, app);
  const files = execFileSync('git', ['ls-files', '--', 'src/main', 'src/ai-addon', 'src/helper', 'src/main.js', 'build/shared', 'src/*.js'], { cwd: ROOT, encoding: 'utf8' })
    .split('\n').filter((file) => file.endsWith('.js') && !file.startsWith('src/renderer/') && file !== 'src/preload.js');
  const missing = [];
  for (const file of files) {
    for (const [, name] of fs.readFileSync(path.join(ROOT, file), 'utf8').matchAll(/require\('(\.[^']+)'\)/g)) {
      try {
        require.resolve(path.join(app, path.dirname(file), name));
      } catch {
        missing.push(`${file}: ${name}`);
      }
    }
  }
  assert.deepEqual(missing, []);
  assert.ok(files.length > 100 && HELPER_FILES.length > 0);
});

test('a filter in package.json that the script does not know stops it', (t) => {
  const build = { extraResources: [{ from: 'docs', to: 'docs', filter: ['*.md'] }], mac: {} };
  assert.throws(() => copyExtraResources(build, 'mac', folder(t)), /filter that this script does not know/);
});

test('a program that other programs can steer is never packed for people', (t) => {
  const program = path.join(folder(t), 'avanevis');
  fs.writeFileSync(program, 'code');
  assertNoDriver(program);
  fs.writeFileSync(program, Buffer.concat([Buffer.from([0, 255]), Buffer.from('GPUI_KIT_DRIVER\0')]));
  assert.throws(() => assertNoDriver(program), /can be steered/);
});
