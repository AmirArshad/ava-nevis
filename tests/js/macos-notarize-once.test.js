'use strict';

/**
 * The way of a signed macOS release from the build to the files that people get, with a small real app, real
 * signatures, archives and block maps. Apple's tools (`xcrun`, `spctl`), the disk image and electron-builder are
 * stand-ins: a "ticket" is the file that Apple's stapler writes into an app, or a last line in the DMG.
 */

const { execFileSync, spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');
const yaml = require('js-yaml');

const { rebuildUpdateZip } = require('../../scripts/notarize-macos-files');
const { refreshMacDmgUpdateMetadata, verifyMacUpdateMetadata } = require('../../scripts/check-mac-signing-identity');

const ROOT = path.join(__dirname, '..', '..');
const VERSION = require('../../package.json').version;
const ZIP = `AvaNevis-Setup-${VERSION}.zip`;
const DMG = `AvaNevis-Setup-${VERSION}.dmg`;
const RELEASE_FILES = [DMG, `${DMG}.blockmap`, ZIP, `${ZIP}.blockmap`, 'latest-mac.yml'].sort();
const macOnly = { skip: process.platform !== 'darwin' && 'macOS only' };

const STAND_INS = {
  // Writes down each request. A ticket that Apple does not have is a name in $NO_TICKET_FOR.
  xcrun: `#!/bin/bash
echo "$*" >> "$TEST_LOG"
target="\${@: -1}"
case "$1 $2" in
  'notarytool submit') echo '{"id":"request-1"}' ;;
  'notarytool info') echo "{\\"status\\":\\"\${APPLE_ANSWER:-Accepted}\\"}" ;;
  'notarytool log') ;;
  'stapler staple')
    if [[ -n "$NO_TICKET_FOR" && "$target" == *"$NO_TICKET_FOR" ]]; then echo 'Record not found' >&2; exit 65; fi
    if [[ -d "$target" ]]; then echo ticket > "$target/Contents/CodeResources"; else echo ticket >> "$target"; fi ;;
  'stapler validate')
    if [[ -d "$target" ]]; then test -f "$target/Contents/CodeResources"; else test "$(tail -n 1 "$target")" = ticket; fi ;;
  *) exit 64 ;;
esac
`,
  spctl: '#!/bin/bash\necho "spctl $*" >> "$TEST_LOG"\n',
  sleep: '#!/bin/bash\n',
  // The real one, but its ad-hoc signature passes for one of a certificate.
  codesign: `#!/bin/bash
code=0
if [[ "\${@: -1}" != *.dmg ]]; then /usr/bin/codesign "$@"; code=$?; fi
if [[ "$1" == -d* && -z "$AD_HOC" ]]; then echo 'Authority=Developer ID Application: Test (TEAM123456)' >&2; fi
exit $code
`,
  // The "disk image" is the folder dmg-content.
  hdiutil: `#!/bin/bash
case "$1" in
  attach) /usr/bin/ditto dmg-content "$5" ;;
  detach) rm -rf "$2"/* ;;
esac
`,
  '7za': `#!/bin/bash
echo "7za $*" >> "$TEST_LOG"
if [[ -n "$ZIP_FAILS" ]]; then exit 2; fi
for argument in "$@"; do [[ "$argument" != *.zip ]] || out="$argument"; done
/usr/bin/zip -q -r -y "$out" "\${@: -1}"
`,
};

function makeApp(app, marker = 'one') {
  const framework = path.join(app, 'Contents', 'Frameworks', 'Tiny.framework');
  fs.mkdirSync(path.join(app, 'Contents', 'MacOS'), { recursive: true });
  fs.mkdirSync(path.join(framework, 'Versions', 'A', 'Resources'), { recursive: true });
  fs.copyFileSync('/usr/bin/true', path.join(app, 'Contents', 'MacOS', 'AvaNevis'));
  fs.copyFileSync('/usr/bin/true', path.join(framework, 'Versions', 'A', 'Tiny'));
  const plist = (id, name, type) => `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${id}</string><key>CFBundleExecutable</key><string>${name}</string>
<key>CFBundlePackageType</key><string>${type}</string><key>Marker</key><string>${marker}</string></dict></plist>`;
  fs.writeFileSync(path.join(app, 'Contents', 'Info.plist'), plist('invalid.test.app', 'AvaNevis', 'APPL'));
  fs.writeFileSync(path.join(framework, 'Versions', 'A', 'Resources', 'Info.plist'), plist('invalid.test.tiny', 'Tiny', 'FMWK'));
  fs.symlinkSync('A', path.join(framework, 'Versions', 'Current'));
  fs.symlinkSync('Versions/Current/Tiny', path.join(framework, 'Tiny'));
  fs.symlinkSync('Versions/Current/Resources', path.join(framework, 'Resources'));
  for (const target of [path.join(framework, 'Versions', 'A'), app]) {
    execFileSync('/usr/bin/codesign', ['--force', '--sign', '-', target], { stdio: 'pipe' });
  }
}

/** Runs in the place of electron-builder: writes down its arguments and leaves the files of a build in dist/. */
async function fakeElectronBuilder() {
  /* eslint-disable global-require */
  const { execFileSync: run } = require('node:child_process');
  const files = require('node:fs');
  const { buildBlockMap } = require('app-builder-lib/out/targets/blockmap/blockmap');
  /* eslint-enable global-require */
  files.appendFileSync(process.env.TEST_LOG, `electron-builder ${process.argv.slice(2).join(' ')}\n`);
  files.mkdirSync('dist');
  files.cpSync('app-source', 'dist/mac-arm64', { recursive: true, verbatimSymlinks: true });
  if (process.argv.includes('--dir')) return;
  const { version } = JSON.parse(files.readFileSync('package.json', 'utf8'));
  const names = ['zip', 'dmg'].map((extension) => `AvaNevis-Setup-${version}.${extension}`);
  run('/usr/bin/zip', ['-q', '-r', '-y', `../${names[0]}`, 'AvaNevis.app'], { cwd: 'dist/mac-arm64' });
  files.writeFileSync(`dist/${names[1]}`, 'disk image\n');
  const entries = [];
  for (const name of names) entries.push({ url: name, ...await buildBlockMap(`dist/${name}`, 'gzip', `dist/${name}.blockmap`) });
  files.writeFileSync('dist/latest-mac.yml', JSON.stringify({
    version, files: entries, path: names[0], sha512: entries[0].sha512, minimumSystemVersion: '24.0.0', releaseDate: '2026-01-01T00:00:00.000Z',
  }));
}

/** A small checkout with the real scripts. */
function makeCheckout(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'notarize-once-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const write = (name, text) => {
    fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    fs.writeFileSync(path.join(root, name), text, { mode: 0o755 });
  };
  for (const name of ['package.json', 'scripts/check-mac-signing-identity.js', 'scripts/notarize-macos-files.js',
    'scripts/notarize-macos-dmg.sh', 'scripts/verify-macos-installer.sh', 'scripts/lib/update-metadata.js']) {
    write(name, fs.readFileSync(path.join(ROOT, name)));
  }
  // The checks inside the app need a complete one. Here only: with which arguments does the caller start them?
  write('scripts/verify-macos-packaged-app.sh', '#!/bin/bash\necho "packaged-app ${*:2}" >> "$TEST_LOG"\n');
  for (const [name, text] of Object.entries(STAND_INS)) write(`bin/${name}`, text);
  fs.mkdirSync(path.join(root, 'node_modules'));
  for (const name of ['app-builder-lib', 'js-yaml']) {
    fs.symlinkSync(path.join(ROOT, 'node_modules', name), path.join(root, 'node_modules', name));
  }
  write('node_modules/electron-builder/package.json', '{"bin":{"electron-builder":"cli.js"}}');
  write('node_modules/electron-builder/cli.js', `(${fakeElectronBuilder})();`);
  makeApp(path.join(root, 'app-source', 'AvaNevis.app'));
  fs.cpSync(path.join(root, 'app-source'), path.join(root, 'dmg-content'), { recursive: true, verbatimSymlinks: true });

  const env = {
    PATH: `${path.join(root, 'bin')}:${path.dirname(process.execPath)}:/usr/bin:/bin:/usr/sbin:/sbin`,
    HOME: root,
    TMPDIR: root,
    TEST_LOG: path.join(root, 'log.txt'),
    ELECTRON_BUILDER_7ZIP_PATH: path.join(root, 'bin', '7za'),
  };
  const certificate = { CSC_NAME: 'No such certificate on this computer' };
  const notary = { APPLE_KEYCHAIN_PROFILE: 'test-profile' };
  const run = (command, args, extra) => {
    const result = spawnSync(command, args, { cwd: root, env: { ...env, ...extra }, encoding: 'utf8' });
    return { status: result.status, output: result.stdout + result.stderr };
  };
  const dist = path.join(root, 'dist');
  return {
    root,
    dist,
    build: (extra = { ...certificate, ...notary }, args = ['--mac']) => run(process.execPath, ['scripts/check-mac-signing-identity.js', '--run', '--', ...args], extra),
    notarize: (extra) => run('/bin/bash', ['scripts/notarize-macos-dmg.sh'], { ...certificate, ...notary, ...extra }),
    verify: (extra) => run('/bin/bash', ['scripts/verify-macos-installer.sh'], { ...notary, ...extra }),
    rebuildZip: (appPath) => {
      const files = { appPath, zipPath: path.join(dist, ZIP), updateFilePath: path.join(dist, 'latest-mac.yml') };
      const result = run(process.execPath, ['-e', `require('./scripts/notarize-macos-files').rebuildUpdateZip(${JSON.stringify(files)})`]);
      assert.equal(result.status, 0, result.output);
    },
    log: () => fs.readFileSync(env.TEST_LOG, 'utf8'),
    // What the workflow would upload.
    finished: () => fs.readdirSync(dist).filter((name) => RELEASE_FILES.includes(name)).sort(),
    unzip: (zip) => {
      const target = fs.mkdtempSync(path.join(root, 'unzipped-'));
      execFileSync('/usr/bin/ditto', ['-x', '-k', zip, target]);
      return path.join(target, 'AvaNevis.app');
    },
  };
}

