'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createPackage, extractAll, extractFile } = require('@electron/asar');
const yaml = require('js-yaml');
const { Arch, Platform } = require('app-builder-lib');
const { computeSafeArtifactNameIfNeeded } = require('app-builder-lib/out/platformPackager');
const { createUpdateInfoTasks, writeUpdateInfoFiles } = require('app-builder-lib/out/publish/updateInfoBuilder');

const packageJson = require('../../package.json');
const {
  ASAR_PATHSPECS,
  RESOURCE_PATHSPECS,
  assertPackagedBackendLoads,
  findPackagedAppCodeProblemsInDir,
  listTrackedFiles,
} = require('../../scripts/lib/packaged-app-code');
const { assertLinuxUpdateMetadata } = require('../../scripts/verify-linux-packaging');
const { main: verifyPackagedAppCode } = require('../../scripts/verify-packaged-app-code');
const { main: verifyWindowsUpdateMetadata } = require('../../scripts/verify-windows-update-metadata');
const { writePackagedAppCode } = require('./fixtures/packaged-app-code');

const REPO_ROOT = path.join(__dirname, '..', '..');

function tempDir(t, name) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `avanevis-${name}-`));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('a package is compared file by file with the checkout it was built from', async (t) => {
  const resources = tempDir(t, 'app-code');
  writePackagedAppCode(resources);
  assert.deepEqual(findPackagedAppCodeProblemsInDir(resources), []);

  // The packed files, unpacked once; each other archive is packed from this tree.
  const source = tempDir(t, 'app-source');
  extractAll(path.join(resources, 'app.asar'), source);
  /** Packs the tree to `target`, without `leaveOut` and with the values of `manifest` in package.json. */
  const pack = async (target, leaveOut, manifest = {}) => {
    const saved = new Map([...leaveOut, 'package.json'].map((file) => [file, fs.readFileSync(path.join(source, file))]));
    fs.writeFileSync(path.join(source, 'package.json'), JSON.stringify({ ...JSON.parse(saved.get('package.json')), ...manifest }, null, 2));
    for (const file of leaveOut) fs.rmSync(path.join(source, file));
    await createPackage(source, target);
    for (const [file, bytes] of saved) fs.writeFileSync(path.join(source, file), bytes);
  };

  const check = async (file, change, expected) => {
    const target = path.join(resources, ...file.split('/'));
    const before = fs.readFileSync(target);
    await change(target);
    assert.deepEqual(findPackagedAppCodeProblemsInDir(resources), expected);
    fs.writeFileSync(target, before);
  };
  await check('backend/meetings/recently_deleted.py', fs.rmSync, ['missing: backend/meetings/recently_deleted.py']);
  await check('backend/meetings/attention.py', (file) => fs.appendFileSync(file, '\n'), ['differs: backend/meetings/attention.py']);
  await check('legal/vazirmatn-LICENSE.txt', fs.rmSync, ['missing: legal/vazirmatn-LICENSE.txt']);
  await check('legal/FFMPEG-COMPLIANCE.json', fs.rmSync, ['missing: legal/FFMPEG-COMPLIANCE.json']);
  await check('app.asar', fs.rmSync, ['missing: app.asar']);

  const font = listTrackedFiles(REPO_ROOT, ['src/renderer/fonts']).find((file) => file.endsWith('.woff2'));
  const page = 'src/renderer/recording-view.js';
  await check('app.asar', (file) => pack(file, [font, page]), [
    `missing: app.asar/${font}`, `missing: app.asar/${page}`,
  ]);
  const { main, version } = JSON.parse(extractFile(path.join(resources, 'app.asar'), 'package.json').toString());
  assert.deepEqual([main, version], [packageJson.main, packageJson.version]);
  await check('app.asar', (file) => pack(file, ['package.json']), ['missing: app.asar/package.json']);
  await check('app.asar', (file) => pack(file, [], { main: 'src/other.js' }), [
    'differs: app.asar/package.json (main)',
  ]);
  await check('app.asar', (file) => pack(file, [], { version: '0.0.1' }), [
    'differs: app.asar/package.json (version)',
  ]);
  await check('app.asar', (file) => fs.truncateSync(file, fs.statSync(file).size - 200000), findCutOff(resources));
});

