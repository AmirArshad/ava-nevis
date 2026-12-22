'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadRendererPage } = require('./renderer-page-helpers');

const RELEASE = { mode: 'in-app', currentVersion: '2.12.0', availableVersion: '3.0.0' };

function render(state, { missing, recordingState = 'idle', ...variables } = {}) {
  const loaded = loadRendererPage({ missing });
  loaded.set({ recordingState, updateUiState: state && { ...RELEASE, ...state }, ...variables });
  loaded.page.renderUpdateUi();
  return loaded;
}

/** What each element shows: its text, or `hidden`. */
function shown(byId, prefix, names) {
  return Object.fromEntries(names.map((name) => {
    const element = byId(`${prefix}${name}`);
    return [name, element.hidden ? 'hidden' : element.textContent];
  }));
}

const BLOCKS = ['status-chip', 'popover-title-dot', 'popover-subtitle', 'popover-version', 'popover-notes', 'popover-progress',
  'popover-busy-notice', 'popover-ai-confirm', 'popover-manual', 'popover-error',
  'popover-primary-btn', 'popover-secondary-btn', 'popover-tertiary-btn'];
const visibleBlocks = (byId) => BLOCKS.filter((name) => !byId(`update-${name}`).hidden);

test('each update status shows its own parts of the indicator and the popover', () => {
  const table = [
    [{ status: 'idle', availableVersion: null }, true, 'arrow', ['popover-subtitle', 'popover-version', 'popover-primary-btn']],
    [{ status: 'checking', manualCheck: true }, false, 'spinner', ['status-chip', 'popover-version']],
    [{ status: 'available', releaseNotes: 'Fixes' }, false, 'arrow',
      ['status-chip', 'popover-version', 'popover-notes', 'popover-primary-btn', 'popover-secondary-btn', 'popover-tertiary-btn']],
    [{ status: 'downloading' }, false, 'arrow', ['status-chip', 'popover-version', 'popover-progress', 'popover-secondary-btn']],
    [{ status: 'ready-to-install' }, false, 'ready', ['status-chip', 'popover-version', 'popover-primary-btn', 'popover-secondary-btn']],
    [{ status: 'manual-required', mode: 'manual-package', manualInstallCommand: 'sudo pacman -U x' }, false, 'arrow',
      ['status-chip', 'popover-version', 'popover-manual', 'popover-primary-btn', 'popover-secondary-btn', 'popover-tertiary-btn']],
    [{ status: 'error' }, false, 'alert', ['status-chip', 'popover-version', 'popover-error', 'popover-primary-btn', 'popover-secondary-btn']],
    [{ status: 'up-to-date', availableVersion: null, lastCheckedAt: '2000-01-01T00:00:00Z' }, true, 'arrow',
      ['popover-title-dot', 'popover-subtitle', 'popover-version', 'popover-primary-btn']],
  ];
  for (const [state, railHidden, icon, blocks] of table) {
    const { byId } = render(state);
    assert.equal(byId('rail-update-btn').hidden, railHidden, state.status);
    const icons = ['arrow', 'ready', 'spinner', 'alert'].filter((name) => !byId(`rail-update-icon-${name}`).hasAttribute('hidden'));
    assert.deepEqual(icons, [icon], state.status);
    assert.deepEqual(visibleBlocks(byId), blocks, state.status);
    assert.equal(byId('rail-update-dot').hidden, railHidden || ['checking', 'downloading'].includes(state.status), state.status);
    assert.equal(byId('rail-update-ring').hasAttribute('hidden'), state.status !== 'downloading', state.status);
    assert.equal(byId('update-popover').dataset.compact, String(!blocks.includes('popover-secondary-btn')), state.status);
  }
});