test('Apple gets only the DMG, and the update ZIP is made again with the app that has its ticket', macOnly, (t) => {
  const checkout = makeCheckout(t);
  const built = checkout.build();
  assert.equal(built.status, 0, built.output);
  assert.match(checkout.log(), /electron-builder .*-c\.mac\.notarize=false/);
  assert.match(built.output, /NOT FINISHED/);
  assert.deepEqual(checkout.finished(), [], 'nothing looks finished before Apple has answered');
  assert.notEqual(checkout.verify().status, 0);

  const waiting = path.join(checkout.dist, 'not-notarized');
  const before = yaml.load(fs.readFileSync(path.join(waiting, 'latest-mac.yml'), 'utf8'));
  const notarized = checkout.notarize();
  assert.equal(notarized.status, 0, notarized.output);
  assert.deepEqual(checkout.log().match(/notarytool submit \S+/g).map((line) => path.basename(line)), [DMG]);
  assert.deepEqual(checkout.finished(), RELEASE_FILES);
  assert.equal(fs.existsSync(waiting), false);

  verifyMacUpdateMetadata({ distDir: checkout.dist, version: VERSION });
  // Compressed, and with the links of a framework as links.
  assert.match(checkout.log(), /^7za a .*-mx=7 .*-snl /m);
  const after = yaml.load(fs.readFileSync(path.join(checkout.dist, 'latest-mac.yml'), 'utf8'));
  assert.notEqual(after.sha512, before.sha512);
  assert.equal(after.sha512, after.files[0].sha512);
  const withoutBytes = ({ files, sha512, ...rest }) => ({ ...rest, files: files.map(({ url }) => url) });
  assert.deepEqual(withoutBytes(after), withoutBytes(before));

  const app = checkout.unzip(path.join(checkout.dist, ZIP));
  assert.ok(fs.existsSync(path.join(app, 'Contents', 'CodeResources')), 'the ticket');
  assert.equal(fs.readlinkSync(path.join(app, 'Contents', 'Frameworks', 'Tiny.framework', 'Versions', 'Current')), 'A');
  execFileSync('/usr/bin/codesign', ['--verify', '--deep', '--strict', app], { stdio: 'pipe' });

  const verified = checkout.verify();
  assert.equal(verified.status, 0, verified.output);
  assert.match(checkout.log(), /packaged-app --ticket-on-dmg/);
});

