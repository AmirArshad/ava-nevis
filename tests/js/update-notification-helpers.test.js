'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { readAppSource, readStyles } = require('./renderer-source-helpers');

const {
  RAIL_UPDATE_RING_CIRCUMFERENCE,
  buildUpdateViewModel,
  formatStoreUpdatesDescription,
  formatUpdateBytes,
  formatUpdateLastChecked,
  formatUpdateModeLabel,
  UPDATE_SWITCH_TEXTS,
  formatUpdateSpeed,
  isTrustedUpdateDownloadUrl,
  renderSafeReleaseNotes,
  shouldAcceptUpdateState,
  shouldAutoSurfaceUpdatePopover,
} = require('../../src/renderer/update-notification-helpers');

const UPDATE_DOWNLOAD_BASE = 'https://github.com/AmirArshad/ava-nevis/releases/download';

function avanevisInstallerUrl(version) {
  return `${UPDATE_DOWNLOAD_BASE}/v${version}/AvaNevis-Setup-${version}.exe`;
}

function makeBaseState(overrides = {}) {
  return {
    seq: 1,
    status: 'idle',
    mode: 'in-app',
    currentVersion: '2.12.0',
    availableVersion: null,
    releaseDate: null,
    releaseNotes: null,
    releaseUrl: null,
    downloadUrl: null,
    installerName: null,
    manualPackageKind: null,
    manualInstallCommand: null,
    progress: null,
    autoDownload: false,
    installOnNextQuit: false,
    lastCheckedAt: null,
    manualCheck: false,
    error: null,
    ...overrides,
  };
}

test('isTrustedUpdateDownloadUrl accepts only trusted GitHub repo release links', () => {
  assert.equal(isTrustedUpdateDownloadUrl(avanevisInstallerUrl('3.0.0')), true);
  assert.equal(
    isTrustedUpdateDownloadUrl('https://github.com/AmirArshad/ava-nevis/releases/latest'),
    true,
  );
  assert.equal(isTrustedUpdateDownloadUrl('http://example.com/installer.exe'), false);
  assert.equal(isTrustedUpdateDownloadUrl('https://example.com/AvaNevis-Setup-3.0.0.exe'), false);
  assert.equal(isTrustedUpdateDownloadUrl('https://github.com/electron/electron/releases/latest'), false);
  assert.equal(isTrustedUpdateDownloadUrl('https://github.com/AmirArshad/ava-nevis-malicious/releases/latest'), false);
  assert.equal(isTrustedUpdateDownloadUrl('https://github.com.evil.tld/AmirArshad/ava-nevis/releases/latest'), false);
  assert.equal(isTrustedUpdateDownloadUrl('https://github.com/AmirArshad/ava-nevis/..'), false);
  assert.equal(isTrustedUpdateDownloadUrl('https://github.com/AmirArshad/ava-nevis/..%2fevil/repo'), false);
  assert.equal(isTrustedUpdateDownloadUrl('https://github.com/AmirArshad/ava-nevis/%2e%2e%2fevil/repo'), false);
  assert.equal(isTrustedUpdateDownloadUrl('https://evil:pass@github.com/AmirArshad/ava-nevis/releases/latest'), false);
  assert.equal(isTrustedUpdateDownloadUrl('https://github.com:8443/AmirArshad/ava-nevis/releases/latest'), false);
  assert.equal(isTrustedUpdateDownloadUrl('mailto:updates@example.com'), false);
  assert.equal(isTrustedUpdateDownloadUrl('/local/installer.exe'), false);
});

test('shouldAcceptUpdateState enforces strictly monotonic seq numbers', () => {
  assert.equal(shouldAcceptUpdateState(-1, { seq: 0 }), true);
  assert.equal(shouldAcceptUpdateState(0, { seq: 1 }), true);
  assert.equal(shouldAcceptUpdateState(5, { seq: 5 }), false);
  assert.equal(shouldAcceptUpdateState(5, { seq: 4 }), false);
  assert.equal(shouldAcceptUpdateState(5, null), false);
  assert.equal(shouldAcceptUpdateState(5, {}), false);
});

test('formatters format bytes, speed, relative last-checked time, and update mode', () => {
  assert.equal(formatUpdateBytes(0), '0 B');
  assert.equal(formatUpdateBytes(-10), '0 B');
  assert.equal(formatUpdateBytes(512), '512 B');
  assert.equal(formatUpdateBytes(912 * 1000), '912 KB');
  assert.equal(formatUpdateBytes(48.2 * 1000 * 1000), '48.2 MB');
  assert.equal(formatUpdateBytes(1.2 * 1000 * 1000 * 1000), '1.2 GB');
  assert.deepEqual([999, 999_499, 999_999, 999_949_999, 999_999_999, 5e12].map(formatUpdateBytes), ['999 B', '999 KB', '1.0 MB', '999.9 MB', '1.0 GB', '5000.0 GB']);

  assert.equal(formatUpdateSpeed(0), '');
  assert.equal(formatUpdateSpeed(-1), '');
  assert.equal(formatUpdateSpeed(6.4 * 1000 * 1000), '6.4 MB/s');

  const now = Date.parse('2026-11-20T15:00:00.000Z');
  assert.equal(formatUpdateLastChecked(null, now), 'Never');
  assert.equal(formatUpdateLastChecked('invalid-date', now), 'Never');
  assert.equal(formatUpdateLastChecked('2026-11-20T14:59:30.000Z', now), 'Just now');
  assert.equal(formatUpdateLastChecked('2026-11-20T14:55:00.000Z', now), '5m ago');
  assert.equal(formatUpdateLastChecked('2026-11-20T13:00:00.000Z', now), '2h ago');
  assert.equal(formatUpdateLastChecked('2026-11-18T15:00:00.000Z', now), '2d ago');

  assert.equal(formatUpdateModeLabel('in-app', null), 'In-app');
  assert.equal(formatUpdateModeLabel('manual-package', 'dmg'), 'Manual download (DMG)');
  assert.equal(formatUpdateModeLabel('manual-package', 'pacman'), 'System package (pacman)');
  assert.equal(formatUpdateModeLabel('manual-package', 'deb'), 'System package (deb)');
  assert.equal(formatUpdateModeLabel('dev-unpackaged', null), 'Development build');
});

