#!/usr/bin/env node
'use strict';

/**
 * Checks that a built package holds the app's own code of this checkout: app.asar, backend/ and legal/.
 * On the system it was built for, it also loads every backend module with the packaged Python.
 *
 *   node scripts/verify-packaged-app-code.js --resources dist/win-unpacked/resources
 */

const path = require('node:path');
const {
  assertPackagedBackendLoads,
  describePackagedAppCodeProblems,
  findPackagedAppCodeProblemsInDir,
} = require('./lib/packaged-app-code');

function main(argv = process.argv.slice(2)) {
  if (argv.length !== 2 || argv[0] !== '--resources' || !argv[1]) {
    throw new Error('Usage: node scripts/verify-packaged-app-code.js --resources <dir>');
  }
  const resourcesDir = path.resolve(argv[1]);
  const problems = findPackagedAppCodeProblemsInDir(resourcesDir);
  if (problems.length > 0) throw new Error(describePackagedAppCodeProblems(problems));
  const python = process.platform === 'win32' ? ['python', 'python.exe'] : ['python', 'bin', 'python3'];
  const loaded = assertPackagedBackendLoads({
    pythonPath: path.join(resourcesDir, ...python),
    backendDir: path.join(resourcesDir, 'backend'),
  });
  console.log(`[verify-packaged-app-code] OK: ${resourcesDir} (${loaded})`);
}

if (require.main === module) {
  try {
    main();
  } catch (error) {
    console.error(`[verify-packaged-app-code] ERROR: ${error.message}`);
    process.exitCode = 1;
  }
}

module.exports = { main };