test('a failure on the way leaves no file that looks finished', macOnly, (t) => {
  const checkout = makeCheckout(t);
  assert.equal(checkout.build().status, 0);
  const waitingZip = path.join(checkout.dist, 'not-notarized', ZIP);
  const oldZip = fs.readFileSync(waitingZip);
  for (const [name, extra, message] of [
    ['no credentials', { APPLE_KEYCHAIN_PROFILE: '' }, /no notarization credentials/],
    ['Apple refuses the DMG', { APPLE_ANSWER: 'Invalid' }, /notarization failed/],
    ['the ticket does not cover the app', { NO_TICKET_FOR: 'AvaNevis.app' }, /Failed to staple notarization ticket to .*AvaNevis\.app/],
    ['the archiver fails', { ZIP_FAILS: '1' }, /exit(ed)? (with )?code:? 2|ERR_ELECTRON_BUILDER_CANNOT_EXECUTE/i],
  ]) {
    const result = checkout.notarize(extra);
    assert.notEqual(result.status, 0, name);
    assert.match(result.output, message, name);
    assert.deepEqual(checkout.finished(), [], name);
    assert.ok(fs.readFileSync(waitingZip).equals(oldZip), name);
  }
  // The next try works with what is there.
  const again = checkout.notarize();
  assert.equal(again.status, 0, again.output);
  assert.deepEqual(checkout.finished(), RELEASE_FILES);
});