test('the check of an installed folder fails for one missing backend file and runs in the installer check', (t) => {
  const resources = tempDir(t, 'installed-code');
  writePackagedAppCode(resources);
  // A whole package gets as far as its Python, which this folder does not have.
  assert.throws(() => verifyPackagedAppCode(['--resources', resources]), /packaged Python cannot load the backend/);
  fs.rmSync(path.join(resources, 'backend', 'meetings', 'attention.py'));
  assert.throws(() => verifyPackagedAppCode(['--resources', resources]), /\(1\): missing: backend\/meetings\/attention\.py$/);

  // PowerShell does not run here, so only the place and the exit code are pinned.
  const script = fs.readFileSync(path.join(REPO_ROOT, 'scripts', 'verify-windows-installer.ps1'), 'utf8').split(/\r?\n/).map((line) => line.trim());
  const call = script.indexOf("node scripts/verify-packaged-app-code.js --resources (Join-Path $installDir 'resources')");
  assert.ok(call > script.findIndex((line) => line.startsWith('$process = Start-Process -FilePath $installer ')));
  assert.ok(call < script.findIndex((line) => line.startsWith('$process = Start-Process -FilePath $uninstaller ')));
  assert.match(script[call + 1], /^if \(\$LASTEXITCODE -ne 0\) \{ throw /);
});

/** What a cut-off archive must report: at least one file, and only files of the archive. */
function findCutOff(resources) {
  const file = path.join(resources, 'app.asar');
  const whole = fs.readFileSync(file);
  fs.writeFileSync(file, whole.subarray(0, whole.length - 200000));
  const problems = findPackagedAppCodeProblemsInDir(resources);
  fs.writeFileSync(file, whole);
  assert.ok(problems.length > 0);
  assert.ok(problems.every((line) => /^(?:missing|differs): app\.asar\//.test(line)));
  return problems;
}

test('the build settings pack every file that the package check asks for', () => {
  // A file that these settings leave out would only be noticed when an installer is built.
  const { files, extraResources } = packageJson.build;
  const packed = (file) => files.reduce((kept, pattern) => (
    pattern.startsWith('!') ? kept && !path.posix.matchesGlob(file, pattern.slice(1)) : kept || path.posix.matchesGlob(file, pattern)
  ), false);
  const left = listTrackedFiles(REPO_ROOT, ASAR_PATHSPECS).filter((file) => !packed(file));
  assert.deepEqual(left, []);
  const backend = extraResources.find((entry) => entry.from === 'backend');
  const notCopied = listTrackedFiles(REPO_ROOT, RESOURCE_PATHSPECS)
    .filter((file) => file.startsWith('backend/') && !backend.filter.some((pattern) => path.posix.matchesGlob(file.slice('backend/'.length), pattern)));
  assert.deepEqual(notCopied, []);
});

test('the backend probe runs apart from the environment of the caller and names what does not load', () => {
  let call = null;
  const spawnSyncFn = (command, args, options) => {
    call = { command, args, options };
    return { status: 0, stdout: 'a line of a module\r\n125 backend modules load\r\n', stderr: '' };
  };
  const options = { pythonPath: 'python', backendDir: 'backend', spawnSyncFn, env: { PATH: 'p', PYTHONHOME: 'other', PythonPath: 'other' } };
  assert.equal(assertPackagedBackendLoads(options), '125 backend modules load');
  assert.deepEqual(call.args.slice(-1), ['backend']);
  assert.equal(call.args[0], '-B', 'the isolated Python of Windows ignores PYTHONDONTWRITEBYTECODE');
  assert.equal(call.options.env.PATH, 'p');
  assert.equal(call.options.env.PYTHONPATH, 'backend');
  assert.equal('PYTHONHOME' in call.options.env, false);
  assert.equal('PythonPath' in call.options.env, false);
  assert.throws(
    () => assertPackagedBackendLoads({ ...options, spawnSyncFn: () => ({ status: 1, stdout: '', stderr: 'audio.x: ModuleNotFoundError' }) }),
    /audio\.x: ModuleNotFoundError/,
  );
  assert.throws(() => assertPackagedBackendLoads({ ...options, spawnSyncFn: () => ({ status: null, error: new Error('ENOENT') }) }), /ENOENT/);
});

test('latest.yml must state the hash and size of the Windows installer', (t) => {
  const dist = tempDir(t, 'latest-yml');
  const name = `AvaNevis-Setup-${packageJson.version}.exe`;
  const bytes = Buffer.from('installer');
  const sha512 = crypto.createHash('sha512').update(bytes).digest('base64');
  fs.writeFileSync(path.join(dist, name), bytes);
  const write = (...files) => fs.writeFileSync(path.join(dist, 'latest.yml'), yaml.dump({ version: packageJson.version, files }));
  const log = t.mock.method(console, 'log', () => {});

  assert.throws(() => verifyWindowsUpdateMetadata([dist]), /Missing or empty/);
  write({ url: name, sha512, size: bytes.length });
  verifyWindowsUpdateMetadata([dist]);
  assert.equal(log.mock.callCount(), 1);
  write({ url: name, sha512: `${sha512.slice(0, -3)}A==`, size: bytes.length });
  assert.throws(() => verifyWindowsUpdateMetadata([dist]), /latest\.yml sha512 mismatch/);
  write({ url: name, sha512, size: bytes.length + 1 });
  assert.throws(() => verifyWindowsUpdateMetadata([dist]), /latest\.yml size mismatch/);
  write({ url: 'AvaNevis-Setup-0.0.1.exe', sha512, size: bytes.length });
  assert.throws(() => verifyWindowsUpdateMetadata([dist]), /missing files entry/);
  // The updater takes the first .exe, and asks the release for exactly the name in the entry.
  const good = { url: name, sha512, size: bytes.length };
  for (const url of ['AvaNevis-Setup-0.0.1.exe', 'AvaNevis-Setup-0.0.1.EXE?download=1', name]) {
    write({ url, sha512: 'stale', size: 1 }, good);
    assert.throws(() => verifyWindowsUpdateMetadata([dist]), /must list one \.exe file/);
    write(good, { url, sha512: 'stale', size: 1 });
    assert.throws(() => verifyWindowsUpdateMetadata([dist]), /must list one \.exe file/);
  }
  for (const url of [`old/${name}`, `./${name}`, `https://example.com/${name}`]) {
    write({ ...good, url });
    assert.throws(() => verifyWindowsUpdateMetadata([dist]), /missing files entry/);
  }
});

test('the update files that the installed electron-builder writes pass the check', async (t) => {
  const dist = tempDir(t, 'builder-yml');
  const { version, build } = packageJson;
  const write = async (platform, kinds) => {
    const packager = {
      platform, config: build, platformSpecificBuildOptions: {}, appInfo: { version, channel: null }, info: { metadata: packageJson },
      getResource: async () => null,
      emitArtifactCreated: async () => {},
    };
    const tasks = [];
    for (const kind of kinds) {
      const file = path.join(dist, build.artifactName.replace('${productName}', build.productName).replace('${version}', version).replace('${ext}', kind));
      const bytes = Buffer.from(`installer ${kind}`);
      fs.writeFileSync(file, bytes);
      tasks.push(...await createUpdateInfoTasks({
        file, packager, target: { outDir: dist }, arch: Arch.x64,
        safeArtifactName: computeSafeArtifactNameIfNeeded(path.basename(file), () => 'another-name'),
        updateInfo: { sha512: crypto.createHash('sha512').update(bytes).digest('base64'), size: bytes.length },
      }, build.publish));
    }
    await writeUpdateInfoFiles(tasks, packager);
  };
  t.mock.method(console, 'log', () => {});
  await write(Platform.WINDOWS, ['exe']);
  verifyWindowsUpdateMetadata([dist]);
  // Linux lists every kind in one file, in the order the builds end.
  for (const kinds of [['AppImage', 'pkg.tar.zst', 'deb'], ['deb', 'pkg.tar.zst', 'AppImage']]) {
    await write(Platform.LINUX, kinds);
    assert.equal(yaml.load(fs.readFileSync(path.join(dist, 'latest-linux.yml'), 'utf8')).files.length, 3);
    assertLinuxUpdateMetadata(dist, path.join(dist, `AvaNevis-Setup-${version}.AppImage`));
  }
});

test('the build scripts load nothing from src, except what cannot move before the page and the set-up code go', () => {
  const loaded = new Set();
  for (const file of listTrackedFiles(REPO_ROOT, ['build/*.js', 'scripts/*.js', ':!scripts/benchmarks'])) {
    const text = fs.readFileSync(path.join(REPO_ROOT, file), 'utf8');
    for (const [, target] of text.matchAll(/require\('(\.[^']*)'\)/g)) {
      const resolved = path.posix.join(path.posix.dirname(file), target);
      if (resolved.startsWith('src/')) loaded.add(`${file} -> ${resolved}`);
    }
  }
  assert.deepEqual([...loaded].sort(), [
    // The page loads these two with script tags. They move when the page is deleted.
    'build/shared/distribution-mode.js -> src/renderer/app-repair-helpers',
    'build/shared/qwen3-asr-catalog.js -> src/renderer/language-model-helpers',
    'build/shared/transcription-engine-catalog.js -> src/renderer/language-model-helpers',
    // It asks the set-up code of the app what it would download.
    'scripts/check-pinned-downloads.js -> src/main/parakeet-setup',
    'scripts/check-pinned-downloads.js -> src/main/qwen3-asr-setup',
    'scripts/check-pinned-downloads.js -> src/main/tinyasr-setup',
  ]);
});
