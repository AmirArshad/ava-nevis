#!/usr/bin/env node
'use strict';

/**
 * Checks that latest.yml states the size and SHA-512 of the Windows installer beside it.
 *
 *   node scripts/verify-windows-update-metadata.js          # dist/
 *   node scripts/verify-windows-update-metadata.js <dir>
 */

const path = require('node:path');
const { version } = require('../package.json');
const { assertUpdateMetadata } = require('./lib/update-metadata');

function main([distDir = path.join(__dirname, '..', 'dist')] = process.argv.slice(2)) {
  const installer = path.join(distDir, `AvaNevis-Setup-${version}.exe`);
  assertUpdateMetadata(distDir, 'latest.yml', installer);
  console.log(`[verify-windows-update-metadata] OK: ${installer}`);
}

if (require.main === module) {
  try {
    main();
  } catch (error) {
    console.error(`[verify-windows-update-metadata] ERROR: ${error.message}`);
    process.exitCode = 1;
  }
}

module.exports = { main };
