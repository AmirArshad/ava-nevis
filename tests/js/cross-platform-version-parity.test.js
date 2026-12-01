'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const { BUILD_DOWNLOADS } = require('../../build/download-manifest');
const { AI_MODEL_CATALOG } = require('../../src/ai-addon-state');
const { LINUX_CUDA12_RUNTIME_CATALOG } = require('../../src/main-process/linux-cuda-runtime-catalog');
const windowsCudaLock = require('../../src/main-process/windows-cuda.lock.json');

const ROOT = path.join(__dirname, '..', '..');

function normalizeName(name) {
  return String(name || '').trim().toLowerCase().replace(/[-_.]+/g, '-');
}

function parseExactBuildPins(fileName) {
  const pins = new Map();
  const content = fs.readFileSync(path.join(ROOT, fileName), 'utf8');
  for (const line of content.split(/\r?\n/)) {
    const match = line.trim().match(/^([A-Za-z0-9._-]+)==([^\s#]+)/);
    if (match) {
      pins.set(normalizeName(match[1]), match[2]);
    }
  }
  return pins;
}

function parseWheelMap(lockFile) {
  const lock = JSON.parse(fs.readFileSync(path.join(ROOT, 'build', 'parakeet', lockFile), 'utf8'));
  return {
    lock,
    wheels: new Map(lock.wheels.map((wheel) => [normalizeName(wheel.packageName), wheel.version])),
  };
}

test('bundled Python and FFmpeg versions stay identical across Windows, macOS, and Linux', () => {
  const pythonPattern = /cpython-(\d+\.\d+\.\d+\+\d{8})-/;
  const winPy = BUILD_DOWNLOADS.pythonWin.url.match(pythonPattern)?.[1];
  const macPy = BUILD_DOWNLOADS.pythonMac.url.match(pythonPattern)?.[1];
  const linPy = BUILD_DOWNLOADS.pythonLinux.url.match(pythonPattern)?.[1];
  assert.ok(winPy && macPy && linPy);
  assert.equal(winPy, '3.13.18+20261124');
  assert.equal(macPy, winPy);
  assert.equal(linPy, winPy);

  const srcFfmpeg = BUILD_DOWNLOADS.ffmpegSource.url.match(/ffmpeg-(\d+\.\d+\.\d+)\.tar\.xz$/)?.[1];
  const winFfmpeg = BUILD_DOWNLOADS.ffmpegWin.url.match(/ffmpeg-(\d+\.\d+\.\d+)-essentials_build\.zip$/)?.[1];
  const macFfmpeg = BUILD_DOWNLOADS.ffmpegMac.url.match(/\/n(\d+\.\d+\.\d+)-\d+\/ffmpeg-osx-arm64$/)?.[1];
  const linFfmpeg = BUILD_DOWNLOADS.ffmpegLinux.url.match(/\/n(\d+\.\d+\.\d+)-\d+\/ffmpeg-linux-x64$/)?.[1];
  assert.ok(srcFfmpeg && winFfmpeg && macFfmpeg && linFfmpeg);
  assert.equal(winFfmpeg, srcFfmpeg);
  assert.equal(macFfmpeg, srcFfmpeg);
  assert.equal(linFfmpeg, srcFfmpeg);
});

test('shared Python build requirements stay identical across Windows, macOS, and Linux', () => {
  const win = parseExactBuildPins('requirements-windows-build.txt');
  const lin = parseExactBuildPins('requirements-linux-build.txt');
  const mac = parseExactBuildPins('requirements-macos-build.txt');

  const allPackages = new Set([...win.keys(), ...lin.keys(), ...mac.keys()]);
  for (const pkg of allPackages) {
    const versions = [win.get(pkg), lin.get(pkg), mac.get(pkg)].filter(Boolean);
    assert.equal(
      new Set(versions).size,
      1,
      `Shared package ${pkg} drifted across build requirements: win=${win.get(pkg)} lin=${lin.get(pkg)} mac=${mac.get(pkg)}`,
    );
  }
});

test('Parakeet locks share Python 3.13 and aligned shared package versions across Windows, macOS, and Linux', () => {
  const win = parseWheelMap('windows-cuda.lock.json');
  const lin = parseWheelMap('linux-cuda.lock.json');
  const mac = parseWheelMap('macos-metal.lock.json');

  for (const [name, parsed] of [['windows', win], ['linux', lin], ['macos', mac]]) {
    assert.equal(parsed.lock.python, '3.13', `${name} Parakeet lock must target Python 3.13`);
  }

  for (const pkg of ['numpy', 'packaging']) {
    assert.equal(win.wheels.get(pkg), mac.wheels.get(pkg), `windows/macos Parakeet ${pkg} mismatch`);
    assert.equal(lin.wheels.get(pkg), mac.wheels.get(pkg), `linux/macos Parakeet ${pkg} mismatch`);
  }

  for (const [pkg, version] of lin.wheels.entries()) {
    assert.equal(
      win.wheels.get(pkg),
      version,
      `Shared ONNX/CUDA Parakeet package ${pkg} differs between Windows (${win.wheels.get(pkg)}) and Linux (${version})`,
    );
  }
});

test('managed Whisper CUDA cuBLAS matches across Windows and Linux Whisper and Parakeet locks', () => {
  const winParakeet = parseWheelMap('windows-cuda.lock.json');
  const linParakeet = parseWheelMap('linux-cuda.lock.json');
  const winWhisperCublas = windowsCudaLock.wheels.find((wheel) => wheel.fileName.startsWith('nvidia_cublas_cu12-'));
  const linWhisperCublas = LINUX_CUDA12_RUNTIME_CATALOG.wheels.find((wheel) => wheel.packageName === 'nvidia-cublas-cu12');
  assert.ok(winWhisperCublas && linWhisperCublas);

  const winWhisperVersion = winWhisperCublas.fileName.match(/^nvidia_cublas_cu12-([^-]+)-/)?.[1];
  assert.equal(winWhisperVersion, linWhisperCublas.version);
  assert.equal(winWhisperVersion, winParakeet.wheels.get('nvidia-cublas-cu12'));
  assert.equal(winWhisperVersion, linParakeet.wheels.get('nvidia-cublas-cu12'));
});

test('Rust 1.100.1 and Speakrs 0.8.1 pins stay aligned across manifests and workflows', () => {
  const cliToml = fs.readFileSync(path.join(ROOT, 'native', 'speakrs-cli', 'Cargo.toml'), 'utf8');
  const smokeToml = fs.readFileSync(path.join(ROOT, 'native', 'speakrs-cpu-smoke', 'Cargo.toml'), 'utf8');
  assert.equal((cliToml.match(/speakrs = \{ version = "=0\.8\.1"/g) || []).length, 4);
  assert.match(smokeToml, /speakrs = \{ version = "=0\.8\.1"/);

  for (const rel of [
    'native/speakrs-cli/rust-toolchain.toml',
    'native/speakrs-cpu-smoke/rust-toolchain.toml',
  ]) {
    assert.match(fs.readFileSync(path.join(ROOT, rel), 'utf8'), /channel = "1\.100\.1"/, `${rel} must pin 1.100.1`);
  }

  const prepareResources = fs.readFileSync(path.join(ROOT, 'build', 'prepare-resources.js'), 'utf8');
  assert.match(prepareResources, /Install Rust 1\.100\.1 via rustup/);
  assert.equal(/1\.89\.0/.test(prepareResources), false, 'build/prepare-resources.js must not reference stale Rust 1.89.0');
  for (const wf of ['.github/workflows/ci.yml', '.github/workflows/build-release.yml']) {
    const content = fs.readFileSync(path.join(ROOT, wf), 'utf8');
    const matches = content.match(/toolchain:\s*['"]1\.100\.1['"]/g) || [];
    assert.ok(matches.length >= 1, `${wf} must pin Rust 1.100.1`);
    assert.equal(/1\.89\.0/.test(content), false, `${wf} must not reference stale Rust 1.89.0`);
  }
});

test('Pyannote dependency artifacts stay aligned across Windows and macOS', () => {
  const win = AI_MODEL_CATALOG.diarization.dependencyArtifacts['win32-x64'];
  const mac = AI_MODEL_CATALOG.diarization.dependencyArtifacts['darwin-arm64'];
  assert.equal(win.pythonAbi, 'cp313');
  assert.equal(mac.pythonAbi, 'cp313');

  const toMap = (reqs) => new Map(
    reqs.map((req) => {
      const [pkg, ver] = req.split('==');
      return [pkg, ver.split('+')[0]];
    }),
  );
  const winMap = toMap(win.pip.requirements);
  const macMap = toMap(mac.pip.requirements);
  for (const pkg of ['pyannote.audio', 'torch', 'torchaudio', 'torchcodec', 'julius', 'certifi']) {
    assert.equal(winMap.get(pkg), macMap.get(pkg), `Pyannote ${pkg} mismatch between Windows and macOS`);
  }
  assert.equal(winMap.get('certifi'), '2026.11.20');
});
