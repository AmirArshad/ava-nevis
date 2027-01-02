#!/usr/bin/env node
'use strict';

// Checks the packaged tinyasr-cli: the right program, unchanged since it was built or signed, and one that starts.
//
//   node scripts/verify-tinyasr-packaging.js --resources <folder>

const { spawnSync } = require('node:child_process');
const { inspectPackagedTinyAsrCli } = require('../build/shared/tinyasr-cli-integrity');

function verifyTinyAsrPackaging(resourcesPath, { platform = process.platform, run = spawnSync } = {}) {
  const inspection = inspectPackagedTinyAsrCli({ platform, resourcesPath });
  if (!inspection.ok) {
    throw new Error(`The packaged TinyASR program is not usable (${inspection.reason}): ${inspection.detail || inspection.cliPath}`);
  }
  // Without arguments it says how to use it, with its own exit code. No model is needed for that.
  const result = run(inspection.cliPath, [], { encoding: 'utf8', timeout: 60000, windowsHide: true });
  let answer = null;
  try {
    answer = JSON.parse(result.stdout);
  } catch (_error) {
    // Reported below.
  }
  if (result.status !== 2 || answer?.success !== false || answer.code !== 'usage') {
    throw new Error(`The packaged TinyASR program does not start (exit ${result.status}): ${result.error?.message || result.stderr || result.stdout}`);
  }
  return inspection.cliPath;
}

if (require.main === module) {
  const [option, resourcesPath, ...rest] = process.argv.slice(2);
  if (option !== '--resources' || !resourcesPath || rest.length > 0) {
    console.error('usage: node scripts/verify-tinyasr-packaging.js --resources <folder>');
    process.exit(2);
  }
  try {
    console.log(`TinyASR program verified: ${verifyTinyAsrPackaging(resourcesPath)}`);
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
}

module.exports = { verifyTinyAsrPackaging };
