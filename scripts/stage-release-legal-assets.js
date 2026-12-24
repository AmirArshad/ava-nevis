#!/usr/bin/env node
/**
 * Download FFmpeg corresponding source and stage files for GitHub Releases.
 * Used by .github/workflows/build-release.yml (no application code changes).
 */

const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const AdmZip = require('adm-zip');
const { stageLegalBundle, stageFfmpegSourceArchive } = require('../build/prepare-resources');

const REPO_ROOT = path.join(__dirname, '..');
const OUTPUT_DIR = process.env.RELEASE_LEGAL_DIR
  ? path.resolve(process.env.RELEASE_LEGAL_DIR)
  : path.join(REPO_ROOT, 'release-legal');

function createLegalBundleZip(legalDir, version, outputDir = OUTPUT_DIR) {
  const zipPath = path.join(outputDir, `avanevis-legal-${version}.zip`);
  const zip = new AdmZip();

  // Includes subfolders: the Speakrs model-pack attribution and licenses live in one.
  zip.addLocalFolder(legalDir);
  zip.writeZip(zipPath);
  return zipPath;
}

async function stageSourceWithRetry(legalDir, { stage = stageFfmpegSourceArchive, delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms)) } = {}) {
  const attempts = 3;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      return await stage(legalDir);
    } catch (error) {
      if (attempt === attempts) throw error;
      console.warn(`FFmpeg source staging failed (attempt ${attempt}/${attempts}): ${error.message}; retrying`);
      await delay(attempt * 5000);
    }
  }
}

function stagePackageList(legalDir, { repoRoot = REPO_ROOT, run = execFileSync } = {}) {
  run(process.execPath, [path.join(repoRoot, 'scripts', 'generate-python-sbom.js')], { cwd: repoRoot, stdio: 'inherit' });
  fs.copyFileSync(
    path.join(repoRoot, 'legal', 'PYTHON-BUNDLED-PACKAGES.md'),
    path.join(legalDir, 'PYTHON-BUNDLED-PACKAGES.md'),
  );
}

async function main() {
  const rawVersion = process.env.RELEASE_VERSION || require(path.join(REPO_ROOT, 'package.json')).version;
  const version = String(rawVersion).replace(/^v/, '');

  fs.mkdirSync(OUTPUT_DIR, { recursive: true });

  const legalDir = path.join(OUTPUT_DIR, 'legal');
  fs.mkdirSync(legalDir, { recursive: true });

  stageLegalBundle(legalDir);

  stagePackageList(legalDir);

  const sourceArchive = await stageSourceWithRetry(legalDir);
  const bundleZip = createLegalBundleZip(legalDir, version);

  console.log('Release legal assets ready:');
  console.log(`  ${sourceArchive}`);
  console.log(`  ${bundleZip}`);
  console.log(`  ${path.join(legalDir, 'THIRD_PARTY_NOTICES.md')}`);
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error.message);
    process.exit(1);
  });
}

module.exports = { createLegalBundleZip, main, stagePackageList, stageSourceWithRetry };
