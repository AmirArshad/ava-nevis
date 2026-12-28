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

// The package.json of the archive is the one that electron-builder itself writes.
const PACK = `
const [sourceDir, asarPath, manifest] = process.argv.slice(1);
const { createTransformer } = require('app-builder-lib/out/fileTransformer');
(async () => {
  if (manifest) {
    const written = await createTransformer(process.cwd(), require('./package.json').build)(require('path').resolve('package.json'));
    const text = JSON.stringify({ ...JSON.parse(written), ...JSON.parse(manifest) }, null, 2);
    require('fs').writeFileSync(require('path').join(sourceDir, 'package.json'), text);
  }
  await require('@electron/asar').createPackage(sourceDir, asarPath);
})().catch((error) => { console.error(error); process.exitCode = 1; });
`;

/** Packs `sourceDir`. In a process of its own, because the packer only has an async call. */
function packAsar(sourceDir, asarPath, manifest) {
  const result = spawnSync(process.execPath, [
    '-e', PACK, sourceDir, asarPath, ...(manifest ? [JSON.stringify(manifest)] : []),
  ], { cwd: REPO_ROOT, encoding: 'utf8' });
  if (result.status !== 0) throw new Error(`Could not pack ${sourceDir}: ${result.stderr || result.error}`);
}

/** Packs the app's files, without `leaveOut` and with the values of `manifest` in package.json. */
function buildAppAsar(leaveOut = [], manifest = {}) {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-app-asar-'));
  try {
    copyTracked(ASAR_PATHSPECS, path.join(tempDir, 'app'));
    for (const file of leaveOut) fs.rmSync(path.join(tempDir, 'app', ...file.split('/')), { force: file === 'package.json' });
    packAsar(path.join(tempDir, 'app'), path.join(tempDir, 'app.asar'), leaveOut.includes('package.json') ? null : manifest);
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