test('buildUpdateViewModel hides rail indicator on idle, up-to-date, and background checking', () => {
  const idleVm = buildUpdateViewModel(makeBaseState({ status: 'idle' }));
  assert.equal(idleVm.rail.visible, false);
  assert.equal(idleVm.settings.primaryAction.action, 'check');

  const upToDateVm = buildUpdateViewModel(makeBaseState({
    status: 'up-to-date',
    lastCheckedAt: '2026-11-20T14:55:00.000Z',
  }), { nowMs: Date.parse('2026-11-20T15:00:00.000Z') });
  assert.equal(upToDateVm.rail.visible, false);
  assert.equal(upToDateVm.settings.badgeText, 'Up to date');
  assert.equal(upToDateVm.settings.lastCheckedText, '5m ago');

  const bgCheckVm = buildUpdateViewModel(makeBaseState({ status: 'checking', manualCheck: false }));
  assert.equal(bgCheckVm.rail.visible, false);

  const manualCheckVm = buildUpdateViewModel(makeBaseState({ status: 'checking', manualCheck: true }));
  assert.equal(manualCheckVm.rail.visible, true);
  assert.equal(manualCheckVm.rail.iconKind, 'spinner');
});

test('buildUpdateViewModel builds available, downloading, and ready-to-install states with recording safety gate', () => {
  const availableVm = buildUpdateViewModel(makeBaseState({
    status: 'available',
    currentVersion: '2.12.0',
    availableVersion: '3.0.0',
    releaseNotes: '## Highlights\n- In-app updater',
  }));
  assert.equal(availableVm.rail.visible, true);
  assert.equal(availableVm.rail.showDot, true);
  assert.equal(availableVm.rail.tooltip, 'Update v3.0.0 available');
  assert.equal(availableVm.popover.versionDelta, 'v2.12.0 → v3.0.0');
  assert.equal(availableVm.popover.hasReleaseNotes, true);
  assert.equal(availableVm.popover.primaryAction.action, 'download');
  assert.equal(availableVm.popover.secondaryAction.action, 'github');
  assert.equal(availableVm.popover.tertiaryAction.action, 'later');

  // Dismissed version quiets the attention dot without hiding the rail entry
  const dismissedVm = buildUpdateViewModel(makeBaseState({
    status: 'available',
    availableVersion: '3.0.0',
  }), { dismissedVersion: '3.0.0' });
  assert.equal(dismissedVm.rail.visible, true);
  assert.equal(dismissedVm.rail.showDot, false);

  // Downloading drives SVG ring dashoffset and tabular stats
  const downloadingVm = buildUpdateViewModel(makeBaseState({
    status: 'downloading',
    availableVersion: '3.0.0',
    progress: {
      percent: 50,
      transferred: 50 * 1024 * 1024,
      total: 100 * 1024 * 1024,
      bytesPerSecond: 5 * 1024 * 1024,
    },
  }));
  assert.equal(downloadingVm.rail.visible, true);
  assert.equal(downloadingVm.rail.showRing, true);
  assert.equal(downloadingVm.rail.tooltip, 'Downloading 50%');
  assert.equal(downloadingVm.progress.percentText, '50%');
  assert.equal(downloadingVm.progress.transferredText, '52.4 MB / 104.9 MB');
  assert.equal(downloadingVm.progress.speedText, '5.2 MB/s');
  assert.ok(Math.abs(downloadingVm.progress.ringDashOffset - (RAIL_UPDATE_RING_CIRCUMFERENCE / 2)) < 0.05);
  assert.equal(downloadingVm.popover.secondaryAction.action, 'cancel');

  // Ready-to-install while recording disables Restart and shows amber notice
  const readyRecordingVm = buildUpdateViewModel(makeBaseState({
    status: 'ready-to-install',
    availableVersion: '3.0.0',
  }), { isRecordingActive: true, dismissedVersion: '3.0.0' });
  assert.equal(readyRecordingVm.rail.visible, true);
  assert.equal(readyRecordingVm.rail.tone, 'emerald');
  assert.equal(readyRecordingVm.rail.showDot, true);
  assert.equal(readyRecordingVm.popover.showRecordingNotice, true);
  assert.equal(readyRecordingVm.popover.primaryAction.disabled, true);
  assert.equal(readyRecordingVm.settings.primaryAction.disabled, true);

  // Ready-to-install when idle with AI confirmation pending
  const readyAiConfirmVm = buildUpdateViewModel(makeBaseState({
    status: 'ready-to-install',
    availableVersion: '3.0.0',
  }), { isRecordingActive: false, aiConfirmPending: true });
  assert.equal(readyAiConfirmVm.popover.showRecordingNotice, false);
  assert.equal(readyAiConfirmVm.popover.showAiConfirm, true);
  assert.equal(readyAiConfirmVm.popover.primaryAction.disabled, false);
  assert.equal(readyAiConfirmVm.popover.primaryAction.variant, 'ready');
});

