'use strict';

// The app's own code as the installers hold it: a real app.asar, backend/ and legal/ of this checkout.

const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { stageLegalBundle } = require('../../../build/prepare-resources');
const { ASAR_PATHSPECS, listTrackedFiles } = require('../../../scripts/lib/packaged-app-code');

const REPO_ROOT = path.join(__dirname, '..', '..', '..');
let appAsar = null;

function copyTracked(pathspecs, targetDir) {
  for (const file of listTrackedFiles(REPO_ROOT, pathspecs)) {
    const target = path.join(targetDir, ...file.split('/'));
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(path.join(REPO_ROOT, file), target);
  }
}

/** Packs `sourceDir`. In a process of its own, because the packer only has an async call. */
function packAsar(sourceDir, asarPath) {
  const result = spawnSync(process.execPath, [
    '-e', "require('@electron/asar').createPackage(process.argv[1], process.argv[2])", sourceDir, asarPath,
  ], { cwd: REPO_ROOT, encoding: 'utf8' });
  if (result.status !== 0) throw new Error(`Could not pack ${sourceDir}: ${result.stderr || result.error}`);
}

/** Packs the app's files, without `leaveOut`. */
function buildAppAsar(leaveOut = []) {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-app-asar-'));
  try {
    copyTracked(ASAR_PATHSPECS, path.join(tempDir, 'app'));
    for (const file of leaveOut) fs.rmSync(path.join(tempDir, 'app', ...file.split('/')));
    packAsar(path.join(tempDir, 'app'), path.join(tempDir, 'app.asar'));
    return fs.readFileSync(path.join(tempDir, 'app.asar'));
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

function writePackagedAppCode(resourcesDir) {
  appAsar ||= buildAppAsar();
  copyTracked(['backend/*.py'], resourcesDir);
  const log = console.log;
  console.log = () => {};
  try {
    stageLegalBundle(path.join(resourcesDir, 'legal'));
  } finally {
    console.log = log;
  }
  fs.writeFileSync(path.join(resourcesDir, 'app.asar'), appAsar);
}

module.exports = { buildAppAsar, writePackagedAppCode };