test('an available update fills the indicator, the popover, the live text and the settings card', () => {
  const { byId } = render({ status: 'available', autoDownload: true });
  const rail = byId('rail-update-btn');
  assert.deepEqual([rail.dataset.tone, rail.getAttribute('aria-label'), rail.getAttribute('aria-expanded')],
    ['lilac', 'Update v3.0.0 available', 'false']);
  assert.equal(byId('rail-update-tooltip').textContent, 'Update v3.0.0 available');
  assert.equal(byId('rail-update-dot').hidden, false);
  assert.deepEqual(shown(byId, 'update-', ['status-chip-label', 'popover-title', 'popover-version', 'popover-live']), {
    'status-chip-label': 'New release', 'popover-title': 'Update available', 'popover-version': 'v2.12.0 → v3.0.0',
    'popover-live': 'Update available (v2.12.0 → v3.0.0)',
  });
  assert.deepEqual([byId('update-status-chip').dataset.tone, byId('update-popover-title-dot').dataset.tone], ['lilac', 'lilac']);
  const buttons = ['popover-primary-btn', 'popover-secondary-btn', 'popover-tertiary-btn', 'settings-primary-btn']
    .map((name) => byId(`update-${name}`)).map((button) => [button.textContent, button.dataset.action, button.className]);
  assert.deepEqual(buttons, [
    ['Download update', 'download', 'btn-primary'], ['GitHub', 'github', ''], ['Later', 'later', ''], ['Download update', 'download', 'btn-primary'],
  ]);
  assert.deepEqual(shown(byId, 'update-settings-', ['badge', 'version', 'mode', 'last-checked', 'progress', 'busy-notice', 'error']), {
    badge: 'v3.0.0 available', version: 'v2.12.0', mode: 'Automatic in-app', 'last-checked': 'Never',
    progress: 'hidden', 'busy-notice': 'hidden', error: 'hidden',
  });
  assert.equal(byId('update-settings-badge').className, 'setting-badge installing');
  assert.match(byId('update-settings-description').textContent, /^Checks GitHub Releases/);
  assert.deepEqual([byId('auto-download-updates-toggle').checked, byId('auto-download-updates-toggle').disabled], [true, false]);
  assert.match(byId('auto-download-updates-hint').textContent, /^When off/);
  for (const id of ['last-checked-row', 'actions', 'github-btn', 'auto-download-row']) {
    assert.equal(byId(`update-settings-${id}`).hidden, false, id);
  }
});

test('a download shows its progress in the indicator, the popover and the settings card', () => {
  const { byId } = render({ status: 'downloading', progress: { percent: 41.6, transferred: 1024, total: 4096, bytesPerSecond: 2 * 1024 * 1024 } });
  for (const prefix of ['popover', 'settings']) {
    assert.equal(byId(`update-${prefix}-progress`).hidden, false, prefix);
    assert.equal(byId(`update-${prefix}-progress-track`).getAttribute('aria-valuenow'), '42', prefix);
    assert.equal(byId(`update-${prefix}-progress-fill`).style.width, '41.6%', prefix);
    assert.deepEqual(['percent', 'bytes', 'speed'].map((name) => byId(`update-${prefix}-progress-${name}`).textContent),
      ['42%', '1 KB / 4 KB', '2.0 MB/s'], prefix);
  }
  const fill = byId('rail-update-ring-fill');
  assert.ok(Number(fill.getAttribute('stroke-dashoffset')) > 0);
  assert.ok(Number(fill.getAttribute('stroke-dashoffset')) < Number(fill.getAttribute('stroke-dasharray')));
  assert.equal(byId('update-popover-live').textContent, '', 'a download is not announced');
});

test('recording and local AI work hold back the restart', () => {
  const recording = render({ status: 'ready-to-install' }, { recordingState: 'recording' }).byId;
  assert.deepEqual([recording('update-popover-busy-notice').hidden, recording('update-settings-busy-notice').hidden], [false, false]);
  assert.deepEqual([recording('update-popover-primary-btn').disabled, recording('update-settings-primary-btn').disabled], [true, true]);
  assert.equal(recording('update-popover-primary-btn').className, 'btn-update-ready');
  const confirming = render({ status: 'ready-to-install' }, { updateAiConfirmPending: true }).byId;
  assert.equal(confirming('update-popover-ai-confirm').hidden, false);
  assert.equal(confirming('update-popover-primary-btn').hidden, true);
});

test('errors and package commands reach their text elements', () => {
  const failed = render({ status: 'error', error: { message: 'No network.' } }).byId;
  assert.deepEqual([failed('update-popover-error-text').textContent, failed('update-settings-error').textContent], ['No network.', 'No network.']);
  assert.equal(failed('update-settings-error').hidden, false);
  const manual = render({ status: 'manual-required', mode: 'manual-package', manualInstallCommand: 'sudo pacman -U x' }).byId;
  assert.equal(manual('update-popover-manual-cmd').textContent, 'sudo pacman -U x');
  assert.match(manual('update-popover-manual-guidance').textContent, /package manager/);
  assert.equal(manual('auto-download-updates-toggle').disabled, true);
});

