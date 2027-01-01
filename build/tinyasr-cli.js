#!/usr/bin/env node
'use strict';

// Builds tinyasr-cli, the program that runs TinyASR.
//
//   node build/tinyasr-cli.js source   puts the checked source of TinyASR into native/tinyasr-cli/vendor
//   node build/tinyasr-cli.js test     that, then the program's own tests
//   node build/tinyasr-cli.js build    that, then the release build; the last line names the program
//
// The library comes file by file at one commit: the project's own archive also holds every model, 1.4 GB. Each file
// has its SHA-256 in tinyasr-source.json. After that cargo needs no network: the library uses no other package.

const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const { setTimeout: delay } = require('timers/promises');

const { downloadFile } = require('./build-download');
const { hashFile, hashString } = require('./download-manifest');
const { finishStagedBinary } = require('./staged-binary');
const {
  assertTinyAsrCliArchitecture,
  getTinyAsrCliName,
  writeTinyAsrIntegrityManifest,
} = require('../src/ai-addon/tinyasr-cli-integrity');
const { renameWithRetry } = require('../src/main-process/rename-retry');

const CRATE_DIR = path.join(__dirname, '..', 'native', 'tinyasr-cli');
const SOURCE = require('../native/tinyasr-cli/tinyasr-source.json');
const DOWNLOAD_ATTEMPTS = 4;
const MACOS_DEPLOYMENT_TARGET = '15.0';
const TARGETS = Object.freeze({
  darwin: 'aarch64-apple-darwin',
  linux: 'x86_64-unknown-linux-gnu',
  win32: 'x86_64-pc-windows-msvc',
});

function getSourceDownloads(source = SOURCE) {
  return Object.entries(source.files).map(([file, sha256]) => ({
    file,
    label: `TinyASR ${file}`,
    url: `https://raw.githubusercontent.com/${source.repository}/${source.revision}/${file}`,
    sha256,
  }));
}

/** Exactly the pinned files, each unchanged. Cargo would also use a build script or settings that lie beside them. */
async function isCheckedSource(dir, downloads) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { recursive: true, withFileTypes: true });
  } catch (_error) {
    return false;
  }
  const files = entries.filter((entry) => !entry.isDirectory());
  if (files.length !== downloads.length || !files.every((entry) => entry.isFile())) return false;
  for (const { file, sha256 } of downloads) {
    const filePath = path.join(dir, file);
    if (!fs.existsSync(filePath) || await hashFile(filePath) !== sha256) return false;
  }
  return true;
}

/** 24 small files from one server: a single refusal must not stop a build. A wrong checksum also gets another try. */
async function downloadWithRetry(entry, destination, download, wait) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await download(entry, destination);
    } catch (error) {
      if (attempt === DOWNLOAD_ATTEMPTS) throw error;
      console.warn(`${error.message} (try ${attempt} of ${DOWNLOAD_ATTEMPTS})`);
      await wait(attempt * 5000);
    }
  }
}

async function prepareSource({ dir = path.join(CRATE_DIR, 'vendor', 'tinyasr'), source = SOURCE, download = downloadFile, wait = delay } = {}) {
  const downloads = getSourceDownloads(source);
  if (await isCheckedSource(dir, downloads)) return dir;
  fs.mkdirSync(path.dirname(dir), { recursive: true });
  const staging = fs.mkdtempSync(path.join(path.dirname(dir), '.new-'));
  try {
    for (const entry of downloads) {
      const destination = path.join(staging, entry.file);
      fs.mkdirSync(path.dirname(destination), { recursive: true });
      await downloadWithRetry(entry, destination, download, wait);
    }
    if (!await isCheckedSource(staging, downloads)) {
      throw new Error('The source of TinyASR is not the one in tinyasr-source.json. Nothing was built.');
    }
    fs.rmSync(dir, { recursive: true, force: true });
    await renameWithRetry(staging, dir, fs);
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
  return dir;
}

/**
 * The compiler's flags come from here alone. A "target-cpu=native" in the settings of whoever builds would make a
 * program that ends at once on an older processor; the library itself looks at run time what the processor can do.
 */
function getCargoEnv(env = process.env, platform = process.platform) {
  const { RUSTFLAGS: _flags, CARGO_BUILD_RUSTFLAGS: _buildFlags, CARGO_BUILD_TARGET: _target, ...rest } = env;
  return {
    ...rest,
    // Overrides every other source of flags. The program keeps no path of this computer.
    CARGO_ENCODED_RUSTFLAGS: `--remap-path-prefix=${CRATE_DIR}=tinyasr-cli`,
    CARGO_TARGET_DIR: path.join(CRATE_DIR, 'target'),
    ...(platform === 'darwin' ? { MACOSX_DEPLOYMENT_TARGET: MACOS_DEPLOYMENT_TARGET } : {}),
  };
}

function runCargo(args, { cargo = 'cargo', run = execFileSync } = {}) {
  run(cargo, [...args, '--offline', '--locked', '--target', getTarget()], { cwd: CRATE_DIR, stdio: 'inherit', env: getCargoEnv() });
}

function getTarget(platform = process.platform) {
  if (!TARGETS[platform]) throw new Error(`tinyasr-cli is not built for ${platform}`);
  return TARGETS[platform];
}

/** Returns the path of the program. */
async function buildTinyAsrCli(options) {
  await prepareSource();
  runCargo(['build', '--release'], options);
  return path.join(CRATE_DIR, 'target', getTarget(), 'release', getTinyAsrCliName());
}

/** Builds the program and puts it beside the other bundled ones, with the file that says what it must be. */
async function stageTinyAsrCli(binDir, options) {
  console.log('[TinyASR] Building tinyasr-cli...');
  const built = await buildTinyAsrCli(options);
  fs.mkdirSync(binDir, { recursive: true });
  const staged = path.join(binDir, getTinyAsrCliName());
  fs.copyFileSync(built, staged);
  finishStagedBinary(staged);
  assertTinyAsrCliArchitecture(staged, process.platform);
  writeTinyAsrIntegrityManifest(binDir);
  console.log(`✓ tinyasr-cli ready at ${staged}\n`);
  return staged;
}

/** What the program is made from, for the manifest that finds stale resources. */
function getTinyAsrCliInputs() {
  const files = ['Cargo.toml', 'Cargo.lock', 'rust-toolchain.toml', 'tinyasr-source.json',
    ...fs.readdirSync(path.join(CRATE_DIR, 'src')).map((name) => `src/${name}`)];
  return Object.fromEntries(files.toSorted().map((file) => [
    file,
    // Git may write other line ends on Windows; they change nothing.
    hashString(fs.readFileSync(path.join(CRATE_DIR, file), 'utf8').replaceAll('\r\n', '\n')),
  ]));
}

async function main(command) {
  if (command === 'source') return void await prepareSource();
  if (command === 'build') return void console.log(await buildTinyAsrCli());
  if (command !== 'test') throw new Error('usage: node build/tinyasr-cli.js source|test|build');
  await prepareSource();
  runCargo(['test']);
}

if (require.main === module) {
  main(process.argv[2]).catch((error) => {
    console.error(`tinyasr-cli: ${error.message}`);
    process.exit(1);
  });
}

module.exports = {
  buildTinyAsrCli,
  getCargoEnv,
  getSourceDownloads,
  getTinyAsrCliInputs,
  prepareSource,
  stageTinyAsrCli,
};
