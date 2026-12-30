'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');

const { createPackage } = require('@electron/asar');
const packageJson = require('../../package.json');
const afterPack = require('../../build/after-pack');
const { writeFiles, writeWindowsPythonTree } = require('./fixtures/windows-python-tree');
const {
  buildOuterBundleResealArgs,
  isSealedDataFile,
  refreshMacOSSpeakrsIntegrity,
  sign: signMacApp,
} = require('../../build/mac-sign');
const {
  evaluateWindowsSigningConfig,
  windowsSigningEnvironment,
} = require('../../scripts/check-win-signing-config');
const {
  AD_HOC_IDENTITY,
  evaluateMacSigningIdentity,
  evaluateNotarizationCredentials,
  notarizationEnvironment,
} = require('../../scripts/check-mac-signing-identity');
const {
  getSpeakrsCliBinaryName,
  SPEAKRS_VALIDATE_WAV_NAME,
  writeSpeakrsPackagedIntegrityManifest,
} = require('../../build/prepare-resources');
const {
  inspectPackagedSpeakrsLayout,
} = require('../../src/ai-addon/speakrs-cli-integrity');
const { inspectPackagedTinyAsrCli } = require('../../src/ai-addon/tinyasr-cli-integrity');
const { stageTinyAsrFixture } = require('./tinyasr-cli-fixture');

const ROOT = path.join(__dirname, '..', '..');
const RELEASE_WORKFLOW = fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'build-release.yml'), 'utf8');
const WIN_VERIFY_SCRIPT = fs.readFileSync(path.join(ROOT, 'scripts', 'verify-windows-installer.ps1'), 'utf8');
const MAC_APP_VERIFY_SCRIPT = fs.readFileSync(path.join(ROOT, 'scripts', 'verify-macos-packaged-app.sh'), 'utf8');
const MAC_DMG_VERIFY_SCRIPT = fs.readFileSync(path.join(ROOT, 'scripts', 'verify-macos-installer.sh'), 'utf8');

function writeMinimalPeExecutable(filePath, trailingBytes = Buffer.from('unsigned')) {
  const header = Buffer.alloc(0x48, 0);
  header.write('MZ', 0, 'ascii');
  header.writeUInt32LE(0x40, 0x3c);
  header.write('PE\0\0', 0x40, 'ascii');
  header.writeUInt16LE(0x8664, 0x44);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, Buffer.concat([header, trailingBytes]));
}

function writeMinimalArm64MachO(filePath, trailingBytes = Buffer.from('unsigned')) {
  const header = Buffer.alloc(16, 0);
  header.writeUInt32LE(0xfeedfacf, 0);
  header.writeUInt32LE(0x0100000c, 4);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, Buffer.concat([header, trailingBytes]));
}

function sha256File(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

async function packRenderer(tempDir, resourcesPath, html) {
  const source = path.join(tempDir, 'source');
  const renderer = path.join(source, 'src', 'renderer');
  fs.mkdirSync(renderer, { recursive: true });
  fs.mkdirSync(resourcesPath, { recursive: true });
  fs.writeFileSync(path.join(renderer, 'index.html'), html);
  await createPackage(source, path.join(resourcesPath, 'app.asar'));
}

function packContext(platform, appOutDir, resourcesPath) {
  return { electronPlatformName: platform, appOutDir, packager: { getResourcesDir: () => resourcesPath } };
}

test('afterPack rejects an archive with Whisper first-time setup on every platform', async (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-afterpack-renderer-'));
  t.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));
  const resourcesPath = path.join(tempDir, 'resources');
  const renderer = fs.readFileSync(path.join(ROOT, 'src', 'renderer', 'index.html'), 'utf8');
  // A mixed build can have the Parakeet card and still carry the old modal.
  await packRenderer(tempDir, resourcesPath, renderer + '<div id="ftue-modal">Downloading the default Whisper transcription model.</div>');
  for (const platform of ['darwin', 'linux', 'win32']) {
    await assert.rejects(
      () => afterPack(packContext(platform, tempDir, resourcesPath)),
      /Parakeet-only setup UI/,
    );
  }

  const currentResources = path.join(tempDir, 'current-resources');
  await packRenderer(tempDir, currentResources, renderer);
  for (const platform of ['darwin', 'linux']) {
    assert.equal(await afterPack(packContext(platform, tempDir, currentResources)), null);
  }

  // Rebuilding app.asar at the same path must not serve stale cached ASAR headers.
  await packRenderer(tempDir, currentResources, '<div id="whisper-engine-card">stale</div>');
  await assert.rejects(
    () => afterPack(packContext('darwin', tempDir, currentResources)),
    /Parakeet-only setup UI/,
  );

  // Retired Whisper site-packages and backend files fail closed across platforms.
  await packRenderer(tempDir, currentResources, renderer);
  const retiredPkg = path.join(currentResources, 'python', 'lib', 'python3.14', 'site-packages', 'faster_whisper');
  fs.mkdirSync(retiredPkg, { recursive: true });
  await assert.rejects(
    () => afterPack(packContext('linux', tempDir, currentResources)),
    /retired Whisper package: faster_whisper/,
  );
  fs.rmSync(retiredPkg, { recursive: true, force: true });

  const retiredBackend = path.join(currentResources, 'backend', 'transcription', 'faster_whisper_transcriber.py');
  fs.mkdirSync(path.dirname(retiredBackend), { recursive: true });
  fs.writeFileSync(retiredBackend, '# retired\n');
  await assert.rejects(
    () => afterPack(packContext('darwin', tempDir, currentResources)),
    /retired Whisper backend file/,
  );
  fs.rmSync(retiredBackend);
  assert.equal(await afterPack(packContext('darwin', tempDir, currentResources)), null);
});