test('the installer check refuses a missing ticket and another app', macOnly, async (t) => {
  const checkout = makeCheckout(t);
  assert.equal(checkout.build().status, 0);
  assert.equal(checkout.notarize().status, 0);
  const app = path.join(checkout.dist, 'mac-arm64', 'AvaNevis.app');
  const ticket = path.join(app, 'Contents', 'CodeResources');
  const refuses = (message, extra) => {
    const result = checkout.verify(extra);
    assert.notEqual(result.status, 0, String(message));
    assert.match(result.output, message);
  };

  // The ZIP holds the right app, but without its ticket, and its update entry is right.
  fs.rmSync(ticket);
  checkout.rebuildZip(app);
  fs.writeFileSync(ticket, 'ticket\n');
  for (const extra of [{}, { APPLE_KEYCHAIN_PROFILE: '' }, { APPLE_KEYCHAIN_PROFILE: '', AVANEVIS_REQUIRE_SIGNED_RELEASE: '1' }]) {
    const result = checkout.verify(extra);
    assert.notEqual(result.status, 0);
    assert.match(result.output, /The app in the ZIP is the built app/);
    assert.doesNotMatch(result.output, /has its ticket|update ZIP verified/);
  }

  checkout.rebuildZip(app);
  assert.equal(checkout.verify().status, 0);

  const other = path.join(checkout.root, 'other', 'AvaNevis.app');
  makeApp(other, 'two');
  checkout.rebuildZip(other);
  refuses(/The app in the ZIP is not /);
  checkout.rebuildZip(app);

  const inDmg = path.join(checkout.root, 'dmg-content', 'AvaNevis.app');
  fs.rmSync(inDmg, { recursive: true });
  fs.cpSync(other, inDmg, { recursive: true, verbatimSymlinks: true });
  refuses(/The app in the DMG is not /);

  // The DMG has no ticket, although one is expected.
  const dmgPath = path.join(checkout.dist, DMG);
  fs.writeFileSync(dmgPath, 'disk image\n');
  await refreshMacDmgUpdateMetadata({ dmgPath, latestMacYmlPath: path.join(checkout.dist, 'latest-mac.yml') });
  verifyMacUpdateMetadata({ distDir: checkout.dist, version: VERSION });
  const withoutTicket = checkout.verify();
  assert.notEqual(withoutTicket.status, 0);
  assert.doesNotMatch(withoutTicket.output, /The app in the DMG/);
});

