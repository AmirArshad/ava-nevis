'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  appsWithoutDeveloperId,
  evaluateMacSigningIdentity,
  AD_HOC_IDENTITY,
} = require('../../scripts/check-mac-signing-identity');

test('an ad-hoc pin plus real signing credentials fails the build loudly', () => {
  for (const key of ['CSC_LINK', 'CSC_NAME', 'APPLE_TEAM_ID', 'APPLE_API_KEY', 'APPLEID', 'CSC_KEY_PASSWORD']) {
    const result = evaluateMacSigningIdentity({
      identity: AD_HOC_IDENTITY,
      env: { [key]: 'configured' },
    });
    assert.equal(result.ok, false, `${key} must trip the guard`);
    assert.match(result.reason, /ad-hoc/i);
    assert.match(result.reason, /Gatekeeper/);
    assert.ok(result.credentials.includes(key));
  }
});

test('blank credential values are not treated as configured', () => {
  const result = evaluateMacSigningIdentity({
    identity: AD_HOC_IDENTITY,
    env: { CSC_LINK: '   ', CSC_NAME: '' },
  });
  assert.equal(result.ok, true);
  assert.deepEqual(result.credentials, []);
});

test('a real Developer ID identity is never blocked', () => {
  const result = evaluateMacSigningIdentity({
    identity: 'Developer ID Application: AvaNevis (TEAMID)',
    env: { CSC_LINK: 'configured' },
  });
  assert.equal(result.ok, true);
});

test('the ad-hoc override escape hatch is explicit', () => {
  const result = evaluateMacSigningIdentity({
    identity: AD_HOC_IDENTITY,
    env: { CSC_LINK: 'configured', AVANEVIS_ALLOW_ADHOC_MAC_SIGNING: '1' },
  });
  assert.equal(result.ok, true);
});

test('a build with a certificate is refused when an app came out without a Developer ID signature', () => {
  const dist = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-signed-'));
  try {
    assert.deepEqual(appsWithoutDeveloperId(dist), ['no app in dist/']);
    fs.mkdirSync(path.join(dist, 'mac-arm64', 'AvaNevis.app'), { recursive: true });
    const app = path.join('mac-arm64', 'AvaNevis.app');
    assert.deepEqual(appsWithoutDeveloperId(dist, () => 'Signature=adhoc\nTeamIdentifier=not set\n'), [app]);
    assert.deepEqual(appsWithoutDeveloperId(dist, () => 'Authority=Apple Development: Someone\n'), [app]);
    assert.deepEqual(appsWithoutDeveloperId(dist, () => 'Format=app\nAuthority=Developer ID Application: Someone (TEAM)\n'), []);
  } finally {
    fs.rmSync(dist, { recursive: true, force: true });
  }
});
