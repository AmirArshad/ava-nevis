#!/usr/bin/env node
'use strict';

/**
 * Puts the app of v0.6.0 together as a finished folder: the Rust program, Node with the helper, and everything that
 * package.json gives the Electron app as extra resources. `electron-builder --prepackaged` makes the installers from it.
 *
 *   node build/prepare-resources.js
 *   (cd native/app && cargo build --release --locked)
 *   node build/package-app.js --program native/app/target/release/avanevis --out dist/new-app [--identity <name>]
 *
 * On macOS it signs, without `--identity` only ad hoc. `--with-driver` is for a test package whose program was built with
 * `--features driver-in-release`.
 */

const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { parseArgs } = require('node:util');

const { openSafeZip } = require('./archive-entries');
const { downloadFile } = require('./build-download');
const { getBuildDownload } = require('./download-manifest');

const ROOT = path.join(__dirname, '..');
const VERSION = '0.6.0';

/** What the helper reads of this repository, as plain files: Node cannot read an app.asar. */
const HELPER_FILES = ['src', 'build/shared', 'build/parakeet/*.lock.json', 'build/qwen3-asr/*.lock.json', 'build/tinyasr/*.json'];
/** The page of the Electron app. The helper still needs scripts of it, but neither its looks nor its fonts. */
const ONLY_FOR_THE_PAGE = /^src\/renderer\/(fonts|styles)\/|\.(html|css|svg|woff2|ttf)$/;
const HELPER_PACKAGES = ['adm-zip'];

const LAYOUTS = {
  darwin: { app: 'AvaNevis.app', program: 'Contents/MacOS/AvaNevis', resources: 'Contents/Resources', node: 'nodeMac', builder: 'mac' },
  win32: { app: 'AvaNevis', program: 'AvaNevis.exe', resources: 'resources', node: 'nodeWin', builder: 'win' },
  linux: { app: 'AvaNevis', program: 'avanevis', resources: 'resources', node: 'nodeLinux', builder: 'linux' },
};

