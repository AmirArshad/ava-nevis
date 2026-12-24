'use strict';

const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const INHERIT_ENTITLEMENTS = path.join(__dirname, 'entitlements.mac.inherit.plist');

/**
 * Makes a copied native binary ready to ship: executable, without debug symbols, and on macOS signed
 * ad hoc with the inherit entitlements, so it can use the permissions of the app. electron-builder
 * signs it again for distribution. Windows needs none of this.
 */
function finishStagedBinary(binaryPath, { platform = process.platform, run = execFileSync } = {}) {
  if (platform === 'win32') {
    return;
  }
  fs.chmodSync(binaryPath, 0o755);

  console.log('  Stripping debug symbols...');
  try {
    const beforeSize = fs.statSync(binaryPath).size;
    run('strip', [binaryPath], { stdio: 'inherit' });
    const afterSize = fs.statSync(binaryPath).size;
    const reduction = ((beforeSize - afterSize) / beforeSize * 100).toFixed(1);
    console.log(`  → Stripped: ${(beforeSize / 1024).toFixed(0)}KB → ${(afterSize / 1024).toFixed(0)}KB (${reduction}% reduction)`);
  } catch (stripError) {
    console.log('  → Strip failed (non-critical):', stripError.message);
  }

  if (platform !== 'darwin') {
    return;
  }
  const name = path.basename(binaryPath);
  console.log(`  Signing ${name} with inherit entitlements...`);
  try {
    run('codesign', [
      '--force', '--options', 'runtime', '--entitlements', INHERIT_ENTITLEMENTS, '--sign', '-', binaryPath,
    ], { stdio: 'inherit' });
    console.log(`  → ${name} signed with inherit entitlements`);
  } catch (signError) {
    console.log('  → Signing failed (may still work if electron-builder signs it):', signError.message);
  }
}

module.exports = { finishStagedBinary };