test('buildUpdateViewModel handles Linux manual-package, error, and dev-unpackaged modes', () => {
  const pacmanVm = buildUpdateViewModel(makeBaseState({
    status: 'manual-required',
    mode: 'manual-package',
    availableVersion: '3.0.0',
    manualPackageKind: 'pacman',
    manualInstallCommand: 'sudo pacman -U ~/Downloads/avanevis-3.0.0-x86_64.pkg.tar.zst',
    autoDownload: true,
  }));
  assert.equal(pacmanVm.rail.visible, true);
  assert.equal(pacmanVm.popover.showManualPackage, true);
  assert.equal(pacmanVm.popover.primaryAction.label, 'Download .pkg.tar.zst');
  assert.equal(pacmanVm.settings.modeText, 'System package (pacman)');
  assert.equal(pacmanVm.settings.autoDownload.disabled, true);
  assert.equal(pacmanVm.settings.autoDownload.checked, false);

  const debVm = buildUpdateViewModel(makeBaseState({
    status: 'manual-required',
    mode: 'manual-package',
    availableVersion: '3.0.0',
    manualPackageKind: 'deb',
    manualInstallCommand: 'sudo apt install ~/Downloads/avanevis_3.0.0_amd64.deb',
  }));
  assert.equal(debVm.popover.primaryAction.label, 'Download .deb');
  assert.equal(debVm.settings.modeText, 'System package (deb)');

  const macDmgVm = buildUpdateViewModel(makeBaseState({
    status: 'manual-required',
    mode: 'manual-package',
    availableVersion: '3.1.0',
    manualPackageKind: 'dmg',
    manualInstallCommand: null,
    autoDownload: true,
  }));
  assert.equal(macDmgVm.popover.title, 'Update available');
  assert.equal(macDmgVm.popover.showManualPackage, false);
  assert.equal(macDmgVm.popover.primaryAction.label, 'Download .dmg');
  assert.equal(macDmgVm.settings.modeText, 'Manual download (DMG)');
  assert.equal(macDmgVm.settings.autoDownload.disabled, true);
  assert.equal(macDmgVm.settings.autoDownload.checked, false);
  assert.match(macDmgVm.settings.autoDownload.hint, /Developer ID signing/);

  const errorVm = buildUpdateViewModel(makeBaseState({
    status: 'error',
    error: { code: 'NETWORK', message: 'Offline', retryable: true },
  }));
  assert.equal(errorVm.rail.visible, true);
  assert.equal(errorVm.rail.tone, 'crimson');
  assert.equal(errorVm.popover.showError, true);
  assert.equal(errorVm.popover.errorMessage, 'Offline');
  assert.equal(errorVm.popover.primaryAction.action, 'retry');

  const devVm = buildUpdateViewModel(makeBaseState({
    status: 'idle',
    mode: 'dev-unpackaged',
  }));
  assert.equal(devVm.settings.modeText, 'Development build');
  assert.equal(devVm.settings.autoDownload.disabled, true);
  assert.equal(devVm.settings.primaryAction.disabled, true);
});

test('shouldAutoSurfaceUpdatePopover never pops during recording or background checks', () => {
  const checking = makeBaseState({ seq: 1, status: 'checking', manualCheck: true });
  const availableManual = makeBaseState({ seq: 2, status: 'available', availableVersion: '3.0.0', manualCheck: true });
  const availableBg = makeBaseState({ seq: 2, status: 'available', availableVersion: '3.0.0', manualCheck: false });
  const upToDateManual = makeBaseState({ seq: 2, status: 'up-to-date', manualCheck: true });

  assert.equal(shouldAutoSurfaceUpdatePopover(checking, availableManual, { isRecordingActive: false }), true);
  assert.equal(shouldAutoSurfaceUpdatePopover(checking, upToDateManual, { isRecordingActive: false }), true);
  assert.equal(shouldAutoSurfaceUpdatePopover(checking, availableManual, { isRecordingActive: true }), false);
  assert.equal(shouldAutoSurfaceUpdatePopover(checking, availableBg, { isRecordingActive: false }), false);
  assert.equal(shouldAutoSurfaceUpdatePopover(availableManual, availableManual, { isRecordingActive: false }), false);

  // Manual check while already ready-to-install or downloading in the background surfaces once.
  const readyBg = makeBaseState({ seq: 3, status: 'ready-to-install', availableVersion: '3.0.0', manualCheck: false });
  const readyManual = makeBaseState({ seq: 4, status: 'ready-to-install', availableVersion: '3.0.0', manualCheck: true });
  assert.equal(shouldAutoSurfaceUpdatePopover(readyBg, readyManual, { isRecordingActive: false }), true);
  assert.equal(shouldAutoSurfaceUpdatePopover(readyManual, readyManual, { isRecordingActive: false }), false);

  const downloadingBg = makeBaseState({ seq: 5, status: 'downloading', availableVersion: '3.0.0', manualCheck: false });
  const downloadingManual = makeBaseState({ seq: 6, status: 'downloading', availableVersion: '3.0.0', manualCheck: true });
  assert.equal(shouldAutoSurfaceUpdatePopover(downloadingBg, downloadingManual, { isRecordingActive: false }), true);
  assert.equal(shouldAutoSurfaceUpdatePopover(downloadingManual, downloadingManual, { isRecordingActive: false }), false);
});

