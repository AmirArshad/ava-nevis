'use strict';

/**
 * Recursively syntax-check every JavaScript file under src/ (including src/renderer/),
 * scripts/ and build/, so a new file needs no list. build/resources is made by the build.
 */

const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { collectFiles } = require('./lib/js-source');

const ROOT = path.resolve(__dirname, '..');
const SOURCE_DIRS = ['src', 'scripts', 'build'];

const files = SOURCE_DIRS
  .flatMap((dir) => collectFiles(ROOT, dir, new Set(['.js', '.cjs', '.mjs']), ['build/resources']))
  .map((file) => path.join(ROOT, file));

const requiredRelative = [
  'src/renderer/recording-state-helpers.js',
  'src/renderer/update-notification-helpers.js',
  'src/renderer/history-detail-helpers.js',
  'scripts/run-js-tests.js',
  'build/prepare-resources.js',
];

const relativeFiles = files.map((filePath) => path.relative(ROOT, filePath).split(path.sep).join('/'));
for (const required of requiredRelative) {
  if (!relativeFiles.includes(required)) {
    console.error(`Syntax glob missed required file: ${required}`);
    process.exit(1);
  }
}

function checkFileSyntax(filePath) {
  return new Promise((resolve) => {
    execFile(process.execPath, ['--check', filePath], { encoding: 'utf8' }, (error, stdout, stderr) => {
      resolve({
        filePath,
        ok: !error,
        stdout: stdout || '',
        stderr: stderr || (error && !stderr ? `${error.message}\n` : ''),
      });
    });
  });
}

async function main() {
  const concurrency = Math.max(1, Math.min(8, typeof os.availableParallelism === 'function' ? os.availableParallelism() : 4));
  const results = new Array(files.length);
  let nextIndex = 0;

  const workers = Array.from({ length: Math.min(concurrency, files.length) }, async () => {
    while (true) {
      const index = nextIndex;
      nextIndex += 1;
      if (index >= files.length) {
        return;
      }
      results[index] = await checkFileSyntax(files[index]);
    }
  });

  await Promise.all(workers);

  let failed = 0;
  for (const result of results) {
    if (!result.ok) {
      failed += 1;
      const relative = path.relative(ROOT, result.filePath).split(path.sep).join('/');
      process.stderr.write(`Syntax check failed: ${relative}\n`);
      if (result.stderr) {
        process.stderr.write(result.stderr);
      }
      if (result.stdout) {
        process.stderr.write(result.stdout);
      }
    }
  }

  if (failed > 0) {
    console.error(`node --check failed for ${failed} file(s) under ${SOURCE_DIRS.join('/, ')}/`);
    process.exitCode = 1;
    return;
  }

  console.log(`Checked ${files.length} JavaScript file(s) under ${SOURCE_DIRS.join('/, ')}/`);
}

main().catch((error) => {
  console.error(error && error.message ? error.message : String(error));
  process.exit(1);
});