test('afterPack refreshes win32 Speakrs and TinyASR integrity after Authenticode changes binary bytes and enforces Windows Python trims', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-afterpack-win-'));
  try {
    const resourcesPath = path.join(tempDir, 'resources');
    const context = packContext('win32', tempDir, resourcesPath);
    await packRenderer(tempDir, resourcesPath, '<div id="parakeet-engine-card">Parakeet v3</div>');
    const binDir = path.join(resourcesPath, 'bin');
    const cliPath = path.join(binDir, getSpeakrsCliBinaryName('win32'));
    const wavPath = path.join(binDir, SPEAKRS_VALIDATE_WAV_NAME);

    writeMinimalPeExecutable(cliPath, Buffer.from('raw-cargo-build'));
    fs.writeFileSync(wavPath, Buffer.from('RIFF-fixture'));
    writeSpeakrsPackagedIntegrityManifest(binDir, 'win32');
    stageTinyAsrFixture(binDir, 'win32');
    writeWindowsPythonTree(path.join(resourcesPath, 'python'));

    // Simulate WinPackager Authenticode-signing speakrs-cli.exe while copying extraResources.
    writeMinimalPeExecutable(cliPath, Buffer.from('authenticode-signed-payload'));
    stageTinyAsrFixture(binDir, 'win32', { payload: 'signed', withPin: false });
    assert.equal(inspectPackagedTinyAsrCli({ platform: 'win32', resourcesPath }).reason, 'checksum-mismatch');
    const staleCheck = inspectPackagedSpeakrsLayout({ platform: 'win32', resourcesPath });
    assert.equal(staleCheck.ok, false);

    const manifestPath = await afterPack(context);
    assert.equal(manifestPath, path.join(binDir, 'speakrs-integrity.json'));
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    assert.equal(manifest.platforms['win32-x64'].cli.sha256, sha256File(cliPath));

    const freshCheck = inspectPackagedSpeakrsLayout({ platform: 'win32', resourcesPath });
    assert.equal(freshCheck.ok, true);
    assert.equal(inspectPackagedTinyAsrCli({ platform: 'win32', resourcesPath }).ok, true);

    // Windows build-time Python trims must hold in the packed output (NSIS and MSIX).
    const pythonDir = path.join(resourcesPath, 'python');
    assert.equal(sha256File(path.join(binDir, 'vcruntime140.dll')), sha256File(path.join(pythonDir, 'vcruntime140.dll')));
    assert.equal(fs.existsSync(path.join(resourcesPath, 'runtimes', 'llama-cpp')), false);
    fs.unlinkSync(path.join(pythonDir, 'msvcp140_1.dll'));
    await assert.rejects(() => afterPack(context), /required path missing: msvcp140_1\.dll/);
    writeFiles(pythonDir, ['msvcp140_1.dll']);
    writeFiles(pythonDir, ['DLLs/_SSL.PDB']);
    await assert.rejects(
      () => afterPack(context),
      /build-time trims \(1\): PDB debug symbols \(\*\.pdb\) still present: DLLs\/_SSL\.PDB/,
    );
    fs.rmSync(path.join(pythonDir, 'DLLs', '_SSL.PDB'));
    fs.rmSync(path.join(pythonDir, 'python314.dll'));
    await assert.rejects(
      () => afterPack(context),
      /required path missing: python314\.dll/,
    );
    fs.rmSync(pythonDir, { recursive: true, force: true });
    await assert.rejects(
      () => afterPack(context),
      /Windows packaged Python directory is missing/,
    );
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('the macOS build keeps the hardened runtime, the rights of its helpers and the texts for microphone and system audio', () => {
  const { mac } = require('../../package.json').build;
  // Apple does not check an app without the hardened runtime.
  assert.equal(mac.hardenedRuntime, true);
  const rights = (file) => new Set([...fs.readFileSync(path.join(__dirname, '..', '..', file), 'utf8')
    .matchAll(/<key>([^<]+)<\/key>\s*<true\/>/g)].map((match) => match[1]));
  const helper = rights(mac.entitlementsInherit);
  assert.ok(helper.has('com.apple.security.inherit'));
  assert.equal(rights(mac.entitlements).has('com.apple.security.inherit'), false);
  for (const file of [mac.entitlements, mac.entitlementsInherit]) {
    assert.ok(rights(file).has('com.apple.security.device.audio-input'), file);
  }
  for (const key of ['NSMicrophoneUsageDescription', 'NSAudioCaptureUsageDescription']) {
    assert.ok(mac.extendInfo[key]?.trim(), key);
  }
});

test('mac-sign builds outer non-deep reseal args and refreshes Speakrs integrity after codesign', () => {
  const devArgs = buildOuterBundleResealArgs({
    app: '/tmp/AvaNevis.app',
    identity: 'ABC123DEVID',
    keychain: '/tmp/signing.keychain',
    optionsForFile: () => ({
      entitlements: 'build/entitlements.mac.plist',
      hardenedRuntime: true,
      additionalArguments: ['--preserve-metadata=entitlements'],
    }),
  });
  assert.equal(devArgs.includes('--deep'), false);
  assert.ok(devArgs.includes('--sign'));
  assert.ok(devArgs.includes('ABC123DEVID'));
  assert.ok(devArgs.includes('--keychain'));
  assert.ok(devArgs.includes('/tmp/signing.keychain'));
  assert.ok(devArgs.includes('--timestamp'));
  assert.ok(devArgs.includes('--options'));
  assert.ok(devArgs.includes('runtime'));
  assert.ok(devArgs.includes('--entitlements'));
  assert.equal(devArgs[devArgs.length - 1], '/tmp/AvaNevis.app');

  const adhocArgs = buildOuterBundleResealArgs({
    app: '/tmp/AvaNevis.app',
    identity: '-',
    optionsForFile: () => ({
      entitlements: 'build/entitlements.mac.plist',
      hardenedRuntime: true,
    }),
  });
  assert.equal(adhocArgs.includes('--deep'), false);
  assert.equal(adhocArgs.some((arg) => arg.startsWith('--timestamp')), false);

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-macsign-'));
  try {
    const appPath = path.join(tempDir, 'AvaNevis.app');
    const binDir = path.join(appPath, 'Contents', 'Resources', 'bin');
    const cliPath = path.join(binDir, getSpeakrsCliBinaryName('darwin'));
    const wavPath = path.join(binDir, SPEAKRS_VALIDATE_WAV_NAME);

    writeMinimalArm64MachO(cliPath, Buffer.from('raw-cargo-build'));
    fs.chmodSync(cliPath, 0o755);
    fs.writeFileSync(wavPath, Buffer.from('RIFF-fixture'));
    writeSpeakrsPackagedIntegrityManifest(binDir, 'darwin');

    writeMinimalArm64MachO(cliPath, Buffer.from('codesign-lc-signature-blob'));
    const refreshed = refreshMacOSSpeakrsIntegrity(appPath);
    const manifest = JSON.parse(fs.readFileSync(refreshed.manifestPath, 'utf8'));
    assert.equal(manifest.platforms['darwin-arm64'].cli.sha256, sha256File(cliPath));
    assert.equal(
      inspectPackagedSpeakrsLayout({ platform: 'darwin', resourcesPath: refreshed.resourcesPath }).ok,
      true,
    );
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('mac-sign skips only data files in a Resources folder, never code', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mac-sign-data-'));
  try {
    // A folder named Resources above the app must not count.
    const app = path.join(root, 'Resources', 'AvaNevis.app');
    const file = (relative, code) => {
      const filePath = path.join(app, 'Contents', relative);
      if (code) writeMinimalArm64MachO(filePath, Buffer.alloc(32));
      else writeFiles(app, [`Contents/${relative}`]);
      return filePath;
    };
    const skipped = (filePath) => isSealedDataFile(app, filePath);
    assert.equal(skipped(file('Resources/python/lib/a.pyc')), true);
    assert.equal(skipped(file('Frameworks/Electron Framework.framework/Versions/A/Resources/en.pak')), true);
    assert.equal(skipped(file('Resources/python/lib/a.so', true)), false);
    assert.equal(skipped(file('Resources/bin/without-extension', true)), false);
    assert.equal(skipped(file('Resources/python/lib/code-with-a-data-name.pyc', true)), false);
    // macOS wants a signature on everything in these folders.
    assert.equal(skipped(file('MacOS/data.bin')), false);
    assert.equal(skipped(file('Frameworks/data.bin')), false);
    assert.equal(skipped(app), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('the macOS signing step gives codesign the code and no data files', { skip: process.platform !== 'darwin' && 'macOS only' }, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mac-sign-run-'));
  const searchPath = process.env.PATH;
  try {
    const app = path.join(root, 'AvaNevis.app');
    const names = ['a.so', 'b.pyc', 'c.kext'];
    writeMinimalArm64MachO(path.join(app, 'Contents', 'Resources', 'a.so'), Buffer.alloc(32));
    writeMinimalArm64MachO(path.join(app, 'Contents', 'Resources', 'c.kext'), Buffer.alloc(32));
    fs.writeFileSync(path.join(app, 'Contents', 'Resources', 'b.pyc'), Buffer.alloc(64));
    const log = path.join(root, 'signed.txt');
    fs.mkdirSync(path.join(root, 'bin'));
    fs.writeFileSync(path.join(root, 'bin', 'codesign'), `#!/bin/bash\n[ "$1" != --sign ] || echo "\${@: -1}" >> '${log}'\n`, { mode: 0o755 });
    process.env.PATH = `${path.join(root, 'bin')}:${searchPath}`;
    // The app has no Speakrs, so the step stops after the first signing round.
    await assert.rejects(signMacApp({
      app,
      identity: '-',
      identityValidation: false,
      platform: 'darwin',
      preAutoEntitlements: false,
      ignore: (filePath) => filePath.endsWith('.kext'),
      optionsForFile: () => ({}),
    }));
    const signed = fs.readFileSync(log, 'utf8').trim().split('\n').map((filePath) => path.basename(filePath));
    assert.deepEqual(signed.filter((name) => names.includes(name)), ['a.so']);
    assert.equal(signed.at(-1), 'AvaNevis.app');
  } finally {
    process.env.PATH = searchPath;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

/** An app of 9 code files in Resources and some nested code, and a stand-in for codesign that writes down what it does. */
function macSigningStage(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mac-sign-order-')));
  const searchPath = process.env.PATH;
  t.after(() => {
    process.env.PATH = searchPath;
    fs.rmSync(root, { recursive: true, force: true });
  });
  // The pauses between two tries.
  t.mock.method(globalThis, 'setTimeout', (callback) => setImmediate(callback));
  const app = path.join(root, 'AvaNevis.app');
  const independent = Array.from({ length: 9 }, (_, index) => `Contents/Resources/python/lib/m${index}.so`);
  const nested = [
    'Contents/MacOS/AvaNevis',
    'Contents/Frameworks/Helper.app/Contents/MacOS/Helper',
    'Contents/Frameworks/Squirrel.framework/Versions/A/Resources/ShipIt',
    'Contents/Resources/Inner.framework/Inner',
    'Contents/Resources/Plug.bundle/Contents/MacOS/Plug',
  ];
  for (const name of [...independent, ...nested]) writeMinimalArm64MachO(path.join(app, name), Buffer.alloc(32));
  fs.symlinkSync('m0.so', path.join(app, 'Contents/Resources/python/lib/link.so'));
  fs.symlinkSync('python/lib', path.join(app, 'Contents/Resources/again'));
  const log = path.join(root, 'log.txt');
  const failures = path.join(root, 'failures');
  fs.mkdirSync(failures);
  fs.mkdirSync(path.join(root, 'bin'));
  fs.writeFileSync(path.join(root, 'bin', 'codesign'), `#!/bin/bash
[ "$1" = --sign ] || exit 0
name="$(basename "\${@: -1}")"
echo "start|$*" >> '${log}'
sleep 0.05
left="$(cat '${failures}/'"$name" 2>/dev/null || echo 0)"
if [ "$left" -gt 0 ]; then
  echo $((left - 1)) > '${failures}/'"$name"
  echo "fail|$*" >> '${log}'
  echo 'The timestamp service is not available.' >&2
  exit 1
fi
echo "end|$*" >> '${log}'
`, { mode: 0o755 });
  process.env.PATH = `${path.join(root, 'bin')}:${searchPath}`;
  const options = {
    app,
    identity: 'CERTIFICATE',
    identityValidation: false,
    keychain: '/keychain',
    platform: 'darwin',
    ignore: (filePath) => filePath.endsWith('.kext'),
    binaries: [path.join(app, independent[3])],
    optionsForFile: (filePath) => ({
      entitlements: filePath === app ? '/outer.plist' : `/${path.basename(filePath)}.plist`,
      hardenedRuntime: true,
      timestamp: undefined,
      requirements: undefined,
      additionalArguments: ['--extra'],
    }),
    preAutoEntitlements: false,
  };
  return {
    app,
    independent: independent.map((name) => path.join(app, name)),
    options,
    failTimes: (name, times) => fs.writeFileSync(path.join(failures, name), String(times)),
    takeEvents: () => {
      const events = fs.readFileSync(log, 'utf8').trim().split('\n').map((line) => {
        const [kind, args] = line.split('|');
        return { kind, args, file: args.slice(args.indexOf(app)) };
      });
      fs.rmSync(log);
      return events;
    },
  };
}

const macOnly = { skip: process.platform !== 'darwin' && 'macOS only' };

test('independent code is signed several at once, before everything else and with the arguments of @electron/osx-sign', macOnly, async (t) => {
  const { app, independent, options, takeEvents } = macSigningStage(t);
  const { signAsync } = require('@electron/osx-sign');
  await signAsync({ ...options, ignore: (filePath) => options.ignore(filePath) || isSealedDataFile(app, filePath) });
  const inTurn = takeEvents();
  // The app has no Speakrs, so the step stops after the first signing round.
  await assert.rejects(signMacApp(options), /speakrs/i);
  const atOnce = takeEvents();

  const lastArguments = (events) => Object.fromEntries(events.filter(({ kind }) => kind === 'end').map(({ file, args }) => [file, args]));
  assert.deepEqual(lastArguments(atOnce), lastArguments(inTurn));

  let running = 0;
  let most = 0;
  let mostAfter = 0;
  const lastIndependent = atOnce.findLastIndex(({ kind, file }) => kind === 'end' && independent.includes(file));
  const firstOther = atOnce.findIndex(({ file }) => !independent.includes(file));
  atOnce.forEach(({ kind }, index) => {
    running += kind === 'start' ? 1 : -1;
    if (index < firstOther) most = Math.max(most, running);
    else mostAfter = Math.max(mostAfter, running);
  });
  assert.ok(most > 1 && most <= 6, `${most} at once`);
  assert.equal(mostAfter, 1, 'nested code and bundles are signed one by one');
  // The two links to these files come later, one by one, as before.
  const direct = atOnce.slice(0, firstOther).filter(({ kind }) => kind === 'end').map(({ file }) => file);
  assert.deepEqual(direct.toSorted(), independent.toSorted());
  assert.ok(lastIndependent < firstOther);
  assert.equal(atOnce.at(-1).file, app);
});

test('a busy timestamp service gets another try, and code that stays unsigned stops the build', macOnly, async (t) => {
  const { app, independent, options, failTimes, takeEvents } = macSigningStage(t);
  t.mock.method(console, 'warn', () => {});
  failTimes('m1.so', 2);
  await assert.rejects(signMacApp(options), /speakrs/i);
  const recovered = takeEvents();
  const kinds = (events, name) => events.filter(({ file }) => path.basename(file) === name && !file.includes('/again/')).map(({ kind }) => kind);
  assert.deepEqual(kinds(recovered, 'm1.so'), ['start', 'fail', 'start', 'fail', 'start', 'end']);
  assert.equal(recovered.at(-1).file, app);

  failTimes('m1.so', 100);
  await assert.rejects(signMacApp(options), /timestamp service is not available/);
  const stopped = takeEvents();
  assert.equal(stopped.filter(({ kind }) => kind === 'fail').length, 3);
  // Nothing goes on after the failure, and nothing is still running.
  assert.ok(stopped.every(({ file }) => independent.includes(file)));
  assert.equal(stopped.filter(({ kind }) => kind === 'start').length, stopped.filter(({ kind }) => kind !== 'start').length);
});

test('evaluateWindowsSigningConfig handles unsigned local, strict release, PFX, Azure, partial, and ambiguous configs', () => {
  const unsigned = evaluateWindowsSigningConfig({ env: {} });
  assert.equal(unsigned.ok, true);
  assert.equal(unsigned.mode, 'unsigned');
  assert.deepEqual(unsigned.builderArgs, []);

  const strictUnsigned = evaluateWindowsSigningConfig({
    env: { AVANEVIS_REQUIRE_SIGNED_RELEASE: '1' },
  });
  assert.equal(strictUnsigned.ok, false);
  assert.match(strictUnsigned.reason, /AVANEVIS_REQUIRE_SIGNED_RELEASE=1/);

  const pfx = evaluateWindowsSigningConfig({
    env: {
      AVANEVIS_REQUIRE_SIGNED_RELEASE: '1',
      WIN_CSC_LINK: 'base64-pfx',
      WIN_CSC_KEY_PASSWORD: 'secret',
    },
  });
  assert.equal(pfx.ok, true);
  assert.equal(pfx.mode, 'pfx');
  assert.deepEqual(pfx.builderArgs, ['-c.forceCodeSigning=true']);

  const azure = evaluateWindowsSigningConfig({
    env: {
      AVANEVIS_REQUIRE_SIGNED_RELEASE: '1',
      WINDOWS_AZURE_ENDPOINT: 'https://eus.codesigning.azure.net/',
      WINDOWS_AZURE_CODE_SIGNING_ACCOUNT: 'avanevis-signing',
      WINDOWS_AZURE_CERT_PROFILE: 'avanevis-public',
      WINDOWS_AZURE_PUBLISHER_NAME: 'CN=AvaNevis',
      AZURE_TENANT_ID: 'tenant-id',
      AZURE_CLIENT_ID: 'client-id',
      AZURE_CLIENT_SECRET: 'client-secret',
    },
  });
  assert.equal(azure.ok, true);
  assert.equal(azure.mode, 'azure-trusted-signing');
  assert.ok(azure.builderArgs.includes('-c.forceCodeSigning=true'));
  assert.ok(azure.builderArgs.includes('-c.win.azureSignOptions.endpoint=https://eus.codesigning.azure.net/'));
  assert.ok(azure.builderArgs.includes('-c.win.azureSignOptions.codeSigningAccountName=avanevis-signing'));
  assert.ok(azure.builderArgs.includes('-c.win.azureSignOptions.certificateProfileName=avanevis-public'));
  assert.ok(azure.builderArgs.includes('-c.win.azureSignOptions.publisherName=CN=AvaNevis'));

  const strictAzureMissingPublisher = evaluateWindowsSigningConfig({
    env: {
      AVANEVIS_REQUIRE_SIGNED_RELEASE: '1',
      WINDOWS_AZURE_ENDPOINT: 'https://eus.codesigning.azure.net/',
      WINDOWS_AZURE_CODE_SIGNING_ACCOUNT: 'avanevis-signing',
      WINDOWS_AZURE_CERT_PROFILE: 'avanevis-public',
      AZURE_TENANT_ID: 'tenant-id',
      AZURE_CLIENT_ID: 'client-id',
      AZURE_CLIENT_SECRET: 'client-secret',
    },
  });
  assert.equal(strictAzureMissingPublisher.ok, false);
  assert.equal(strictAzureMissingPublisher.mode, 'missing-azure-publisher');
  assert.match(strictAzureMissingPublisher.reason, /WINDOWS_AZURE_PUBLISHER_NAME/);

  const partialAzure = evaluateWindowsSigningConfig({
    env: { WINDOWS_AZURE_ENDPOINT: 'https://eus.codesigning.azure.net/' },
  });
  assert.equal(partialAzure.ok, false);
  assert.match(partialAzure.reason, /Partial Azure Trusted Signing/);

  const ambiguous = evaluateWindowsSigningConfig({
    env: {
      WIN_CSC_LINK: 'base64-pfx',
      WINDOWS_AZURE_ENDPOINT: 'https://eus.codesigning.azure.net/',
      WINDOWS_AZURE_CODE_SIGNING_ACCOUNT: 'avanevis-signing',
      WINDOWS_AZURE_CERT_PROFILE: 'avanevis-public',
      AZURE_TENANT_ID: 'tenant-id',
      AZURE_CLIENT_ID: 'client-id',
      AZURE_CLIENT_SECRET: 'client-secret',
    },
  });
  assert.equal(ambiguous.ok, false);
  assert.match(ambiguous.reason, /only one Windows signing provider/i);
});

test('evaluateMacSigningIdentity managed override supports ad-hoc dev, Developer ID + notarization, and strict enforcement', () => {
  const localAdhoc = evaluateMacSigningIdentity({
    identity: AD_HOC_IDENTITY,
    env: {},
    allowManagedOverride: true,
  });
  assert.equal(localAdhoc.ok, true);
  assert.equal(localAdhoc.mode, 'ad-hoc');
  assert.deepEqual(localAdhoc.builderArgs, []);

  const strictUnsigned = evaluateMacSigningIdentity({
    identity: AD_HOC_IDENTITY,
    env: { AVANEVIS_REQUIRE_SIGNED_RELEASE: '1' },
    allowManagedOverride: true,
  });
  assert.equal(strictUnsigned.ok, false);

  const strictForcedAdhoc = evaluateMacSigningIdentity({
    identity: AD_HOC_IDENTITY,
    env: {
      AVANEVIS_REQUIRE_SIGNED_RELEASE: '1',
      AVANEVIS_ALLOW_ADHOC_MAC_SIGNING: '1',
    },
    allowManagedOverride: true,
  });
  assert.equal(strictForcedAdhoc.ok, false);

  const strictMissingNotarize = evaluateMacSigningIdentity({
    identity: AD_HOC_IDENTITY,
    env: {
      AVANEVIS_REQUIRE_SIGNED_RELEASE: '1',
      CSC_LINK: 'base64-p12',
      CSC_KEY_PASSWORD: 'secret',
    },
    allowManagedOverride: true,
  });
  assert.equal(strictMissingNotarize.ok, false);
  assert.equal(strictMissingNotarize.mode, 'missing-notarize');

  const signedWithAppleId = evaluateMacSigningIdentity({
    identity: AD_HOC_IDENTITY,
    env: {
      AVANEVIS_REQUIRE_SIGNED_RELEASE: '1',
      CSC_LINK: 'base64-p12',
      CSC_KEY_PASSWORD: 'secret',
      APPLE_KEYCHAIN_PROFILE: 'notary-profile',
    },
    allowManagedOverride: true,
  });
  assert.equal(signedWithAppleId.ok, true);
  assert.equal(signedWithAppleId.mode, 'developer-id-notarize');
  assert.deepEqual(signedWithAppleId.builderArgs, [
    '-c.forceCodeSigning=true',
    '-c.mac.identity=',
    '-c.mac.notarize=false',
  ], 'Apple gets the DMG, not the app');

  const signedWithNameAndApiKey = evaluateMacSigningIdentity({
    identity: AD_HOC_IDENTITY,
    env: {
      AVANEVIS_REQUIRE_SIGNED_RELEASE: '1',
      CSC_NAME: 'Developer ID Application: AvaNevis (TEAM123456)',
      APPLE_API_KEY: '/tmp/AuthKey.p8',
      APPLE_API_KEY_ID: 'KEY123',
      APPLE_API_ISSUER: 'ISSUER-UUID',
    },
    allowManagedOverride: true,
  });
  assert.equal(signedWithNameAndApiKey.ok, true);
  assert.ok(
    signedWithNameAndApiKey.builderArgs.includes(
      '-c.mac.identity=Developer ID Application: AvaNevis (TEAM123456)',
    ),
  );

  const partialNotary = evaluateMacSigningIdentity({
    identity: AD_HOC_IDENTITY,
    env: {
      CSC_LINK: 'base64-p12',
      APPLE_ID: 'dev@example.com',
    },
    allowManagedOverride: true,
  });
  assert.equal(partialNotary.ok, false);
  assert.equal(partialNotary.mode, 'partial-notarize');
});

test('a half-set signing configuration stops the build, and all or nothing goes on', () => {
  const windows = (env) => {
    const { ok, mode } = evaluateWindowsSigningConfig({ env });
    return { ok, mode };
  };
  const login = { AZURE_TENANT_ID: 'tenant', AZURE_CLIENT_ID: 'client', AZURE_CLIENT_SECRET: 'secret' };
  const account = {
    WINDOWS_AZURE_ENDPOINT: 'https://example.invalid',
    WINDOWS_AZURE_CODE_SIGNING_ACCOUNT: 'account',
    WINDOWS_AZURE_CERT_PROFILE: 'profile',
  };
  // The release workflow hands over empty texts for secrets that are not set.
  const none = { WIN_CSC_LINK: '', WIN_CSC_KEY_PASSWORD: '', WINDOWS_AZURE_ENDPOINT: '', AZURE_TENANT_ID: '' };
  assert.deepEqual(windows(none), { ok: true, mode: 'unsigned' });
  assert.deepEqual(windows({ WIN_CSC_LINK: 'cert', WIN_CSC_KEY_PASSWORD: 'secret' }), { ok: true, mode: 'pfx' });
  assert.deepEqual(windows({ ...login, ...account }), { ok: true, mode: 'azure-trusted-signing' });
  assert.deepEqual(windows({ ...none, WIN_CSC_KEY_PASSWORD: 'secret' }), { ok: false, mode: 'partial' });
  assert.deepEqual(windows(login), { ok: false, mode: 'partial' });
  assert.deepEqual(windows(account), { ok: false, mode: 'invalid-azure' });

  const mac = (env) => {
    const { ok, mode } = evaluateMacSigningIdentity({ identity: '-', env, allowManagedOverride: true });
    return { ok, mode };
  };
  const tag = { GITHUB_REF: 'refs/tags/v1.2.3' };
  const certificate = { CSC_LINK: 'cert', CSC_KEY_PASSWORD: 'secret', APPLE_TEAM_ID: 'TEAM' };
  const notary = { APPLE_API_KEY: '/tmp/key.p8', APPLE_API_KEY_ID: 'id', APPLE_API_ISSUER: 'issuer' };
  for (const ref of [tag, { GITHUB_REF: 'refs/heads/release/1.2' }, {}]) {
    assert.deepEqual(mac({ ...ref, ...certificate, ...notary }), { ok: true, mode: 'developer-id-notarize' });
    assert.deepEqual(mac({ ...ref, CSC_LINK: '', APPLE_API_KEY_ID: '' }), { ok: true, mode: 'ad-hoc' });
    assert.deepEqual(mac({ ...ref, ...notary }), { ok: false, mode: 'missing-cert' });
  }
  assert.deepEqual(mac({ ...tag, ...certificate }), { ok: false, mode: 'missing-notarize' });
  assert.deepEqual(mac(certificate), { ok: true, mode: 'developer-id' }, 'a build on a computer may stop at the signature');
});

test('package.json, release workflow, and platform verifiers wire signing and notarization gates cleanly', () => {
  assert.equal(packageJson.build.afterPack, 'build/after-pack.js');
  assert.equal(packageJson.build.mac.sign, 'build/mac-sign.js');
  assert.deepEqual(packageJson.build.win.signtoolOptions.signingHashAlgorithms, ['sha256']);
  assert.match(packageJson.build.win.signtoolOptions.rfc3161TimeStampServer, /^https?:\/\//);
  assert.match(packageJson.scripts.build, /check-win-signing-config\.js/);
  assert.match(packageJson.scripts['build:mac'], /check-mac-signing-identity\.js/);

  assert.match(RELEASE_WORKFLOW, /require_signed_release:/);
  assert.match(RELEASE_WORKFLOW, /AVANEVIS_REQUIRE_SIGNED_RELEASE:/);
  assert.match(RELEASE_WORKFLOW, /vars\.REQUIRE_SIGNED_RELEASE/);
  assert.equal(
    /AVANEVIS_REQUIRE_SIGNED_RELEASE:\s*\$\{\{\s*\(startsWith\(github\.ref,\s*'refs\/tags\/'\)\s*\|\|/.test(RELEASE_WORKFLOW),
    false,
    'tag releases should keep strict signing opt-in via vars.REQUIRE_SIGNED_RELEASE',
  );
  assert.match(RELEASE_WORKFLOW, /bash scripts\/notarize-macos-dmg\.sh/);
  assert.match(RELEASE_WORKFLOW, /API_KEY_CONTENT: \${{ secrets\.APPLE_API_KEY }}/);
  assert.match(RELEASE_WORKFLOW, /umask 077/);
  assert.match(RELEASE_WORKFLOW, /APPLE_API_KEY=\$key_path/);
  assert.match(RELEASE_WORKFLOW, /if: always\(\) && matrix\.os == 'macOS'/);
  assert.match(RELEASE_WORKFLOW, /rm -f "\$RUNNER_TEMP\/avanevis-notary-key\.p8"/);
  assert.equal((RELEASE_WORKFLOW.match(/APPLE_KEYCHAIN_PROFILE: \${{ vars\.APPLE_KEYCHAIN_PROFILE }}/g) || []).length, 4);
  assert.match(RELEASE_WORKFLOW, /bash scripts\/verify-macos-installer\.sh/);
  assert.match(RELEASE_WORKFLOW, /verify-windows-installer\.ps1 -SignaturesOnly/);

  assert.match(WIN_VERIFY_SCRIPT, /Get-AuthenticodeSignature/);
  assert.match(WIN_VERIFY_SCRIPT, /TimeStamperCertificate/);
  assert.match(WIN_VERIFY_SCRIPT, /SignaturesOnly/);

  assert.match(MAC_APP_VERIFY_SCRIPT, /Authority=Developer ID Application:/);
  assert.match(MAC_APP_VERIFY_SCRIPT, /xcrun stapler validate "\$APP_PATH"/);
  assert.match(MAC_APP_VERIFY_SCRIPT, /spctl --assess --type execute/);

  assert.match(MAC_DMG_VERIFY_SCRIPT, /Authority=Developer ID Application:/);
  assert.match(MAC_DMG_VERIFY_SCRIPT, /xcrun stapler validate "\$dmg"/);
  assert.match(MAC_DMG_VERIFY_SCRIPT, /spctl --assess --type open/);
});


test('notarization selects complete credentials and strips raw Apple passwords from builder', () => {
  const env = { APPLE_ID: 'dev@example.com', APPLE_APP_SPECIFIC_PASSWORD: 'secret',
    APPLE_TEAM_ID: 'TEAM', APPLE_API_KEY: '/tmp/key.p8', APPLE_API_KEY_ID: 'KEY',
    APPLE_API_ISSUER: 'ISSUER', APPLE_KEYCHAIN_PROFILE: 'profile' };
  assert.equal(evaluateNotarizationCredentials(env).mode, 'api');
  const builderEnv = notarizationEnvironment(env);
  assert.equal(builderEnv.APPLE_ID, undefined);
  assert.equal(builderEnv.APPLE_APP_SPECIFIC_PASSWORD, undefined);
  assert.equal(builderEnv.APPLE_KEYCHAIN_PROFILE, undefined);
  assert.equal(builderEnv.APPLE_API_KEY, '/tmp/key.p8');
  assert.equal(evaluateNotarizationCredentials({ APPLE_ID: 'dev', APPLE_APP_SPECIFIC_PASSWORD: 'secret', APPLE_TEAM_ID: 'TEAM' }).ok, false);
  const profileEnv = notarizationEnvironment({ APPLE_KEYCHAIN_PROFILE: 'profile', APPLE_API_KEY: 'partial' });
  assert.equal(profileEnv.APPLE_API_KEY, undefined);
  assert.equal(profileEnv.APPLE_KEYCHAIN_PROFILE, 'profile');
});

test('signing environment helpers strip empty-string GitHub Actions secrets while preserving non-empty values', () => {
  const macStripped = notarizationEnvironment({
    CSC_LINK: '',
    CSC_KEY_PASSWORD: '   ',
    CSC_NAME: '',
    APPLE_TEAM_ID: '',
    APPLE_KEYCHAIN_PROFILE: '  ',
    OTHER_VAR: '',
  });
  for (const key of ['CSC_LINK', 'CSC_KEY_PASSWORD', 'CSC_NAME', 'APPLE_TEAM_ID', 'APPLE_KEYCHAIN_PROFILE']) {
    assert.equal(key in macStripped, false, `expected ${key} to be deleted`);
  }
  assert.equal(macStripped.OTHER_VAR, '');

  const macPreserved = notarizationEnvironment({
    CSC_LINK: 'base64-p12',
    CSC_KEY_PASSWORD: 'secret',
    APPLE_API_KEY: '/tmp/key.p8',
    APPLE_API_KEY_ID: 'KEY',
    APPLE_API_ISSUER: 'ISSUER',
  });
  assert.equal(macPreserved.CSC_LINK, 'base64-p12');
  assert.equal(macPreserved.CSC_KEY_PASSWORD, 'secret');
  assert.equal(macPreserved.APPLE_API_KEY, '/tmp/key.p8');

  const winStripped = windowsSigningEnvironment({
    WIN_CSC_LINK: '',
    WIN_CSC_KEY_PASSWORD: '  ',
    CSC_LINK: '',
    WINDOWS_AZURE_ENDPOINT: '',
    AZURE_CLIENT_SECRET: ' ',
    OTHER_VAR: '',
  });
  for (const key of ['WIN_CSC_LINK', 'WIN_CSC_KEY_PASSWORD', 'CSC_LINK', 'WINDOWS_AZURE_ENDPOINT', 'AZURE_CLIENT_SECRET']) {
    assert.equal(key in winStripped, false, `expected ${key} to be deleted`);
  }
  assert.equal(winStripped.OTHER_VAR, '');

  const winPreserved = windowsSigningEnvironment({
    WIN_CSC_LINK: 'base64-pfx',
    WIN_CSC_KEY_PASSWORD: 'secret',
  });
  assert.equal(winPreserved.WIN_CSC_LINK, 'base64-pfx');
  assert.equal(winPreserved.WIN_CSC_KEY_PASSWORD, 'secret');
});

test('notarize-macos-dmg.sh submits without fragile --wait, polls notarytool info with retries', () => {
  const notarizeScript = fs.readFileSync(path.join(ROOT, 'scripts', 'notarize-macos-dmg.sh'), 'utf8');
  assert.match(notarizeScript, /xcrun notarytool submit "\$target_dmg" "\$\{AUTH_ARGS\[@\]\}" --output-format json/);
  assert.doesNotMatch(notarizeScript, /xcrun notarytool submit[^\n]*--wait/);
  assert.match(notarizeScript, /xcrun notarytool info "\$submission_id" "\$\{AUTH_ARGS\[@\]\}" --output-format json/);
  assert.match(notarizeScript, /xcrun notarytool log "\$submission_id" "\$\{AUTH_ARGS\[@\]\}"/);
});
