const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const {
  ELF_CLASS_32,
  ELF_MACHINE_X86_64,
  MACHO_CPU_TYPE_ARM64,
  SPEAKRS_PACKAGED_CLI_MISSING_MESSAGE,
  SPEAKRS_VALIDATE_WAV_NAME,
  WINDOWS_PE_MACHINE_AMD64,
  getPackagedSpeakrsIntegrityError,
  inspectPackagedSpeakrsLayout,
  inspectSpeakrsCliFile,
  inspectSpeakrsValidateWavFile,
  isLinuxX64ElfExecutableFileOutput,
} = require('../../src/ai-addon/speakrs-cli-integrity');
const {
  checkAiAddonSetupStatus,
  getPackagedSpeakrsCliPreflightError,
} = require('../../src/ai-addon/manifest-store');
const {
  AI_MODEL_CATALOG,
  SPEAKRS_DIARIZATION_MODEL_ID,
} = require('../../src/ai-addon-state');
const { writeSpeakrsLinuxElfFixture } = require('./speakrs-linux-elf-fixture');

const TEST_INSTALL_ID = 'a'.repeat(32);

function createStatusCatalog() {
  const bytes = Buffer.from('model');
  const sha256 = require('node:crypto').createHash('sha256').update(bytes).digest('hex');
  const file = { path: 'model.bin', fileName: 'model.bin', sha256, sizeBytes: bytes.length };
  return {
    version: 1,
    diarization: {
      defaultModelId: SPEAKRS_DIARIZATION_MODEL_ID,
      dependencyArtifacts: AI_MODEL_CATALOG.diarization.dependencyArtifacts,
      models: [{
        id: SPEAKRS_DIARIZATION_MODEL_ID,
        engine: 'speakrs',
        runtime: { type: 'native-cli', executableName: 'speakrs-cli', modeByPlatform: { 'darwin-arm64': 'coreml' } },
        packRevision: 'test-revision',
        packArtifacts: {
          'darwin-arm64': [{
            id: 'test-pack',
            kind: 'model-pack',
            transport: 'files',
            sizeBytes: bytes.length,
            requiredFiles: [file],
            files: [{ ...file, downloadUrl: 'https://huggingface.co/example/models/resolve/pinned/model.bin' }],
          }],
        },
      }],
    },
    summary: AI_MODEL_CATALOG.summary,
  };
}

function writeReadySpeakrsStatusState(userDataDir, catalog) {
  const modelPath = path.join(userDataDir, 'ai-addons', 'models', 'diarization', 'speakrs', 'test-revision', TEST_INSTALL_ID, 'model.bin');
  fs.mkdirSync(path.dirname(modelPath), { recursive: true });
  fs.writeFileSync(modelPath, 'model');
  const manifestPath = path.join(userDataDir, 'ai-addons', 'manifest.json');
  fs.mkdirSync(path.dirname(manifestPath), { recursive: true });
  fs.writeFileSync(manifestPath, JSON.stringify({
    manifestVersion: 1,
    features: {
      diarization: {
        engine: 'speakrs', status: 'ready', modelId: SPEAKRS_DIARIZATION_MODEL_ID, speakrsInstallId: TEST_INSTALL_ID,
      },
      summary: { status: 'notConfigured', modelId: catalog.summary.defaultModelId },
    },
  }));
}

const WINDOWS_PE_MACHINE_I386 = 0x14c;
const MACHO_CPU_TYPE_X86_64 = 0x01000007;
const MACHO_FAT_MAGIC = 0xcafebabe;
const ELF_MACHINE_AARCH64 = 183;
const ELF_MACHINE_I386 = 3;

function writeMinimalPe(filePath, machine) {
  const buf = Buffer.alloc(0x48, 0);
  buf.write('MZ', 0, 'ascii');
  buf.writeUInt32LE(0x40, 0x3c);
  buf.write('PE\0\0', 0x40, 'ascii');
  buf.writeUInt16LE(machine, 0x44);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, buf);
}

function writeMinimalMachO(filePath, cpuType) {
  const buf = Buffer.alloc(16, 0);
  buf.writeUInt32LE(0xfeedfacf, 0);
  buf.writeUInt32LE(cpuType, 4);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, buf);
}

function writeMinimalElf(filePath, { eiClass = 2, machine = ELF_MACHINE_X86_64, kind = 'pie-executable' } = {}) {
  if (eiClass === ELF_CLASS_32) {
    writeSpeakrsLinuxElfFixture(filePath, { eiClass: ELF_CLASS_32, machine });
    return;
  }
  writeSpeakrsLinuxElfFixture(filePath, { kind, machine });
}

function writeCanonicalFixture(filePath, contents = Buffer.from('RIFF-fixture')) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, contents);
}

