#!/usr/bin/env node
'use strict';

/**
 * Puts the notes of docs/releases/vX.Y.Z.md for one system into its latest*.yml, where the app reads them.
 *
 *   node scripts/update-notes.js              # checks the notes of the version in package.json and prints all three texts
 *   node scripts/update-notes.js --built dist # checks that the update file in dist/ carries them
 *
 * electron-builder calls it before it packs (`beforePack` in package.json). There, notes that are missing or not in the
 * layout are only named, so that a version without notes can be built. A release runs both checks above, which fail.
 */

const fs = require('node:fs');
const path = require('node:path');
const { isDeepStrictEqual } = require('node:util');
const { findReleaseNotesProblems, readReleaseNotes, toUpdateFileInfo } = require('../src/main/updater/release-notes');

const ROOT = path.join(__dirname, '..');
const UPDATE_FILES = { win32: 'latest.yml', darwin: 'latest-mac.yml', linux: 'latest-linux.yml' };

/** The information for the update file of each system. Throws when the notes are missing or not in the layout. */
function readUpdateFileInfos(version, notesDir = path.join(ROOT, 'docs', 'releases')) {
  const file = path.join(notesDir, `v${version}.md`);
  if (!fs.existsSync(file)) throw new Error(`There are no release notes: ${file}`);
  const text = fs.readFileSync(file, 'utf8');
  const problems = findReleaseNotesProblems(text);
  if (problems.length) throw new Error(`The app cannot show ${file}:\n  ${problems.join('\n  ')}\nSee docs/releases/README.md.`);
  return Object.fromEntries(Object.keys(UPDATE_FILES).map((platform) => [platform, toUpdateFileInfo(readReleaseNotes(text, platform))]));
}

/** @param {import('app-builder-lib').BeforePackContext} context */
async function beforePack({ electronPlatformName, packager }, notesDir) {
  try {
    packager.config.releaseInfo = readUpdateFileInfos(packager.appInfo.version, notesDir)[electronPlatformName];
  } catch (error) {
    console.warn(`[update-notes] The update file gets no notes. ${error.message}`);
  }
}

function checkUpdateFiles(distDir, infos) {
  const yaml = require('js-yaml');
  const found = Object.entries(UPDATE_FILES).filter(([, name]) => fs.existsSync(path.join(distDir, name)));
  if (!found.length) throw new Error(`There is no update file in ${distDir}`);
  for (const [platform, name] of found) {
    const { releaseNotes, vendor } = yaml.load(fs.readFileSync(path.join(distDir, name), 'utf8'));
    if (!isDeepStrictEqual({ releaseNotes, ...(vendor ? { vendor } : {}) }, infos[platform])) {
      throw new Error(`${name} does not carry the release notes`);
    }
    console.log(`[update-notes] OK: ${name}`);
  }
}

function main([option, distDir] = process.argv.slice(2)) {
  const infos = readUpdateFileInfos(require('../package.json').version);
  if (option === '--built' && distDir) return checkUpdateFiles(distDir, infos);
  if (option) throw new Error('Usage: node scripts/update-notes.js [--built <dir>]');
  for (const [platform, info] of Object.entries(infos)) {
    console.log(`===== ${UPDATE_FILES[platform]}\n${info.releaseNotes}\n\n--- Show all changes\n${info.vendor?.allChanges || '(nothing)'}\n`);
  }
}

if (require.main === module) {
  try {
    main();
  } catch (error) {
    console.error(`[update-notes] ERROR: ${error.message}`);
    process.exitCode = 1;
  }
}

module.exports = { beforePack, checkUpdateFiles, default: beforePack, readUpdateFileInfos };