test('renderSafeReleaseNotes uses strict sanitizer and fails closed to plain text when absent', () => {
  // Mock minimal DOM
  function createMockDocument() {
    return {
      createElement(tag) {
        const el = {
          tagName: tag.toUpperCase(),
          children: [],
          textContent: '',
          _innerHTML: '',
          get innerHTML() { return this._innerHTML; },
          set innerHTML(val) {
            this._innerHTML = String(val);
            if (tag === 'template') {
              this.content = { __fromTemplateHtml: String(val) };
            }
          },
          appendChild(child) {
            this.children.push(child);
            return child;
          },
          replaceChildren(...nodes) {
            this.children = [...nodes];
          },
        };
        return el;
      },
    };
  }

  const doc = createMockDocument();
  const container = doc.createElement('div');

  // Empty notes returns false and clears container
  assert.equal(renderSafeReleaseNotes(container, '   ', { documentObj: doc }), false);
  assert.equal(container.children.length, 0);

  // Sanitized path uses markdownRenderHelpers.sanitizeMarkdownHtml
  const seenInputs = [];
  const sanitized = renderSafeReleaseNotes(
    container,
    '## Release\n<script>alert(1)</script><a href="https://evil.example">x</a>',
    {
      documentObj: doc,
      markdownRenderHelpers: {
        sanitizeMarkdownHtml(raw) {
          seenInputs.push(raw);
          return '<h2>Release</h2><p>x</p>';
        },
      },
    },
  );
  assert.equal(sanitized, true);
  assert.equal(seenInputs.length, 1);
  assert.deepEqual(container.children, [{ __fromTemplateHtml: '<h2>Release</h2><p>x</p>' }]);

  // Fail-closed plain-text fallback when sanitizer is unavailable (never sets innerHTML!)
  const fallbackContainer = doc.createElement('div');
  const fallbackResult = renderSafeReleaseNotes(
    fallbackContainer,
    'First paragraph <img src=x onerror=alert(1)>\n\nSecond paragraph',
    {
      documentObj: doc,
      markdownRenderHelpers: null,
    },
  );
  assert.equal(fallbackResult, true);
  assert.equal(fallbackContainer._innerHTML, '');
  assert.equal(fallbackContainer.children.length, 2);
  assert.equal(fallbackContainer.children[0].tagName, 'P');
  assert.equal(fallbackContainer.children[0].textContent, 'First paragraph <img src=x onerror=alert(1)>');
  assert.equal(fallbackContainer.children[1].textContent, 'Second paragraph');
});