function writePackagedIntegrityManifest(resourcesPath, platform) {
  const binDir = path.join(resourcesPath, 'bin');
  const cliName = platform === 'win32' ? 'speakrs-cli.exe' : 'speakrs-cli';
  const cliPath = path.join(binDir, cliName);
  const wavPath = path.join(binDir, SPEAKRS_VALIDATE_WAV_NAME);
  const pin = (filePath) => {
    const contents = fs.readFileSync(filePath);
    return {
      sizeBytes: contents.length,
      sha256: crypto.createHash('sha256').update(contents).digest('hex'),
    };
  };
  const platformKey = platform === 'darwin' ? 'darwin-arm64' : `${platform}-x64`;
  fs.writeFileSync(path.join(binDir, 'speakrs-integrity.json'), JSON.stringify({
    version: 1,
    platforms: {
      [platformKey]: { cli: pin(cliPath), validationWav: pin(wavPath) },
    },
  }));
}

function createDarwinFs({ nonExecutablePaths = new Set(), nonFilePaths = new Set() } = {}) {
  return new Proxy(fs, {
    get(target, property) {
      if (property === 'statSync') {
        return (filePath) => {
          const stats = target.statSync(filePath);
          return {
            isFile: () => !nonFilePaths.has(filePath) && stats.isFile(),
            isDirectory: () => stats.isDirectory(),
            size: stats.size,
            mtimeMs: stats.mtimeMs,
            mode: nonExecutablePaths.has(filePath) ? 0o644 : 0o755,
          };
        };
      }
      const value = target[property];
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

function makeLayout(root, {
  platform = 'win32',
  cli,
  fixture = 'present',
} = {}) {
  const resourcesPath = path.join(root, 'Resources');
  const binDir = path.join(resourcesPath, 'bin');
  fs.mkdirSync(binDir, { recursive: true });
  const cliName = platform === 'win32' ? 'speakrs-cli.exe' : 'speakrs-cli';
  const cliPath = path.join(binDir, cliName);
  const wavPath = path.join(binDir, SPEAKRS_VALIDATE_WAV_NAME);

  if (cli === 'valid-win32') {
    writeMinimalPe(cliPath, WINDOWS_PE_MACHINE_AMD64);
  } else if (cli === 'valid-darwin') {
    writeMinimalMachO(cliPath, MACHO_CPU_TYPE_ARM64);
  } else if (cli === 'valid-linux') {
    writeMinimalElf(cliPath);
  } else if (cli === 'empty') {
    fs.writeFileSync(cliPath, Buffer.alloc(0));
  } else if (cli === 'directory') {
    fs.mkdirSync(cliPath, { recursive: true });
  } else if (cli === 'i386') {
    writeMinimalPe(cliPath, WINDOWS_PE_MACHINE_I386);
  } else if (cli === 'x86_64-macho') {
    writeMinimalMachO(cliPath, MACHO_CPU_TYPE_X86_64);
  } else if (cli === 'malformed') {
    fs.writeFileSync(cliPath, Buffer.from('MZ-not-a-pe'));
  } else if (cli === 'fat-macho') {
    const buf = Buffer.alloc(16, 0);
    buf.writeUInt32LE(MACHO_FAT_MAGIC, 0);
    fs.writeFileSync(cliPath, buf);
  } else if (cli === 'python-wrapper') {
    fs.writeFileSync(path.join(binDir, 'speakrs-cli.py'), 'print("nope")\n');
  } else if (cli === 'wrong-basename') {
    writeMinimalPe(path.join(binDir, 'speakrs.exe'), WINDOWS_PE_MACHINE_AMD64);
  }

  if (fixture === 'present') {
    writeCanonicalFixture(wavPath);
  } else if (fixture === 'empty') {
    fs.writeFileSync(wavPath, Buffer.alloc(0));
  } else if (fixture === 'directory') {
    fs.mkdirSync(wavPath, { recursive: true });
  }

  if (fs.existsSync(cliPath) && fs.existsSync(wavPath)
    && fs.statSync(cliPath).isFile() && fs.statSync(wavPath).isFile()) {
    writePackagedIntegrityManifest(resourcesPath, platform);
  }

  return { resourcesPath, cliPath, wavPath };
}

test('inspectSpeakrsCliFile rejects missing, empty, directory, and wrong names', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'speakrs-cli-inspect-'));
  try {
    const missing = inspectSpeakrsCliFile(path.join(root, 'speakrs-cli.exe'), { platform: 'win32' });
    assert.equal(missing.ok, false);
    assert.equal(missing.reason, 'missing');

    const { cliPath: emptyPath } = makeLayout(path.join(root, 'empty'), { cli: 'empty', fixture: 'absent' });
    assert.equal(inspectSpeakrsCliFile(emptyPath, { platform: 'win32' }).reason, 'empty');

    const { cliPath: dirPath } = makeLayout(path.join(root, 'dir'), { cli: 'directory', fixture: 'absent' });
    assert.equal(inspectSpeakrsCliFile(dirPath, { platform: 'win32' }).reason, 'directory');

    const pyPath = path.join(root, 'speakrs-cli.py');
    fs.writeFileSync(pyPath, 'print("nope")\n');
    assert.equal(inspectSpeakrsCliFile(pyPath, { platform: 'win32' }).reason, 'python-wrapper');
    assert.equal(inspectSpeakrsCliFile(pyPath, { platform: 'darwin' }).reason, 'python-wrapper');

    const wrong = path.join(root, 'speakrs.exe');
    writeMinimalPe(wrong, WINDOWS_PE_MACHINE_AMD64);
    assert.equal(inspectSpeakrsCliFile(wrong, { platform: 'win32' }).reason, 'wrong-basename');

    const pathLookup = inspectSpeakrsCliFile('speakrs-cli', { platform: 'linux' });
    assert.equal(pathLookup.ok, false);
    assert.equal(pathLookup.reason, 'path-lookup');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('inspectSpeakrsCliFile rejects wrong architecture and malformed binaries', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'speakrs-cli-arch-'));
  try {
    const i386 = path.join(root, 'speakrs-cli.exe');
    writeMinimalPe(i386, WINDOWS_PE_MACHINE_I386);
    const i386Result = inspectSpeakrsCliFile(i386, { platform: 'win32' });
    assert.equal(i386Result.ok, false);
    assert.equal(i386Result.reason, 'wrong-architecture');

    const malformed = path.join(root, 'malformed', 'speakrs-cli.exe');
    fs.mkdirSync(path.dirname(malformed), { recursive: true });
    fs.writeFileSync(malformed, Buffer.from('MZ-not-a-pe'));
    assert.equal(inspectSpeakrsCliFile(malformed, { platform: 'win32' }).reason, 'malformed');

    const darwinFs = {
      existsSync: fs.existsSync.bind(fs),
      statSync: (filePath) => {
        const stats = fs.statSync(filePath);
        return {
          isFile: () => stats.isFile(),
          isDirectory: () => stats.isDirectory(),
          size: stats.size,
          mode: 0o755,
        };
      },
      openSync: fs.openSync.bind(fs),
      readSync: fs.readSync.bind(fs),
      closeSync: fs.closeSync.bind(fs),
    };
    const x64MachO = path.join(root, 'speakrs-cli');
    writeMinimalMachO(x64MachO, MACHO_CPU_TYPE_X86_64);
    assert.equal(inspectSpeakrsCliFile(x64MachO, { platform: 'darwin', fsModule: darwinFs }).reason, 'wrong-architecture');

    const fat = path.join(root, 'fat', 'speakrs-cli');
    fs.mkdirSync(path.dirname(fat), { recursive: true });
    const fatBuf = Buffer.alloc(16, 0);
    fatBuf.writeUInt32LE(MACHO_FAT_MAGIC, 0);
    fs.writeFileSync(fat, fatBuf);
    assert.equal(inspectSpeakrsCliFile(fat, { platform: 'darwin', fsModule: darwinFs }).reason, 'malformed');

    const validWin = path.join(root, 'valid-win', 'speakrs-cli.exe');
    writeMinimalPe(validWin, WINDOWS_PE_MACHINE_AMD64);
    assert.equal(inspectSpeakrsCliFile(validWin, { platform: 'win32' }).ok, true);

    const validMac = path.join(root, 'valid-mac', 'speakrs-cli');
    writeMinimalMachO(validMac, MACHO_CPU_TYPE_ARM64);
    assert.equal(inspectSpeakrsCliFile(validMac, { platform: 'darwin', fsModule: darwinFs }).ok, true);

    const linuxFs = darwinFs;
    const validLinux = path.join(root, 'valid-linux', 'speakrs-cli');
    writeMinimalElf(validLinux);
    assert.equal(inspectSpeakrsCliFile(validLinux, { platform: 'linux', fsModule: linuxFs }).ok, true);

    const elf32 = path.join(root, 'elf32', 'speakrs-cli');
    writeMinimalElf(elf32, { eiClass: ELF_CLASS_32, machine: ELF_MACHINE_I386 });
    assert.equal(inspectSpeakrsCliFile(elf32, { platform: 'linux', fsModule: linuxFs }).reason, 'wrong-architecture');

    const aarch64Elf = path.join(root, 'aarch64-elf', 'speakrs-cli');
    writeMinimalElf(aarch64Elf, { machine: ELF_MACHINE_AARCH64, kind: 'pie-executable' });
    assert.equal(inspectSpeakrsCliFile(aarch64Elf, { platform: 'linux', fsModule: linuxFs }).reason, 'wrong-architecture');

    const peOnLinux = path.join(root, 'pe-on-linux', 'speakrs-cli');
    writeMinimalPe(peOnLinux, WINDOWS_PE_MACHINE_AMD64);
    assert.equal(inspectSpeakrsCliFile(peOnLinux, { platform: 'linux', fsModule: linuxFs }).reason, 'malformed');

    const headerOnly = path.join(root, 'header-only', 'speakrs-cli');
    writeSpeakrsLinuxElfFixture(headerOnly, { kind: 'header-only' });
    assert.equal(inspectSpeakrsCliFile(headerOnly, { platform: 'linux', fsModule: linuxFs }).reason, 'malformed');

    const sharedObject = path.join(root, 'shared-object', 'speakrs-cli');
    writeSpeakrsLinuxElfFixture(sharedObject, { kind: 'shared-object' });
    assert.equal(inspectSpeakrsCliFile(sharedObject, { platform: 'linux', fsModule: linuxFs }).reason, 'malformed');
    assert.match(
      inspectSpeakrsCliFile(sharedObject, { platform: 'linux', fsModule: linuxFs }).detail,
      /shared object/,
    );

    const missingInterp = path.join(root, 'missing-interp', 'speakrs-cli');
    writeSpeakrsLinuxElfFixture(missingInterp, { kind: 'missing-interpreter' });
    assert.equal(inspectSpeakrsCliFile(missingInterp, { platform: 'linux', fsModule: linuxFs }).reason, 'malformed');
    assert.match(
      inspectSpeakrsCliFile(missingInterp, { platform: 'linux', fsModule: linuxFs }).detail,
      /interpreter/,
    );

    const badVersion = path.join(root, 'bad-version', 'speakrs-cli');
    writeSpeakrsLinuxElfFixture(badVersion, { kind: 'bad-header-version' });
    assert.equal(inspectSpeakrsCliFile(badVersion, { platform: 'linux', fsModule: linuxFs }).reason, 'malformed');
    assert.match(
      inspectSpeakrsCliFile(badVersion, { platform: 'linux', fsModule: linuxFs }).detail,
      /ELF version/,
    );

    const truncatedPhdrs = path.join(root, 'truncated-phdrs', 'speakrs-cli');
    writeSpeakrsLinuxElfFixture(truncatedPhdrs, { kind: 'truncated-program-table' });
    assert.equal(inspectSpeakrsCliFile(truncatedPhdrs, { platform: 'linux', fsModule: linuxFs }).reason, 'malformed');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('inspectSpeakrsCliFile requires POSIX execute permission', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'speakrs-cli-mode-'));
  try {
    const cliPath = path.join(root, 'speakrs-cli');
    writeMinimalMachO(cliPath, MACHO_CPU_TYPE_ARM64);
    const stats = fs.statSync(cliPath);
    const result = inspectSpeakrsCliFile(cliPath, {
      platform: 'darwin',
      fsModule: {
        existsSync: () => true,
        statSync: () => ({
          isFile: () => true,
          isDirectory: () => false,
          size: stats.size,
          mode: 0o644,
        }),
        openSync: fs.openSync.bind(fs),
        readSync: fs.readSync.bind(fs),
        closeSync: fs.closeSync.bind(fs),
      },
    });
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'non-executable');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('inspectSpeakrsValidateWavFile rejects missing, empty, and directory fixtures', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'speakrs-wav-inspect-'));
  try {
    const missing = inspectSpeakrsValidateWavFile(path.join(root, SPEAKRS_VALIDATE_WAV_NAME));
    assert.equal(missing.ok, false);
    assert.equal(missing.reason, 'missing');

    const empty = path.join(root, 'empty', SPEAKRS_VALIDATE_WAV_NAME);
    fs.mkdirSync(path.dirname(empty), { recursive: true });
    fs.writeFileSync(empty, Buffer.alloc(0));
    assert.equal(inspectSpeakrsValidateWavFile(empty).reason, 'empty');

    const dir = path.join(root, 'dir', SPEAKRS_VALIDATE_WAV_NAME);
    fs.mkdirSync(dir, { recursive: true });
    assert.equal(inspectSpeakrsValidateWavFile(dir).reason, 'directory');

    const wrong = path.join(root, 'other.wav');
    writeCanonicalFixture(wrong);
    assert.equal(inspectSpeakrsValidateWavFile(wrong).reason, 'wrong-basename');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('packaged Speakrs integrity is fail-closed and ignores overrides', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'speakrs-packaged-integrity-'));
  try {
    const missing = makeLayout(path.join(root, 'missing'), { cli: 'absent', fixture: 'absent' });
    const missingError = getPackagedSpeakrsIntegrityError({
      platform: 'win32',
      resourcesPath: missing.resourcesPath,
    });
    assert.ok(missingError);
    assert.equal(missingError.code, 'SPEAKRS_PACKAGED_CLI_MISSING');
    assert.equal(missingError.message, SPEAKRS_PACKAGED_CLI_MISSING_MESSAGE);
    assert.equal(missingError.reason, 'missing');
    assert.doesNotMatch(missingError.message, /re-run speaker setup|FileNotFoundError|traceback/i);

    const emptyCli = makeLayout(path.join(root, 'empty-cli'), { cli: 'empty' });
    assert.equal(inspectPackagedSpeakrsLayout({
      platform: 'win32',
      resourcesPath: emptyCli.resourcesPath,
    }).reason, 'empty');

    const dirCli = makeLayout(path.join(root, 'dir-cli'), { cli: 'directory' });
    assert.equal(inspectPackagedSpeakrsLayout({
      platform: 'win32',
      resourcesPath: dirCli.resourcesPath,
    }).reason, 'directory');

    const wrongArch = makeLayout(path.join(root, 'i386'), { cli: 'i386' });
    assert.equal(inspectPackagedSpeakrsLayout({
      platform: 'win32',
      resourcesPath: wrongArch.resourcesPath,
    }).reason, 'wrong-architecture');

    const malformed = makeLayout(path.join(root, 'malformed'), { cli: 'malformed' });
    assert.equal(inspectPackagedSpeakrsLayout({
      platform: 'win32',
      resourcesPath: malformed.resourcesPath,
    }).reason, 'malformed');

    const emptyWav = makeLayout(path.join(root, 'empty-wav'), { cli: 'valid-win32', fixture: 'empty' });
    const emptyWavLayout = inspectPackagedSpeakrsLayout({
      platform: 'win32',
      resourcesPath: emptyWav.resourcesPath,
    });
    assert.equal(emptyWavLayout.ok, false);
    assert.equal(emptyWavLayout.kind, 'fixture');
    assert.equal(emptyWavLayout.reason, 'empty');

    const missingWav = makeLayout(path.join(root, 'missing-wav'), { cli: 'valid-win32', fixture: 'absent' });
    assert.equal(inspectPackagedSpeakrsLayout({
      platform: 'win32',
      resourcesPath: missingWav.resourcesPath,
    }).reason, 'missing');

    const valid = makeLayout(path.join(root, 'valid'), { cli: 'valid-win32', fixture: 'present' });
    fs.appendFileSync(valid.cliPath, 'substituted binary contents');
    const substitutedCli = inspectPackagedSpeakrsLayout({
      platform: 'win32',
      resourcesPath: valid.resourcesPath,
    });
    assert.equal(substitutedCli.ok, false);
    assert.equal(substitutedCli.kind, 'cli');
    assert.equal(substitutedCli.reason, 'checksum-mismatch');
    writePackagedIntegrityManifest(valid.resourcesPath, 'win32');
    fs.appendFileSync(valid.wavPath, 'substituted fixture contents');
    const substitutedFixture = inspectPackagedSpeakrsLayout({
      platform: 'win32',
      resourcesPath: valid.resourcesPath,
    });
    assert.equal(substitutedFixture.ok, false);
    assert.equal(substitutedFixture.kind, 'fixture');
    assert.equal(substitutedFixture.reason, 'checksum-mismatch');
    writePackagedIntegrityManifest(valid.resourcesPath, 'win32');
    const override = path.join(root, 'override', 'speakrs-cli.exe');
    writeMinimalPe(override, WINDOWS_PE_MACHINE_AMD64);
    writeCanonicalFixture(path.join(root, 'override', SPEAKRS_VALIDATE_WAV_NAME));
    const packagedError = getPackagedSpeakrsCliPreflightError({
      engine: 'speakrs',
      env: {
        AVANEVIS_PACKAGED: '1',
        SPEAKRS_CLI_PATH: override,
        SPEAKRS_VALIDATE_WAV: path.join(root, 'override', SPEAKRS_VALIDATE_WAV_NAME),
      },
      platform: 'win32',
      resourcesPath: missing.resourcesPath,
    });
    assert.ok(packagedError);
    assert.equal(packagedError.message, SPEAKRS_PACKAGED_CLI_MISSING_MESSAGE);

    assert.equal(getPackagedSpeakrsCliPreflightError({
      engine: 'speakrs',
      env: { AVANEVIS_PACKAGED: '1' },
      platform: 'win32',
      resourcesPath: valid.resourcesPath,
    }), null);

    const linuxValid = makeLayout(path.join(root, 'valid-linux'), { platform: 'linux', cli: 'valid-linux' });
    if (process.platform !== 'win32') {
      fs.chmodSync(linuxValid.cliPath, 0o755);
    }
    const linuxLayout = inspectPackagedSpeakrsLayout({
      platform: 'linux',
      resourcesPath: linuxValid.resourcesPath,
    });
    assert.equal(linuxLayout.ok, true);
    assert.equal(linuxLayout.cliPath, linuxValid.cliPath);
    assert.equal(
      isLinuxX64ElfExecutableFileOutput('ELF 64-bit LSB pie executable, x86-64, dynamically linked, interpreter /lib64/ld-linux-x86-64.so.2'),
      true,
    );
    assert.equal(
      isLinuxX64ElfExecutableFileOutput('ELF 64-bit LSB shared object, x86-64, version 1 (SYSV), dynamically linked'),
      false,
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('packaged Speakrs status requires the canonical CLI and fixture integrity', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'speakrs-packaged-status-'));
  const catalog = createStatusCatalog();
  const cases = [
    { name: 'missing-cli', cli: 'absent', fixture: 'present' },
    { name: 'empty-cli', cli: 'empty', fixture: 'present' },
    { name: 'directory-cli', cli: 'directory', fixture: 'present' },
    { name: 'malformed-cli', cli: 'malformed', fixture: 'present' },
    { name: 'wrong-architecture-cli', cli: 'x86_64-macho', fixture: 'present' },
    { name: 'missing-fixture', cli: 'valid-darwin', fixture: 'absent' },
    { name: 'empty-fixture', cli: 'valid-darwin', fixture: 'empty' },
    { name: 'directory-fixture', cli: 'valid-darwin', fixture: 'directory' },
  ];
  try {
    for (const item of cases) {
      const userDataDir = path.join(root, item.name, 'userData');
      const layout = makeLayout(path.join(root, item.name), {
        platform: 'darwin',
        cli: item.cli,
        fixture: item.fixture,
      });
      if (fs.existsSync(layout.cliPath) && fs.statSync(layout.cliPath).isFile()) {
        fs.chmodSync(layout.cliPath, 0o755);
      }
      writeReadySpeakrsStatusState(userDataDir, catalog);
      const status = await checkAiAddonSetupStatus({
        userDataDir,
        platform: 'darwin',
        arch: 'arm64',
        catalog,
        fsModule: createDarwinFs(),
        env: {
          AVANEVIS_PACKAGED: '1',
          SPEAKRS_CLI_PATH: path.join(root, 'decoy', 'speakrs-cli'),
          SPEAKRS_VALIDATE_WAV: path.join(root, 'decoy', SPEAKRS_VALIDATE_WAV_NAME),
          PATH: path.join(root, 'decoy'),
        },
        resourcesPath: layout.resourcesPath,
      });
      assert.equal(status.features.diarization.cliPresent, false, item.name);
      assert.equal(status.features.diarization.setupComplete, false, item.name);
      assert.equal(status.features.diarization.status, 'error', item.name);
      assert.equal(status.features.diarization.error, SPEAKRS_PACKAGED_CLI_MISSING_MESSAGE, item.name);
      assert.equal(status.features.diarization.cliMissingMessage, SPEAKRS_PACKAGED_CLI_MISSING_MESSAGE, item.name);
    }

    const nonExecutableRoot = path.join(root, 'non-executable');
    const nonExecutableLayout = makeLayout(nonExecutableRoot, { platform: 'darwin', cli: 'valid-darwin' });
    fs.chmodSync(nonExecutableLayout.cliPath, 0o644);
    const nonExecutableUserData = path.join(nonExecutableRoot, 'userData');
    writeReadySpeakrsStatusState(nonExecutableUserData, catalog);
    const nonExecutableStatus = await checkAiAddonSetupStatus({
      userDataDir: nonExecutableUserData,
      platform: 'darwin',
      arch: 'arm64',
      catalog,
      fsModule: createDarwinFs({ nonExecutablePaths: new Set([nonExecutableLayout.cliPath]) }),
      env: { AVANEVIS_PACKAGED: '1' },
      resourcesPath: nonExecutableLayout.resourcesPath,
    });
    assert.equal(nonExecutableStatus.features.diarization.status, 'error');
    assert.equal(nonExecutableStatus.features.diarization.error, SPEAKRS_PACKAGED_CLI_MISSING_MESSAGE);

    for (const kind of ['cli', 'fixture']) {
      const nonFileRoot = path.join(root, `non-file-${kind}`);
      const nonFileLayout = makeLayout(nonFileRoot, { platform: 'darwin', cli: 'valid-darwin' });
      const nonFilePath = kind === 'cli' ? nonFileLayout.cliPath : nonFileLayout.wavPath;
      const nonFileUserData = path.join(nonFileRoot, 'userData');
      writeReadySpeakrsStatusState(nonFileUserData, catalog);
      const nonFileStatus = await checkAiAddonSetupStatus({
        userDataDir: nonFileUserData,
        platform: 'darwin',
        arch: 'arm64',
        catalog,
        fsModule: createDarwinFs({ nonFilePaths: new Set([nonFilePath]) }),
        env: { AVANEVIS_PACKAGED: '1' },
        resourcesPath: nonFileLayout.resourcesPath,
      });
      assert.equal(nonFileStatus.features.diarization.status, 'error', kind);
      assert.equal(nonFileStatus.features.diarization.cliPresent, false, kind);
      assert.equal(nonFileStatus.features.diarization.error, SPEAKRS_PACKAGED_CLI_MISSING_MESSAGE, kind);
    }

    const wrongPeRoot = path.join(root, 'wrong-pe-status');
    const wrongPeLayout = makeLayout(wrongPeRoot, { platform: 'win32', cli: 'i386' });
    const wrongPeUserData = path.join(wrongPeRoot, 'userData');
    writeReadySpeakrsStatusState(wrongPeUserData, catalog);
    const wrongPeStatus = await checkAiAddonSetupStatus({
      userDataDir: wrongPeUserData,
      platform: 'win32',
      arch: 'x64',
      catalog,
      env: { AVANEVIS_PACKAGED: '1' },
      resourcesPath: wrongPeLayout.resourcesPath,
    });
    assert.equal(wrongPeStatus.features.diarization.status, 'error');
    assert.equal(wrongPeStatus.features.diarization.cliPresent, false);
    assert.equal(wrongPeStatus.features.diarization.error, SPEAKRS_PACKAGED_CLI_MISSING_MESSAGE);

    const validRoot = path.join(root, 'valid-status');
    const validLayout = makeLayout(validRoot, { platform: 'darwin', cli: 'valid-darwin' });
    fs.chmodSync(validLayout.cliPath, 0o755);
    const validUserData = path.join(validRoot, 'userData');
    writeReadySpeakrsStatusState(validUserData, catalog);
    const validStatus = await checkAiAddonSetupStatus({
      userDataDir: validUserData,
      platform: 'darwin',
      arch: 'arm64',
      catalog,
      fsModule: createDarwinFs(),
      env: { AVANEVIS_PACKAGED: '1' },
      resourcesPath: validLayout.resourcesPath,
    });
    assert.equal(validStatus.features.diarization.cliPresent, true);
    assert.equal(validStatus.features.diarization.setupComplete, true);
    assert.equal(validStatus.features.diarization.status, 'ready');
    assert.equal(validStatus.features.diarization.cliPath, validLayout.cliPath);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a link in place of a packaged Speakrs file is refused, a linked folder above it is not', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'speakrs-links-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const { resourcesPath, cliPath, wavPath } = makeLayout(root, { cli: 'valid-win32' });
  const reasonIn = (dir) => inspectPackagedSpeakrsLayout({ platform: 'win32', resourcesPath: dir }).reason;
  const linkedResources = path.join(root, 'linked');
  try {
    fs.symlinkSync(resourcesPath, linkedResources, 'junction');
  } catch {
    t.skip('This computer cannot make links.');
    return;
  }
  assert.equal(reasonIn(linkedResources), null);
  for (const filePath of [cliPath, wavPath]) {
    const moved = `${filePath}.real`;
    fs.renameSync(filePath, moved);
    try {
      fs.symlinkSync(moved, filePath, 'file');
    } catch {
      t.skip('This computer cannot make links to files.');
      return;
    }
    assert.equal(reasonIn(resourcesPath), 'not-a-file', path.basename(filePath));
    fs.unlinkSync(filePath);
    fs.renameSync(moved, filePath);
  }
  assert.equal(reasonIn(resourcesPath), null);
});

/** Real files, and a count of how often each one is read whole. `duringRead` runs right after such a read. */
function createReadCounter() {
  const counter = { reads: [], duringRead: null, stat: null };
  counter.fsModule = Object.create(fs, {
    readFileSync: { value: (filePath, ...args) => {
      const contents = fs.readFileSync(filePath, ...args);
      const name = path.basename(String(filePath));
      if (/^speakrs-cli|\.wav$/.test(name)) {
        counter.reads.push(name);
        if (counter.duringRead) counter.duringRead(filePath);
      }
      return contents;
    } },
    statSync: { value: (filePath, ...args) => {
      const stat = fs.statSync(filePath, ...args);
      if (counter.stat) counter.stat(stat);
      return stat;
    } },
  });
  counter.take = () => counter.reads.splice(0);
  return counter;
}

const BOTH_FILES = ['speakrs-cli.exe', SPEAKRS_VALIDATE_WAV_NAME];

function makeReuseCase(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'speakrs-hash-reuse-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const layout = makeLayout(root, { cli: 'valid-win32' });
  const counter = createReadCounter();
  const options = { platform: 'win32', resourcesPath: layout.resourcesPath, fsModule: counter.fsModule };
  return {
    ...layout,
    root,
    counter,
    status: () => inspectPackagedSpeakrsLayout({ ...options, reuseVerifiedHashes: true }).reason,
    run: () => getPackagedSpeakrsIntegrityError(options)?.reason ?? null,
  };
}

/** Changes the last byte, so the size and the program header stay the same, and sets the mtime back. */
function changeKeepingSizeAndMtime(filePath) {
  const before = fs.statSync(filePath);
  const contents = fs.readFileSync(filePath);
  contents[contents.length - 1] ^= 0xff;
  fs.writeFileSync(filePath, contents);
  fs.utimesSync(filePath, before.atime, before.mtime);
}

test('a status reads the packaged Speakrs files once, the check before a run reads them every time', (t) => {
  const { counter, status, run } = makeReuseCase(t);
  assert.equal(run(), null);
  assert.deepEqual(counter.take(), BOTH_FILES);
  assert.equal(status(), null);
  assert.deepEqual(counter.take(), BOTH_FILES, 'a run leaves nothing behind for a status');
  assert.equal(status(), null);
  assert.deepEqual(counter.take(), [], 'an unchanged file is not read again for a status');
  for (let i = 0; i < 2; i += 1) {
    assert.equal(run(), null);
    assert.deepEqual(counter.take(), BOTH_FILES, 'a run never uses what a status remembered');
  }
});

test('a changed packaged Speakrs file is hashed again for a status and never remembered as good', (t) => {
  for (const which of ['cliPath', 'wavPath']) {
    const reuseCase = makeReuseCase(t);
    const { counter, status, run } = reuseCase;
    let ctimeMs = 1000;
    let mtimeMs = 500;
    counter.stat = (stat) => { stat.ctimeMs = ctimeMs; stat.mtimeMs = mtimeMs; };
    assert.equal(status(), null);
    changeKeepingSizeAndMtime(reuseCase[which]);
    assert.equal(run(), 'checksum-mismatch', 'a run sees the change even when the times say nothing');
    ctimeMs += 1;
    for (let i = 0; i < 2; i += 1) {
      counter.take();
      assert.equal(status(), 'checksum-mismatch');
      assert.ok(counter.take().includes(path.basename(reuseCase[which])), 'a wrong hash is read again each time');
    }
    changeKeepingSizeAndMtime(reuseCase[which]);
    mtimeMs += 1;
    assert.equal(status(), null, 'the right bytes are accepted again');
    counter.take();
    assert.equal(status(), null);
    assert.deepEqual(counter.take(), []);
  }
});

test('the real file system reports a same-size rewrite with the mtime set back', { skip: process.platform === 'win32' }, async (t) => {
  const { cliPath, status } = makeReuseCase(t);
  assert.equal(status(), null);
  await new Promise((resolve) => { setTimeout(resolve, 20); });
  changeKeepingSizeAndMtime(cliPath);
  assert.equal(status(), 'checksum-mismatch');
});

test('a run that finds a wrong Speakrs file takes back what a status remembered', (t) => {
  const { cliPath, counter, status, run } = makeReuseCase(t);
  counter.stat = (stat) => { stat.ctimeMs = 1000; stat.mtimeMs = 500; };
  assert.equal(status(), null);
  changeKeepingSizeAndMtime(cliPath);
  assert.equal(run(), 'checksum-mismatch');
  assert.equal(status(), 'checksum-mismatch', 'the same size and times do not help after a failed run');
});

test('a Speakrs file that changes while it is hashed, or has no usable times, is not remembered', (t) => {
  const changing = makeReuseCase(t);
  let ctimeMs = 1000;
  changing.counter.stat = (stat) => { stat.ctimeMs = ctimeMs; };
  changing.counter.duringRead = () => { ctimeMs += 1; };
  assert.equal(changing.status(), null);
  changing.counter.duringRead = null;
  changing.counter.take();
  assert.equal(changing.status(), null);
  assert.deepEqual(changing.counter.take(), BOTH_FILES);

  for (const [field, value] of [['mtimeMs', undefined], ['ctimeMs', NaN], ['ctimeMs', Infinity], ['ctimeMs', 0]]) {
    const { counter, status } = makeReuseCase(t);
    counter.stat = (stat) => { stat[field] = value; };
    assert.equal(status(), null);
    counter.take();
    assert.equal(status(), null);
    assert.deepEqual(counter.take(), BOTH_FILES, `${field} ${value}`);
  }
});

test('another Speakrs file with the same size and times at the same path is hashed', (t) => {
  const { cliPath, counter, status } = makeReuseCase(t);
  counter.stat = (stat) => { stat.ctimeMs = 1000; stat.mtimeMs = 500; };
  assert.equal(status(), null);
  fs.copyFileSync(cliPath, `${cliPath}.other`);
  changeKeepingSizeAndMtime(`${cliPath}.other`);
  fs.renameSync(`${cliPath}.other`, cliPath);
  assert.equal(status(), 'checksum-mismatch');
});

test('another pin in the packaged list is compared with the file again', (t) => {
  const { resourcesPath, status } = makeReuseCase(t);
  assert.equal(status(), null);
  const listPath = path.join(resourcesPath, 'bin', 'speakrs-integrity.json');
  const list = JSON.parse(fs.readFileSync(listPath, 'utf8'));
  list.platforms['win32-x64'].cli.sha256 = 'a'.repeat(64);
  fs.writeFileSync(listPath, JSON.stringify(list));
  assert.equal(status(), 'checksum-mismatch');
});

test('an add-on status reuses the Speakrs hash only when asked, and never for a job or a full check', async (t) => {
  const { root, resourcesPath, counter } = makeReuseCase(t);
  const read = async (options) => {
    counter.take();
    const status = await checkAiAddonSetupStatus({
      userDataDir: path.join(root, 'userData'), platform: 'win32', arch: 'x64', fsModule: counter.fsModule,
      env: { AVANEVIS_PACKAGED: '1' }, resourcesPath, ...options,
    });
    assert.equal(status.features.diarization.cliPresent, true);
    return counter.take();
  };
  const reuse = { reuseSpeakrsCliHashes: true };
  assert.deepEqual(await read(reuse), BOTH_FILES);
  assert.deepEqual(await read(reuse), []);
  assert.deepEqual(await read({ ...reuse, verifyChecksums: true, verifySelectedSummaryOnly: true }), [], 'a check of the summary model only');
  assert.deepEqual(await read(), BOTH_FILES, 'a caller that says nothing gets the full check');
  assert.deepEqual(await read({ ...reuse, computeAdmission: true }), BOTH_FILES, 'a job is about to start');
  assert.deepEqual(await read({ ...reuse, verifyChecksums: true }), BOTH_FILES, 'the user asked for a full check');
});
