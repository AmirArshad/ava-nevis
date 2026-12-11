'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  SPONSORS_URL,
  SPONSORS_LINK_LABEL,
  shouldShowSponsorsLink,
} = require('../../src/renderer/sponsors-link-helpers');
const {
  isTrustedExternalUrl,
  resolveExternalUrl,
} = require('../../src/main-process/url-and-legal-helpers');

test('shouldShowSponsorsLink allows direct and flathub builds only', () => {
  assert.equal(shouldShowSponsorsLink({
    distributionMode: 'direct',
    isStoreBuild: false,
    storeChannel: 'direct',
    allowsRuntimeCodeDownload: true,
    allowsSelfUpdate: true,
  }), true);

  assert.equal(shouldShowSponsorsLink({
    distributionMode: 'direct',
    isStoreBuild: false,
  }), true);

  assert.equal(shouldShowSponsorsLink({
    distributionMode: 'store',
    isStoreBuild: true,
    storeChannel: 'flathub',
    allowsRuntimeCodeDownload: false,
    allowsSelfUpdate: false,
  }), true);

  // Case/whitespace tolerant for valid channels
  assert.equal(shouldShowSponsorsLink({
    distributionMode: ' DIRECT ',
    isStoreBuild: false,
    storeChannel: ' Direct ',
  }), true);
  assert.equal(shouldShowSponsorsLink({
    distributionMode: 'STORE',
    isStoreBuild: true,
    storeChannel: ' Flathub ',
  }), true);
});

test('shouldShowSponsorsLink hides link in microsoft-store, mac-app-store, unknown channels, and missing mode (fail-closed)', () => {
  assert.equal(shouldShowSponsorsLink({
    distributionMode: 'store',
    isStoreBuild: true,
    storeChannel: 'microsoft-store',
  }), false);

  assert.equal(shouldShowSponsorsLink({
    distributionMode: 'store',
    isStoreBuild: true,
    storeChannel: 'mac-app-store',
  }), false);

  assert.equal(shouldShowSponsorsLink({
    distributionMode: 'store',
    isStoreBuild: true,
    storeChannel: 'unknown-store',
  }), false);

  assert.equal(shouldShowSponsorsLink({
    distributionMode: 'store',
    isStoreBuild: true,
    storeChannel: 'snap-store',
  }), false);

  assert.equal(shouldShowSponsorsLink({
    distributionMode: 'store',
    isStoreBuild: true,
  }), false);

  // Contradictory flags fail closed
  assert.equal(shouldShowSponsorsLink({
    distributionMode: 'direct',
    isStoreBuild: true,
    storeChannel: 'microsoft-store',
  }), false);

  assert.equal(shouldShowSponsorsLink({
    distributionMode: 'direct',
    isStoreBuild: false,
    storeChannel: 'microsoft-store',
  }), false);

  assert.equal(shouldShowSponsorsLink({
    distributionMode: 'unknown',
    isStoreBuild: false,
  }), false);

  assert.equal(shouldShowSponsorsLink(null), false);
  assert.equal(shouldShowSponsorsLink(undefined), false);
  assert.equal(shouldShowSponsorsLink({}), false);
  assert.equal(shouldShowSponsorsLink('direct'), false);
  assert.equal(shouldShowSponsorsLink(42), false);
});

test('GitHub Sponsors allowlist accepts exact URL only and rejects variants', () => {
  assert.equal(SPONSORS_URL, 'https://github.com/sponsors/AmirArshad');
  assert.equal(SPONSORS_LINK_LABEL, 'Support AvaNevis');
  assert.equal(isTrustedExternalUrl(SPONSORS_URL), true);
  assert.equal(resolveExternalUrl(SPONSORS_URL), SPONSORS_URL);

  const rejectedUrls = [
    'https://github.com/sponsors/other-user',
    'https://github.com/sponsors/amirarshad',
    'https://github.com/sponsors/AmirArshad/',
    'https://github.com/sponsors/AmirArshad/sponsorships',
    'https://github.com/sponsors/AmirArshad?frequency=recurring',
    'https://github.com/sponsors/AmirArshad?',
    'https://github.com/sponsors/AmirArshad#tiers',
    'https://github.com/sponsors/AmirArshad#',
    'http://github.com/sponsors/AmirArshad',
    'https://evil.github.com/sponsors/AmirArshad',
    'https://github.com:8443/sponsors/AmirArshad',
    'https://user@github.com/sponsors/AmirArshad',
    'https://github.com/sponsors/AmirArshad/..%2Fother',
  ];

  for (const url of rejectedUrls) {
    assert.equal(isTrustedExternalUrl(url), false, `Expected sponsors URL variant to be rejected: ${url}`);
    assert.equal(resolveExternalUrl(url), null, `Expected resolveExternalUrl to return null: ${url}`);
  }
});

test('index.html footer sponsors link is hidden by default and points to the allowlisted exact URL', () => {
  const repoRoot = path.join(__dirname, '..', '..');
  const html = fs.readFileSync(path.join(repoRoot, 'src', 'renderer', 'index.html'), 'utf8');

  const containerMatch = html.match(/<span[^>]*id="app-footer-sponsors"[^>]*>/);
  assert.ok(containerMatch, 'Expected #app-footer-sponsors container in index.html');
  assert.match(containerMatch[0], /\bhidden\b/, 'Expected #app-footer-sponsors to be hidden by default');

  const linkMatch = html.match(/<a\b[^>]*id="app-footer-sponsors-link"[^>]*>([\s\S]*?)<\/a>/);
  assert.ok(linkMatch, 'Expected #app-footer-sponsors-link anchor in index.html');
  assert.match(linkMatch[0], /href="https:\/\/github\.com\/sponsors\/AmirArshad"/);
  assert.match(linkMatch[0], /target="_blank"/);
  assert.match(linkMatch[0], /rel="noopener noreferrer"/);
  assert.equal(linkMatch[1].trim(), SPONSORS_LINK_LABEL);

  const fundingYml = fs.readFileSync(path.join(repoRoot, '.github', 'FUNDING.yml'), 'utf8');
  assert.match(fundingYml, /^github:\s*\[AmirArshad\]\s*$/m);
});