test('buildUpdateViewModel, formatStoreUpdatesDescription, and shouldAutoSurfaceUpdatePopover handle store-managed mode', () => {
  assert.equal(formatStoreUpdatesDescription('microsoft-store'), 'Updates are managed by Microsoft Store.');
  assert.equal(formatStoreUpdatesDescription('flathub'), 'Updates are managed by Flathub.');
  assert.equal(formatStoreUpdatesDescription('mac-app-store'), 'Updates are managed by the App Store.');
  assert.equal(formatStoreUpdatesDescription('unknown-store'), 'Updates are managed by the App Store.');

  assert.equal(formatUpdateModeLabel('store-managed', null, 'microsoft-store'), 'Managed by Microsoft Store');
  assert.equal(formatUpdateModeLabel('store-managed', null, 'flathub'), 'Managed by Flathub');
  assert.equal(formatUpdateModeLabel('store-managed', null, 'mac-app-store'), 'Managed by Mac App Store');
  assert.equal(formatUpdateModeLabel('store-managed', null, 'unknown-store'), 'Managed by App Store');

  const storeChecking = makeBaseState({ seq: 1, mode: 'store-managed', storeChannel: 'flathub', status: 'checking', manualCheck: true });
  const storeAvailable = makeBaseState({ seq: 2, mode: 'store-managed', storeChannel: 'flathub', status: 'available', manualCheck: true });
  assert.equal(shouldAutoSurfaceUpdatePopover(storeChecking, storeAvailable, { isRecordingActive: false }), false);

  const channels = [
    {
      channel: 'microsoft-store',
      expectedDesc: 'Updates are managed by Microsoft Store.',
      expectedMode: 'Managed by Microsoft Store',
    },
    {
      channel: 'flathub',
      expectedDesc: 'Updates are managed by Flathub.',
      expectedMode: 'Managed by Flathub',
    },
    {
      channel: 'mac-app-store',
      expectedDesc: 'Updates are managed by the App Store.',
      expectedMode: 'Managed by Mac App Store',
    },
    {
      channel: 'unknown-store',
      expectedDesc: 'Updates are managed by the App Store.',
      expectedMode: 'Managed by App Store',
    },
  ];

  for (const { channel, expectedDesc, expectedMode } of channels) {
    const vm = buildUpdateViewModel(makeBaseState({
      mode: 'store-managed',
      storeChannel: channel,
      status: 'available',
      availableVersion: '9.9.9',
      autoDownload: true,
      error: { code: 'ERR', message: 'Should not show' },
    }));

    assert.equal(vm.rail.visible, false);
    assert.equal(vm.rail.showDot, false);
    assert.equal(vm.rail.showRing, false);
    assert.equal(vm.rail.tone, 'neutral');
    assert.equal(vm.rail.tooltip, expectedDesc);
    assert.equal(vm.rail.ariaLabel, expectedDesc);

    assert.equal(vm.popover.primaryAction.visible, false);
    assert.equal(vm.popover.secondaryAction.visible, false);
    assert.equal(vm.popover.tertiaryAction.visible, false);
    assert.equal(vm.popover.showError, false);
    assert.equal(vm.popover.showProgress, false);
    assert.equal(vm.popover.showManualPackage, false);

    assert.equal(vm.settings.isStoreManaged, true);
    assert.equal(vm.settings.badgeText, 'Store managed');
    assert.equal(vm.settings.badgeTone, 'enabled');
    assert.equal(vm.settings.descriptionText, expectedDesc);
    assert.equal(vm.settings.modeText, expectedMode);
    assert.equal(vm.settings.showLastChecked, false);
    assert.equal(vm.settings.showActions, false);
    assert.equal(vm.settings.showGithubLink, false);
    assert.equal(vm.settings.showAutoDownloadRow, false);
    assert.equal(vm.settings.primaryAction.visible, false);
    assert.equal(vm.settings.primaryAction.disabled, true);
    assert.equal(vm.settings.autoDownload.checked, false);
    assert.equal(vm.settings.autoDownload.disabled, true);
    assert.equal(vm.settings.autoDownload.hint, expectedDesc);
  }

  const directVm = buildUpdateViewModel(makeBaseState({ mode: 'in-app', status: 'idle' }));
  assert.equal(directVm.settings.isStoreManaged, false);
  assert.equal(directVm.settings.showLastChecked, true);
  assert.equal(directVm.settings.showActions, true);
  assert.equal(directVm.settings.showGithubLink, true);
  assert.equal(directVm.settings.showAutoDownloadRow, true);
  assert.equal(directVm.settings.primaryAction.visible, true);
});


