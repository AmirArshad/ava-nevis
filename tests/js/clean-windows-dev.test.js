const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const PS1_PATH = path.join(REPO_ROOT, 'scripts', 'clean-windows-dev.ps1');
const JS_PATH = path.join(REPO_ROOT, 'scripts', 'clean-windows-dev.js');

test('clean-windows-dev.js is a safe exit-0 no-op off Windows', { skip: process.platform === 'win32' ? 'the script does its work on Windows' : false }, () => {
  const result = spawnSync(process.execPath, [JS_PATH], { cwd: REPO_ROOT, encoding: 'utf8' });
  assert.equal(result.status, 0);
  assert.match(result.stdout, /Windows only/);
});

test('clean-windows-dev.ps1 avoids PS 5.1 Remove-Item -Recurse on temp junctions and preserves installed tray entries', () => {
  const source = fs.readFileSync(PS1_PATH, 'utf8');
  // Never use Remove-Item -Recurse on $dir.FullName in %TEMP% (PS 5.1 follows NTFS junctions).
  assert.equal(/Remove-Item\s+-LiteralPath\s+\$dir\.FullName\s+-Recurse/i.test(source), false);
  assert.match(source, /function Remove-DirectorySafely/);
  assert.match(source, /\[System\.IO\.FileAttributes\]::ReparsePoint/);
  assert.match(source, /\[System\.IO\.Directory\]::Delete\(\$sub\.FullName,\s*\$false\)/);
  // Matches avanevis-* and guards $env:TEMP before enumerating.
  assert.match(source, /Test-Path -LiteralPath \$env:TEMP -PathType Container/);
  assert.match(source, /\$_\.Name -like 'avanevis-\*'/);
  // Expands Windows 11 Known Folder GUID prefixes for installed Program Files / LocalAppData apps.
  assert.match(source, /6D809377-6AF0-444B-8957-A3773F02200E/);
  assert.match(source, /F1B32785-6FBA-4FCF-9D55-7B8E7F157091/);
  // Scopes dev electron tray removal to this repository rather than all Electron projects.
  assert.match(source, /\$repoDevElectron/);
});