test('a build with a certificate only, an ad-hoc build and a build without a DMG stay in dist/', macOnly, (t) => {
  for (const [name, env, args, notarize] of [
    ['certificate only', { CSC_NAME: 'No such certificate on this computer' }, ['--mac'], false],
    ['ad-hoc', { AD_HOC: '1' }, ['--mac'], undefined],
    ['no DMG', { CSC_NAME: 'No such certificate on this computer', APPLE_KEYCHAIN_PROFILE: 'test-profile' }, ['--mac', '--dir'], true],
  ]) {
    const checkout = makeCheckout(t);
    const built = checkout.build(env, args);
    assert.equal(built.status, 0, built.output);
    assert.equal(/-c\.mac\.notarize=(\w+)/.exec(checkout.log())?.[1], notarize === undefined ? undefined : String(notarize), name);
    assert.doesNotMatch(built.output, /NOT FINISHED/, name);
    if (args.includes('--dir')) continue;
    assert.deepEqual(checkout.finished(), RELEASE_FILES, name);
    const skipped = checkout.notarize({ ...env, APPLE_KEYCHAIN_PROFILE: '' });
    assert.equal(skipped.status, 0, skipped.output);
    assert.match(skipped.output, /Skipping macOS DMG notarization/);
    const verified = checkout.verify({ ...env, APPLE_KEYCHAIN_PROFILE: '' });
    assert.equal(verified.status, 0, verified.output);
    assert.doesNotMatch(checkout.log(), /--ticket-on-dmg|notarytool|spctl/, name);
  }
});

test('the new ZIP is byte for byte the one of electron-builder', macOnly, async (t) => {
  /* eslint-disable global-require */
  const { getCacheDirectory } = require('app-builder-lib/out/util/electronGet');
  const { ArchiveTarget } = require('app-builder-lib/out/targets/ArchiveTarget');
  const { Platform } = require('app-builder-lib');
  const { build } = require('../../package.json');
  /* eslint-enable global-require */
  if (!fs.existsSync(path.join(getCacheDirectory({ allowEnvVarOverride: true }), '7zip@1.0.0'))) {
    t.skip('the archiver of electron-builder is not on this computer; an installer build brings it');
    return;
  }
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'notarize-zip-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const appPath = path.join(root, 'mac-arm64', 'AvaNevis.app');
  makeApp(appPath);
  const zipPath = path.join(root, ZIP);
  let task;
  const packager = {
    platform: Platform.MAC,
    config: build,
    platformSpecificBuildOptions: build.mac,
    // As in electron-builder's PlatformPackager.
    compression: build.mac.compression || build.compression || 'normal',
    projectDir: root,
    expandArtifactNamePattern: () => ZIP,
    computeSafeArtifactName: () => null,
    createGetFileMatchersOptions: (outDir, arch, customBuildOptions) => ({
      macroExpander: (text) => text, customBuildOptions, globalOutDir: outDir, defaultSrc: root,
    }),
    info: { emitArtifactBuildStarted: async () => {}, emitArtifactBuildCompleted: async () => {} },
  };
  const target = new ArchiveTarget('zip', root, packager, true);
  Object.defineProperty(target, 'buildQueueManager', { value: { add: (job) => { task = job; } } });
  await target.build(appPath, 3);
  await task();
  // Digests: a comparison of two different buffers takes minutes to print.
  const digests = () => [zipPath, `${zipPath}.blockmap`]
    .map((file) => crypto.createHash('sha512').update(fs.readFileSync(file)).digest('base64'));
  const original = digests();
  const { size } = fs.statSync(zipPath);
  const updateFilePath = path.join(root, 'latest-mac.yml');
  fs.writeFileSync(updateFilePath, yaml.dump({ files: [{ url: ZIP, sha512: 'old', size: 1, blockMapSize: 5 }], path: ZIP, sha512: 'old' }));
  const info = await rebuildUpdateZip({ appPath, zipPath, updateFilePath });
  assert.deepEqual(digests(), original);
  assert.deepEqual(yaml.load(fs.readFileSync(updateFilePath, 'utf8')), {
    files: [{ url: ZIP, sha512: info.sha512, size }], path: ZIP, sha512: info.sha512,
  });
});