test('Updates Settings preserves hidden on rows and buttons with author display rules', () => {
  const renderer = path.join(__dirname, '../../src/renderer');
  const html = fs.readFileSync(path.join(renderer, 'index.html'), 'utf8');
  const css = readStyles();
  const section = html.match(/<section\b[^>]*id="updates-settings"[^>]*>([\s\S]*?)<\/section>/)[1];
  for (const id of ['last-checked-row', 'actions', 'primary-btn', 'github-btn', 'auto-download-row']) {
    assert.ok(section.includes(`id="update-settings-${id}"`), id);
  }
  assert.match(css, /#updates-settings \[hidden\]\s*\{\s*display:\s*none;/);
});

test('buildUpdateViewModel distinguishes idle, up-to-date, checking, installing, release notes, and AI confirm footer suppression', () => {
  const nowMs = Date.parse('2026-11-20T15:00:00.000Z');

  const idleNeverVm = buildUpdateViewModel(makeBaseState({
    status: 'idle',
    lastCheckedAt: null,
    releaseNotes: 'stale notes',
  }), { nowMs });
  assert.equal(idleNeverVm.popover.title, 'Updates');
  assert.equal(idleNeverVm.popover.subtitle, 'Not checked yet');
  assert.equal(idleNeverVm.popover.chipLabel, '');
  assert.equal(idleNeverVm.popover.showTitleDot, false);
  assert.equal(idleNeverVm.popover.compact, true);
  assert.equal(idleNeverVm.popover.hasReleaseNotes, false);
  assert.equal(idleNeverVm.popover.primaryAction.visible, true);
  assert.equal(idleNeverVm.popover.secondaryAction.visible, false);

  const upToDateVm = buildUpdateViewModel(makeBaseState({
    status: 'up-to-date',
    lastCheckedAt: '2026-11-20T14:55:00.000Z',
    releaseNotes: 'stale notes',
  }), { nowMs });
  assert.equal(upToDateVm.popover.title, 'Up to date');
  assert.equal(upToDateVm.popover.subtitle, 'Last checked 5m ago');
  assert.equal(upToDateVm.popover.chipLabel, '');
  assert.equal(upToDateVm.popover.showTitleDot, true);
  assert.equal(upToDateVm.popover.compact, true);
  assert.equal(upToDateVm.popover.hasReleaseNotes, false);
  assert.equal(upToDateVm.popover.primaryAction.visible, true);
  assert.equal(upToDateVm.popover.secondaryAction.visible, false);
  assert.equal(upToDateVm.popover.tertiaryAction.visible, false);

  const checkingVm = buildUpdateViewModel(makeBaseState({
    status: 'checking',
    manualCheck: true,
    releaseNotes: 'stale notes',
  }), { nowMs });
  assert.equal(checkingVm.popover.compact, true);
  assert.equal(checkingVm.popover.hasReleaseNotes, false);
  assert.equal(checkingVm.popover.primaryAction.visible, false);
  assert.equal(checkingVm.popover.secondaryAction.visible, false);

  const installingVm = buildUpdateViewModel(makeBaseState({
    status: 'installing',
    availableVersion: '3.0.0',
    releaseNotes: 'stale notes',
  }), { nowMs });
  assert.equal(installingVm.popover.compact, true);
  assert.equal(installingVm.popover.hasReleaseNotes, false);
  assert.equal(installingVm.popover.primaryAction.visible, false);

  const manualVm = buildUpdateViewModel(makeBaseState({
    status: 'manual-required',
    mode: 'manual-package',
    availableVersion: '3.0.0',
    manualPackageKind: 'pacman',
    releaseNotes: '## Changes\n- Fix',
  }), { nowMs });
  assert.equal(manualVm.rail.tone, 'amber');
  assert.equal(manualVm.popover.hasReleaseNotes, true);
  assert.equal(manualVm.popover.compact, false);

  const aiConfirmVm = buildUpdateViewModel(makeBaseState({
    status: 'ready-to-install',
    availableVersion: '3.0.0',
  }), { isRecordingActive: false, aiConfirmPending: true });
  assert.equal(aiConfirmVm.popover.showAiConfirm, true);
  assert.equal(aiConfirmVm.popover.primaryAction.visible, false);
  assert.equal(aiConfirmVm.popover.secondaryAction.visible, false);
  assert.equal(aiConfirmVm.popover.tertiaryAction.visible, false);
});

test('Update popover hides unused buttons, collapses empty body/footer, uses SVG toggleAttribute, and History empty state uses logo', () => {
  const renderer = path.join(__dirname, '../../src/renderer');
  const html = fs.readFileSync(path.join(renderer, 'index.html'), 'utf8');
  const css = readStyles();
  const appJs = readAppSource();

  assert.match(css, /#update-popover \[hidden\]\s*\{\s*display:\s*none;/);
  assert.match(css, /\.update-popover-body:not\(:has\(> :not\(\[hidden\]\)\)\)/);
  assert.match(css, /\.update-popover-footer:not\(:has\(button:not\(\[hidden\]\)\)\)/);
  assert.match(appJs, /ring\.toggleAttribute\('hidden'/);
  assert.match(appJs, /iconArrow\.toggleAttribute\('hidden'/);
  assert.match(appJs, /iconReady\.toggleAttribute\('hidden'/);
  assert.match(appJs, /iconSpinner\.toggleAttribute\('hidden'/);
  assert.match(appJs, /iconAlert\.toggleAttribute\('hidden'/);

  const emptySection = html.match(/<div id="meeting-details-empty"[^>]*>([\s\S]*?)<\/div>/)[1];
  assert.match(emptySection, /<img[^>]*src="logo\.png"/);
  assert.doesNotMatch(css, /\.empty-state::before\s*\{/);
});

test('buildUpdateViewModel gives each update status its own indicator, popover and settings card', () => {
  const nowMs = Date.parse('2026-11-20T15:00:00.000Z');
  const checked = { lastCheckedAt: '2026-11-20T14:55:00.000Z' };
  const release = { availableVersion: '3.0.0' };
  const none = [null, '', false];
  const check = ['check', 'Check for updates', false, 'secondary'];
  const github = ['github', 'GitHub', false];
  const later = ['later', 'Later', false];
  // status, state, rail [tone, icon, tooltip, dot, ring], popover [tone, chip, title, subtitle, dot],
  // popover buttons [primary, secondary, tertiary], settings [badge, tone, action, label, disabled, variant]
  const table = [
    ['idle', {}, ['neutral', 'arrow-up', 'Up to date', false, false], ['neutral', '', 'Updates', 'Not checked yet', false],
      [check, none, none], ['Not checked', 'disabled', 'check', 'Check for updates', false, 'primary']],
    ['idle', checked, ['neutral', 'arrow-up', 'Up to date', false, false], ['emerald', '', 'Up to date', 'Last checked 5m ago', true],
      [check, none, none], ['Up to date', 'enabled', 'check', 'Check for updates', false, 'primary']],
    ['up-to-date', { lastCheckedAt: '2026-11-20T14:59:50.000Z' }, ['neutral', 'arrow-up', 'Up to date', false, false],
      ['emerald', '', 'Up to date', 'Last checked just now', true],
      [check, none, none], ['Up to date', 'enabled', 'check', 'Check for updates', false, 'primary']],
    ['checking', {}, ['lilac', 'spinner', 'Checking for updates…', false, false], ['lilac', 'Checking', 'Checking for updates…', '', false],
      [none, none, none], ['Checking…', 'installing', null, 'Checking…', true, 'secondary']],
    ['available', release, ['lilac', 'arrow-up', 'Update v3.0.0 available', true, false], ['lilac', 'New release', 'Update available', '', false],
      [['download', 'Download update', false, 'primary'], github, later],
      ['v3.0.0 available', 'installing', 'download', 'Download update', false, 'primary']],
    ['available', {}, ['lilac', 'arrow-up', 'Update available', true, false], ['lilac', 'New release', 'Update available', '', false],
      [['download', 'Download update', false, 'primary'], github, later],
      ['Update available', 'installing', 'download', 'Download update', false, 'primary']],
    ['downloading', { ...release, progress: { percent: 41.6 } }, ['lilac', 'arrow-up', 'Downloading 42%', false, true],
      ['lilac', 'Downloading', 'Downloading update', '', false],
      [none, ['cancel', 'Cancel download', false], none],
      ['Downloading 42%', 'installing', 'cancel', 'Cancel download', false, 'secondary']],
    ['ready-to-install', release, ['emerald', 'check-restart', 'Restart to update', true, false],
      ['emerald', 'Ready', 'Ready to restart', '', false],
      [['install', 'Restart to update', false, 'ready'], later, none],
      ['Ready to restart', 'enabled', 'install', 'Restart to update', false, 'ready']],
    ['installing', release, ['emerald', 'spinner', 'Restarting to update…', false, false],
      ['emerald', 'Installing', 'Restarting to update…', '', false],
      [none, none, none], ['Restarting…', 'installing', null, 'Restarting…', true, 'ready']],
    ['manual-required', { ...release, manualPackageKind: 'dmg' }, ['amber', 'arrow-up', 'Update v3.0.0 available', true, false],
      ['amber', 'Manual update', 'Update available', '', false],
      [['download', 'Download .dmg', false, 'primary'], github, later],
      ['v3.0.0 manual', 'disabled', 'download', 'Download .dmg', false, 'primary']],
    ['manual-required', { manualPackageKind: 'dmg' }, ['amber', 'arrow-up', 'Manual update', true, false],
      ['amber', 'Manual update', 'Update available', '', false],
      [['download', 'Download .dmg', false, 'primary'], github, later],
      ['Manual update', 'disabled', 'download', 'Download .dmg', false, 'primary']],
    ['manual-required', { manualPackageKind: 'deb' }, ['amber', 'arrow-up', 'Manual package update', true, false],
      ['amber', 'Manual update', 'Manual package update', '', false],
      [['download', 'Download .deb', false, 'primary'], github, later],
      ['Manual update', 'disabled', 'download', 'Download .deb', false, 'primary']],
    ['error', {}, ['crimson', 'alert', 'Update check failed', true, false], ['crimson', 'Error', 'Update check failed', '', false],
      [['retry', 'Retry', false, 'primary'], github, none],
      ['Error', 'disabled', 'check', 'Retry check', false, 'primary']],
    ['something-new', {}, ['neutral', 'arrow-up', 'Up to date', false, false], ['emerald', '', 'Up to date', '', true],
      [check, none, none], ['Up to date', 'enabled', 'check', 'Check for updates', false, 'primary']],
  ];
  const button = ({ action, label, disabled = false, variant }) => (variant && action
    ? [action, label, disabled, variant] : [action, label, disabled]);
  for (const [status, state, rail, popover, buttons, settings] of table) {
    const label = `${status} ${JSON.stringify(state)}`;
    const vm = buildUpdateViewModel(makeBaseState({ status, ...state }), { nowMs });
    assert.deepEqual([vm.rail.tone, vm.rail.iconKind, vm.rail.tooltip, vm.rail.showDot, vm.rail.showRing], rail, label);
    const pop = vm.popover;
    assert.deepEqual([pop.tone, pop.chipLabel, pop.title, pop.subtitle, pop.showTitleDot], popover, label);
    assert.deepEqual([pop.primaryAction, pop.secondaryAction, pop.tertiaryAction].map(button), buttons, label);
    for (const action of [pop.primaryAction, pop.secondaryAction, pop.tertiaryAction]) {
      assert.equal(action.visible, action.action !== null, label);
    }
    const { badgeText, badgeTone, primaryAction: main } = vm.settings;
    assert.deepEqual([badgeText, badgeTone, main.action, main.label, main.disabled, main.variant], settings, label);
  }
});

test('buildUpdateViewModel keeps version text, progress text and the auto-download hint per mode', () => {
  const view = (state, options) => buildUpdateViewModel(makeBaseState(state), options);
  assert.equal(view({ availableVersion: '3.0.0' }).versionDelta, 'v2.12.0 → v3.0.0');
  assert.equal(view({ availableVersion: '2.12.0' }).versionDelta, 'v2.12.0');
  assert.equal(view({ currentVersion: '', availableVersion: '3.0.0' }).versionDelta, 'v3.0.0');
  assert.equal(view({ currentVersion: '' }).versionDelta, '');
  const progressText = (progress) => view({ status: 'downloading', progress }).progress.transferredText;
  assert.equal(progressText({ transferred: 1024, total: 4096 }), '1 KB / 4 KB');
  assert.equal(progressText({ transferred: 2048 }), '2 KB');
  assert.equal(progressText(null), '');
  const hint = (mode, manualPackageKind = null) => view({ mode, manualPackageKind, autoDownload: true }).settings.autoDownload;
  assert.match(hint('in-app').hint, /^When off, AvaNevis checks for new releases/);
  assert.deepEqual([hint('in-app').checked, hint('in-app').disabled], [true, false]);
  assert.match(hint('manual-package', 'dmg').hint, /Download the latest \.dmg/);
  assert.match(hint('manual-package', 'deb').hint, /through your package manager/);
  assert.match(hint('dev-unpackaged').hint, /^Unavailable in development builds/);
  assert.deepEqual([hint('dev-unpackaged').checked, hint('dev-unpackaged').disabled], [false, true]);
  for (const status of ['idle', 'up-to-date', 'error']) {
    assert.equal(view({ status, mode: 'dev-unpackaged' }).settings.primaryAction.disabled, true, status);
  }
  const recording = view({ status: 'ready-to-install' }, { isRecordingActive: true });
  assert.equal(recording.settings.primaryAction.disabled, true);
});

const CHECKS_OFF_SENTENCE = 'Turn on automatic checks to enable automatic downloads.';

test('the card has one sentence for each thing the two update switches can report', () => {
  assert.deepEqual(UPDATE_SWITCH_TEXTS, {
    notSaved: 'The setting could not be saved. Try again.',
    checksOff: CHECKS_OFF_SENTENCE,
    autoDownloadAlsoOff: 'Automatic downloads are also off.',
  });
});

test('the card says when AvaNevis checks, and the switch for it follows the state', () => {
  const settings = (state) => buildUpdateViewModel(makeBaseState(state)).settings;
  const shared = { visible: true, title: 'Check for updates automatically', hint: 'Updates can include security fixes.' };
  for (const mode of ['in-app', 'manual-package', 'dev-unpackaged']) {
    const on = settings({ mode, autoCheck: true });
    assert.deepEqual(on.autoCheck, { ...shared, checked: true, disabled: false }, mode);
    assert.equal(on.descriptionText, 'Checks GitHub Releases after startup and every six hours. No usage data is sent.', mode);
    const off = settings({ mode, autoCheck: false });
    assert.deepEqual(off.autoCheck, { ...shared, checked: false, disabled: false }, mode);
    assert.equal(off.descriptionText, 'Checks GitHub Releases when you ask. No usage data is sent.', mode);
  }
  // Before main has said, the switch cannot be changed: it would have to guess what a click means.
  assert.deepEqual(buildUpdateViewModel({}).settings.autoCheck, { ...shared, checked: true, disabled: true });
  const store = settings({ mode: 'store-managed', storeChannel: 'microsoft-store', autoCheck: false });
  assert.deepEqual(store.autoCheck, { ...shared, visible: false, checked: false, disabled: true });
});

test('with checks off the download switch is off and cannot be changed, and says why', () => {
  const download = (state) => buildUpdateViewModel(makeBaseState({ autoCheck: false, autoDownload: true, ...state })).settings.autoDownload;
  assert.deepEqual(download({ mode: 'in-app' }), { checked: false, disabled: true, hint: CHECKS_OFF_SENTENCE });
  // Where nothing can be downloaded in the app, the package's own reason wins.
  assert.match(download({ mode: 'manual-package', manualPackageKind: 'dmg' }).hint, /require Developer ID signing/);
  assert.match(download({ mode: 'manual-package', manualPackageKind: 'deb' }).hint, /through your package manager/);
  assert.match(download({ mode: 'dev-unpackaged' }).hint, /^Unavailable in development builds/);
});

test('with checks off a resting card reads Manual checks, and news keeps its own badge', () => {
  const badge = (state) => {
    const { badgeText, badgeTone } = buildUpdateViewModel(makeBaseState({ autoCheck: false, ...state })).settings;
    return [badgeText, badgeTone];
  };
  assert.deepEqual(badge({ status: 'idle' }), ['Manual checks', 'disabled']);
  assert.deepEqual(badge({ status: 'idle', lastCheckedAt: '2026-11-20T14:55:00.000Z' }), ['Manual checks', 'disabled']);
  assert.deepEqual(badge({ status: 'up-to-date', lastCheckedAt: '2026-11-20T14:55:00.000Z' }), ['Manual checks', 'disabled']);
  for (const status of ['checking', 'available', 'downloading', 'ready-to-install', 'installing', 'manual-required', 'error']) {
    const on = buildUpdateViewModel(makeBaseState({ status, availableVersion: '3.0.0', autoCheck: true })).settings;
    assert.deepEqual(badge({ status, availableVersion: '3.0.0' }), [on.badgeText, on.badgeTone], status);
  }
  const nowMs = Date.parse('2026-11-20T15:00:00.000Z');
  const checked = buildUpdateViewModel(makeBaseState({ autoCheck: false, lastCheckedAt: '2026-11-20T14:55:00.000Z' }), { nowMs });
  assert.equal(checked.settings.lastCheckedText, formatUpdateLastChecked('2026-11-20T14:55:00.000Z', nowMs));
  assert.equal(checked.settings.primaryAction.disabled, false, 'a check by hand still works');
});

test('a sentence about the switches takes the place of the error of the card', () => {
  const settings = (state, options) => buildUpdateViewModel(makeBaseState(state), options).settings;
  for (const state of [{ status: 'idle' }, { status: 'error', error: { message: 'No network.' } }]) {
    const { showError, errorMessage } = settings(state, { settingsProblem: UPDATE_SWITCH_TEXTS.notSaved });
    assert.deepEqual([showError, errorMessage], [true, 'The setting could not be saved. Try again.'], state.status);
  }
  assert.equal(settings({ status: 'idle' }, { settingsProblem: null }).showError, false);
  assert.equal(settings({ status: 'error', error: { message: 'No network.' } }).errorMessage, 'No network.');
});
