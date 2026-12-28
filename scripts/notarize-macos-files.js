'use strict';

/**
 * The files of a macOS release around the one request to Apple.
 *
 * Only the DMG goes to Apple, after electron-builder has ended. Until Apple has accepted it, neither the DMG nor
 * the ZIP for automatic updates may look finished, so both wait in dist/not-notarized/. The app then gets its
 * ticket and the ZIP is made again with it. scripts/notarize-macos-dmg.sh runs these steps.
 */

const fs = require('node:fs');
const path = require('node:path');
const { setUpdateEntry } = require('./lib/update-metadata');

const WAITING_DIR_NAME = 'not-notarized';
const UPDATE_FILE = 'latest-mac.yml';
const RELEASE_FILE = /^AvaNevis-Setup-.+\.(dmg|zip)(\.blockmap)?$/;

function releaseFiles(dir) {
  return fs.readdirSync(dir).filter((name) => RELEASE_FILE.test(name));
}

/** Moves the DMG, the ZIP, their block maps and the update file out of dist/. Returns the folder where they wait. */
function setAsideUntilNotarized(distDir) {
  const names = releaseFiles(distDir);
  for (const extension of ['.dmg', '.zip']) {
    if (!names.some((name) => name.endsWith(extension))) throw new Error(`The build left no ${extension} in ${distDir}`);
  }
  const waitingDir = path.join(distDir, WAITING_DIR_NAME);
  fs.rmSync(waitingDir, { recursive: true, force: true });
  fs.mkdirSync(waitingDir);
  for (const name of [UPDATE_FILE, ...names]) fs.renameSync(path.join(distDir, name), path.join(waitingDir, name));
  return waitingDir;
}

/** Moves the finished files into dist/, the update file last. */
function moveToDist(waitingDir, distDir) {
  for (const name of [...releaseFiles(waitingDir), UPDATE_FILE]) {
    fs.renameSync(path.join(waitingDir, name), path.join(distDir, name));
  }
  fs.rmSync(waitingDir, { recursive: true, force: true });
}

/**
 * Makes the ZIP for automatic updates again from the app, which has its ticket now, with its block map and its
 * entry in latest-mac.yml. The archive comes from electron-builder's own function with the options that its
 * ArchiveTarget uses. The old ZIP stays until the new one and its block map are complete.
 */
async function rebuildUpdateZip({ appPath, zipPath, updateFilePath }) {
  /* eslint-disable global-require */
  const { Platform } = require('app-builder-lib');
  const { archive, shouldPreserveSymlinks } = require('app-builder-lib/out/targets/archive');
  const { buildBlockMap } = require('app-builder-lib/out/targets/blockmap/blockmap');
  const { build } = require('../package.json');
  /* eslint-enable global-require */
  for (const needed of [appPath, zipPath, updateFilePath]) {
    if (!fs.existsSync(needed)) throw new Error(`rebuildUpdateZip: ${needed} is missing`);
  }
  const zipName = path.basename(zipPath);
  const newDir = fs.mkdtempSync(path.join(path.dirname(zipPath), 'new-zip-'));
  try {
    const newZip = path.join(newDir, zipName);
    await archive('zip', newZip, appPath, {
      compression: build.mac.compression || build.compression || 'normal',
      withoutDir: false,
      preserveSymlinks: shouldPreserveSymlinks(Platform.MAC),
    });
    const info = await buildBlockMap(newZip, 'gzip', `${newZip}.blockmap`);
    fs.renameSync(newZip, zipPath);
    fs.renameSync(`${newZip}.blockmap`, `${zipPath}.blockmap`);
    if (!setUpdateEntry(updateFilePath, zipName, info)) {
      throw new Error(`${path.basename(updateFilePath)} has no entry for ${zipName}`);
    }
    return info;
  } finally {
    fs.rmSync(newDir, { recursive: true, force: true });
  }
}

/** After Apple's ticket is on the DMG and on the app: everything that states the bytes of the two files. */
async function finishNotarizedRelease({ distDir, appPath, dmgPath }) {
  // Loaded here, because that script loads this one.
  // eslint-disable-next-line global-require
  const { refreshMacDmgUpdateMetadata } = require('./check-mac-signing-identity');
  const releaseDir = path.dirname(dmgPath);
  const updateFilePath = path.join(releaseDir, UPDATE_FILE);
  const zipPath = dmgPath.replace(/\.dmg$/, '.zip');
  await refreshMacDmgUpdateMetadata({ dmgPath, latestMacYmlPath: updateFilePath });
  console.log(`Making the update ZIP again with the stapled app: ${zipPath}`);
  const { size } = await rebuildUpdateZip({ appPath, zipPath, updateFilePath });
  console.log(`Update ZIP, block map and ${UPDATE_FILE} replaced (${size} bytes).`);
  if (path.basename(releaseDir) === WAITING_DIR_NAME) moveToDist(releaseDir, distDir);
}

module.exports = { finishNotarizedRelease, rebuildUpdateZip, setAsideUntilNotarized, WAITING_DIR_NAME };

if (require.main === module) {
  const [distDir, appPath, dmgPath] = process.argv.slice(2);
  finishNotarizedRelease({ distDir, appPath, dmgPath }).catch((error) => {
    console.error(error?.stack || String(error));
    process.exit(1);
  });
}