function listTracked(pathspecs) {
  const listed = execFileSync('git', ['ls-files', '-z', '--', ...pathspecs], { cwd: ROOT, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
  return listed.split('\0').filter(Boolean);
}

/** Copies without a second copy on the disk where the disk can do that, and keeps links as they are. */
function copy(from, to) {
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.cpSync(from, to, {
    recursive: true,
    verbatimSymlinks: true,
    mode: fs.constants.COPYFILE_FICLONE,
    filter: (source) => path.basename(source) !== '.DS_Store',
  });
}

function copyTracked(files, destination) {
  for (const file of files) copy(path.join(ROOT, file), path.join(destination, file));
}

/** The same resources as in the Electron app, from the same lists. */
function copyExtraResources(build, builder, resources) {
  for (const { from, to, filter } of [...build.extraResources, ...(build[builder].extraResources || [])]) {
    const isWhole = !filter || (filter.length === 1 && filter[0] === '**/*');
    if (isWhole) copy(path.join(ROOT, from), path.join(resources, to));
    else if (from === to && filter.length === 1 && filter[0] === '**/*.py') copyTracked(listTracked([`${from}/*.py`]), resources);
    else throw new Error(`build.extraResources has a filter that this script does not know: ${JSON.stringify({ from, to, filter })}`);
  }
}

/** Only the program and its licence, out of the pinned archive. */
async function stageNode(download, destination) {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-node-'));
  try {
    const archive = path.join(work, path.posix.basename(new URL(download.url).pathname));
    await downloadFile(download, archive);
    const isZip = archive.endsWith('.zip');
    const root = path.basename(archive).replace(/\.(zip|tar\.gz)$/, '');
    const wanted = [[isZip ? 'node.exe' : 'bin/node', isZip ? 'node.exe' : 'node'], ['LICENSE', 'LICENSE']];
    const zip = isZip ? openSafeZip(archive) : null;
    if (!isZip) execFileSync('tar', ['-xzf', archive, '-C', work, ...wanted.map(([name]) => `${root}/${name}`)]);
    fs.mkdirSync(destination, { recursive: true });
    for (const [name, target] of wanted) {
      const bytes = zip ? zip.getEntry(`${root}/${name}`).getData() : fs.readFileSync(path.join(work, root, name));
      fs.writeFileSync(path.join(destination, target), bytes, { mode: target === 'LICENSE' ? 0o644 : 0o755 });
    }
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

function copyHelper(manifest, destination) {
  copyTracked(listTracked(HELPER_FILES).filter((file) => !ONLY_FOR_THE_PAGE.test(file)), destination);
  for (const name of HELPER_PACKAGES) copy(path.join(ROOT, 'node_modules', name), path.join(destination, 'node_modules', name));
  fs.writeFileSync(path.join(destination, 'package.json'), `${JSON.stringify({ name: manifest.name, version: VERSION, private: true })}\n`);
}

function writeInfoPlist(build, contents) {
  const info = {
    CFBundleDevelopmentRegion: 'en',
    CFBundleExecutable: 'AvaNevis',
    CFBundleIconFile: 'icon.icns',
    CFBundleIdentifier: build.appId,
    CFBundleInfoDictionaryVersion: '6.0',
    CFBundleName: build.productName,
    CFBundlePackageType: 'APPL',
    CFBundleShortVersionString: VERSION,
    CFBundleVersion: VERSION,
    LSApplicationCategoryType: build.mac.category,
    NSHighResolutionCapable: true,
    NSPrincipalClass: 'NSApplication',
    NSSupportsAutomaticGraphicsSwitching: true,
    ...build.mac.extendInfo,
  };
  execFileSync('plutil', ['-convert', 'xml1', '-o', path.join(contents, 'Info.plist'), '-'], { input: JSON.stringify(info) });
}

/** As electron-builder calls the same script for the Electron app. */
async function signMac(build, app, identity) {
  const entitlements = path.join(ROOT, 'build/entitlements.app.plist');
  const inherited = path.join(ROOT, build.mac.entitlementsInherit);
  await require('./mac-sign').sign({
    app,
    identity,
    identityValidation: false,
    platform: 'darwin',
    preAutoEntitlements: false,
    preEmbedProvisioningProfile: false,
    strictVerify: true,
    optionsForFile: (file) => ({
      entitlements: file === app || file === path.join(app, LAYOUTS.darwin.program) ? entitlements : inherited,
      hardenedRuntime: true,
      // An ad hoc signature gets no timestamp from Apple.
      ...(identity === '-' && { timestamp: 'none' }),
    }),
  });
}

/** With the driver any program of the same user could steer the app, so a package for people must not have it. */
function assertNoDriver(program) {
  if (fs.readFileSync(program).includes('GPUI_KIT_DRIVER')) {
    throw new Error('This program can be steered by other programs. Build it without the driver, or give --with-driver for a test.');
  }
}

async function packageApp({ program, out, identity = '-', platform = process.platform, 'with-driver': hasDriver = false }) {
  if (!hasDriver) assertNoDriver(program);
  const layout = LAYOUTS[platform];
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const app = path.resolve(out, layout.app);
  const resources = path.join(app, layout.resources);
  if (fs.existsSync(app)) throw new Error(`${app} is there already. Remove it first.`);

  copy(path.resolve(program), path.join(app, layout.program));
  copyExtraResources(manifest.build, layout.builder, resources);
  copyHelper(manifest, path.join(resources, 'app'));
  await stageNode(getBuildDownload(layout.node), path.join(resources, 'node'));
  if (platform === 'darwin') {
    copy(path.join(ROOT, manifest.build.mac.icon), path.join(resources, 'icon.icns'));
    writeInfoPlist(manifest.build, path.join(app, 'Contents'));
    await signMac(manifest.build, app, identity);
  }
  return app;
}

if (require.main === module) {
  const { values } = parseArgs({ options: { program: { type: 'string' }, out: { type: 'string' }, identity: { type: 'string' }, 'with-driver': { type: 'boolean' } } });
  if (!values.program || !values.out) {
    console.error('Usage: node build/package-app.js --program <file> --out <folder> [--identity <name>] [--with-driver]');
    process.exit(2);
  }
  packageApp(values).then((app) => console.log(`Made ${app}`), (error) => {
    console.error(error);
    process.exit(1);
  });
}

module.exports = { HELPER_FILES, VERSION, assertNoDriver, copyExtraResources, copyHelper, packageApp };
