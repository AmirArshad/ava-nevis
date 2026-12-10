#!/usr/bin/env node
/**
 * Cross-platform entry for `npm run clean:windows-dev`. Runs
 * scripts/clean-windows-dev.ps1 on Windows and is a no-op elsewhere, so the
 * command is safe to run from macOS/Linux dev sessions too.
 */

const path = require('node:path');
const { spawnSync } = require('node:child_process');

if (process.platform !== 'win32') {
  console.log('clean:windows-dev: Windows only; nothing to do on this platform.');
  process.exit(0);
}

const script = path.join(__dirname, 'clean-windows-dev.ps1');
const result = spawnSync(
  'powershell.exe',
  ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script, ...process.argv.slice(2)],
  { stdio: 'inherit', shell: false },
);

if (result.error) {
  console.error(`clean:windows-dev: could not start PowerShell: ${result.error.message}`);
  process.exit(1);
}
process.exit(result.status ?? 1);