test('release notes render once per version and text, and a status is announced once', () => {
  const { page, byId, set } = render({ status: 'available', releaseNotes: 'First' });
  const notes = byId('update-popover-notes');
  assert.equal(notes.textContent, 'First');
  notes.textContent = 'kept';
  byId('update-popover-live').textContent = 'kept';
  page.renderUpdateUi();
  assert.deepEqual([notes.textContent, byId('update-popover-live').textContent], ['kept', 'kept']);
  set({ updateUiState: { ...RELEASE, status: 'available', releaseNotes: 'Second' } });
  page.renderUpdateUi();
  assert.equal(notes.textContent, 'Second');
  set({ updateUiState: { ...RELEASE, status: 'ready-to-install', currentVersion: '', availableVersion: null } });
  page.renderUpdateUi();
  assert.equal(byId('update-popover-live').textContent, 'Ready to restart');
  set({ updateUiState: { ...RELEASE, status: 'idle' } });
  page.renderUpdateUi();
  assert.equal(byId('update-popover-live').textContent, 'Ready to restart', 'idle is not announced');
});

test('an open popover keeps the indicator visible, and hiding it moves the focus to Settings', () => {
  const open = render({ status: 'idle' }, { updatePopoverOpen: true }).byId('rail-update-btn');
  assert.deepEqual([open.hidden, open.getAttribute('aria-expanded')], [false, 'true']);

  for (const [focus, moved] of [['rail-update-btn', true], ['record-btn', false]]) {
    const { page, document, byId, set } = render({ status: 'available' });
    byId(focus).focus();
    set({ updateUiState: { ...RELEASE, status: 'idle' } });
    page.renderUpdateUi();
    const settings = document.querySelector('.rail-btn[data-tab="settings"]');
    assert.equal(document.activeElement === settings, moved, focus);
  }
});

test('a Store build closes the popover, renders again and hides what only direct builds have', () => {
  const { byId, run, page } = render({ status: 'available', mode: 'store-managed' }, { updatePopoverOpen: true });
  assert.equal(run('updatePopoverOpen'), false);
  assert.equal(byId('update-popover').hidden, true);
  assert.equal(byId('rail-update-btn').hidden, true, 'the render inside the render sees the closed popover');
  for (const id of ['last-checked-row', 'actions', 'primary-btn', 'github-btn', 'auto-download-row']) {
    assert.equal(byId(`update-settings-${id}`).hidden, true, id);
  }
  assert.equal(byId('update-settings-github-btn').disabled, true);
  const closes = [];
  page.closeUpdatePopover = (...args) => closes.push(args);
  page.renderUpdateUi();
  assert.deepEqual(closes, [], 'a closed popover is not closed again');
});

test('a page without the update elements still renders', () => {
  const ids = [];
  const probe = render({ status: 'available', releaseNotes: 'x' });
  const { getElementById } = probe.document;
  probe.document.getElementById = (id) => { ids.push(id); return getElementById(id); };
  probe.page.renderUpdateUi();
  assert.ok(ids.length > 40);
  for (const status of ['available', 'downloading']) assert.doesNotThrow(() => render({ status, releaseNotes: 'x' }, { missing: ids }));
});

test('a failed download or install is not called a failed check', () => {
  const table = [
    [undefined, 'Update check failed', 'retry', 'Retry check', 'check'],
    ['check', 'Update check failed', 'retry', 'Retry check', 'check'],
    ['download', 'Update download failed', 'download', 'Retry download', 'download'],
    ['install', 'Update could not be installed', 'retry', 'Retry check', 'check'],
  ];
  for (const [step, title, action, label, settingsAction] of table) {
    const { byId } = render({ status: 'error', error: { message: 'No network.', step } });
    assert.equal(byId('update-popover-title').textContent, title);
    assert.equal(byId('rail-update-btn').getAttribute('aria-label'), title);
    assert.equal(byId('update-popover-primary-btn').dataset.action, action, title);
    assert.deepEqual([byId('update-settings-primary-btn').textContent, byId('update-settings-primary-btn').dataset.action], [label, settingsAction]);
  }
  const nameless = render({ status: 'error', error: { step: 'download' } }).byId;
  assert.equal(nameless('update-popover-error-text').textContent, 'Could not download the update.');
});
