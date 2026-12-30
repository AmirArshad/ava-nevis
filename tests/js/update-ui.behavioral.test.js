'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadRendererPage, settle } = require('./renderer-page-helpers');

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
      ['popover-subtitle', 'popover-notes', 'popover-primary-btn', 'popover-secondary-btn', 'popover-tertiary-btn']],
    [{ status: 'downloading' }, false, 'arrow', ['status-chip', 'popover-version', 'popover-progress', 'popover-secondary-btn']],
    [{ status: 'ready-to-install' }, false, 'ready', ['status-chip', 'popover-version', 'popover-primary-btn', 'popover-secondary-btn']],
    [{ status: 'manual-required', mode: 'manual-package', manualInstallCommand: 'sudo pacman -U x' }, false, 'arrow',
      ['popover-subtitle', 'popover-manual', 'popover-primary-btn', 'popover-secondary-btn', 'popover-tertiary-btn']],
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
    'status-chip-label': '', 'popover-title': 'AvaNevis 3.0.0', 'popover-version': 'hidden',
    'popover-live': 'AvaNevis 3.0.0. An update is available for Linux.',
  });
  assert.deepEqual([byId('update-status-chip').dataset.tone, byId('update-popover-title-dot').dataset.tone], ['lilac', 'lilac']);
  const buttons = ['popover-primary-btn', 'popover-secondary-btn', 'popover-tertiary-btn', 'settings-primary-btn']
    .map((name) => byId(`update-${name}`)).map((button) => [button.textContent, button.dataset.action, button.className]);
  assert.deepEqual(buttons, [
    ['Download update', 'download', 'btn-primary'], ['GitHub', 'github', ''], ['Later', 'later', ''], ['Download update', 'download', 'btn-primary'],
  ]);
  assert.deepEqual(shown(byId, 'update-settings-', ['badge', 'version', 'mode', 'last-checked', 'progress', 'busy-notice', 'error']), {
    badge: 'v3.0.0 available', version: 'v2.12.0', mode: 'In-app', 'last-checked': 'Never',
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
      ['42%', '1 KB / 4 KB', '2.1 MB/s'], prefix);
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
  const notes = byId('update-popover-notes-summary');
  assert.equal(byId('update-popover-changes').hidden, true);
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

test('all changes open in the same place, and are closed again for other notes and for the next time', async () => {
  const { page, byId, set } = loadRendererPage();
  set({ recordingState: 'idle', updateUiState: { ...RELEASE, status: 'available', releaseNotes: 'Short', releaseChanges: 'Everything' } });
  page.initUpdateUi();
  page.openUpdatePopover();
  const [changes, toggle] = [byId('update-popover-changes'), byId('update-popover-changes-toggle')];
  assert.deepEqual([changes.hidden, changes.open, byId('update-popover-changes-text').textContent], [false, false, 'Everything']);
  const open = (value) => { changes.open = value; changes.fire('toggle'); return toggle.textContent; };
  assert.deepEqual([open(true), open(false), open(true)], ['Hide all changes', 'Show all changes', 'Hide all changes']);
  page.renderUpdateUi();
  assert.equal(changes.open, true, 'a render leaves it open');
  page.closeUpdatePopover();
  assert.equal(changes.open, false);
  open(true);
  set({ updateUiState: { ...RELEASE, status: 'available', releaseNotes: 'Short', releaseChanges: 'Others' } });
  page.renderUpdateUi();
  assert.deepEqual([changes.open, byId('update-popover-changes-text').textContent], [false, 'Others']);
});

test('the panel closes by Escape, and by a press or a focus outside it, as the other anchored panels do', async () => {
  const { page, document, byId, run, set } = loadRendererPage();
  set({ recordingState: 'idle', updateUiState: { ...RELEASE, status: 'available' } });
  page.initUpdateUi();
  const [panel, rail] = [byId('update-popover'), byId('rail-update-btn')];
  const inside = document.createElement('button');
  panel.append(inside);
  for (const target of [panel, rail, document]) {
    page.openUpdatePopover();
    assert.equal(document.activeElement, byId('update-popover-title'));
    assert.equal(target.fire('keydown', { key: 'Escape', defaultPrevented: true }).stopped, false, 'a key that something else took');
    assert.equal(run('updatePopoverOpen'), true);
    const event = target.fire('keydown', { key: 'Escape' });
    assert.deepEqual([event.defaultPrevented, event.stopped, run('updatePopoverOpen'), document.activeElement === rail], [true, true, false, true]);
    assert.equal(target.fire('keydown', { key: 'Escape' }).defaultPrevented, false, 'a closed panel takes no key');
  }
  for (const type of ['pointerdown', 'focusin']) {
    page.openUpdatePopover();
    for (const target of [inside, rail]) document.fire(type, { target });
    assert.equal(run('updatePopoverOpen'), true, type);
    byId('record-btn').focus();
    document.fire(type, { target: byId('record-btn') });
    assert.deepEqual([run('updatePopoverOpen'), document.activeElement.id], [false, 'record-btn'], type);
  }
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

const CHECKS_OFF_SENTENCE = 'Turn on automatic checks to enable automatic downloads.';
const NOT_SAVED_SENTENCE = 'The setting could not be saved. Try again.';

/**
 * The Updates card set up as the app does it, with main played by `main`: each call is
 * recorded, and answers with what `reply` returns (or throws).
 */
async function updatesCard(state, reply = () => ({})) {
  const calls = [];
  let current = { ...RELEASE, status: 'idle', availableVersion: null, seq: 1, autoCheck: true, autoDownload: false, ...state };
  const save = (name) => async (enabled) => {
    calls.push([name, enabled]);
    return reply({ name, enabled, state: current, next: (changes) => { current = { ...current, ...changes, seq: current.seq + 1 }; return current; } });
  };
  const loaded = loadRendererPage({
    electronAPI: {
      getUpdateState: async () => current,
      setAutoCheckUpdates: save('setAutoCheckUpdates'),
      setAutoDownloadUpdates: save('setAutoDownloadUpdates'),
      checkForUpdates: async () => { calls.push(['checkForUpdates']); current = { ...current, status: 'checking', seq: current.seq + 1 }; return current; },
    },
  });
  const { page, document, byId } = loaded;
  const section = document.createElement('section');
  const downloadRow = byId('update-settings-auto-download-row');
  downloadRow.className = 'update-settings-toggle-row';
  section.append(downloadRow);
  loaded.set({ recordingState: 'idle' });
  page.initUpdateUi();
  await settle();
  const rows = () => section.children.filter((node) => node.classList.contains('update-settings-toggle-row'));
  const autoRow = () => rows().find((row) => row !== downloadRow);
  const flip = async (toggle) => {
    toggle.checked = !toggle.checked;
    toggle.focus();
    toggle.fire('change');
    await settle();
  };
  return {
    ...loaded,
    calls,
    section,
    rows,
    autoRow,
    downloadRow,
    flip,
    autoToggle: () => autoRow().querySelector('input'),
    downloadToggle: byId('auto-download-updates-toggle'),
    said: () => section.querySelector('[role="status"]').textContent,
    problem: () => (byId('update-settings-error').hidden ? '' : byId('update-settings-error').textContent),
    downloadView: () => [byId('auto-download-updates-toggle').checked, byId('auto-download-updates-toggle').disabled,
      byId('auto-download-updates-hint').textContent],
  };
}

/** Main as it behaves: turning checks off turns the automatic download off too. */
const main = ({ name, enabled, state, next }) => {
  if (name === 'setAutoCheckUpdates') {
    return { ok: true, autoCheck: enabled, state: next({ autoCheck: enabled, autoDownload: enabled && state.autoDownload }) };
  }
  if (enabled && !state.autoCheck) return { ok: false, code: 'UPDATE_AUTO_CHECK_OFF', autoDownload: false, message: 'from main', state };
  return { ok: true, autoDownload: enabled, state: next({ autoDownload: enabled }) };
};

test('the switch for automatic checks stands above the download switch, shaped like it', async () => {
  const card = await updatesCard({ autoDownload: true }, main);
  assert.equal(card.rows().length, 2);
  assert.equal(card.rows()[1], card.downloadRow);
  const row = card.autoRow();
  const [copy, label] = row.children;
  assert.deepEqual([copy.className, label.className], ['update-settings-toggle-copy', 'transcription-engine-toggle']);
  const [title, hint] = copy.children;
  assert.deepEqual([title.className, title.textContent], ['update-settings-toggle-title', 'Check for updates automatically']);
  assert.deepEqual([hint.className, hint.textContent], ['setting-description update-settings-toggle-desc', 'Updates can include security fixes.']);
  const [toggle, track] = label.children;
  assert.equal(label.getAttribute('for'), toggle.id);
  assert.deepEqual([toggle.type, toggle.getAttribute('role'), toggle.getAttribute('aria-label'), toggle.getAttribute('aria-describedby')],
    ['checkbox', 'switch', 'Check for updates automatically', hint.id]);
  assert.deepEqual([track.className, track.getAttribute('aria-hidden'), track.children.length], ['transcription-engine-toggle-track', 'true', 1]);
  assert.deepEqual([toggle.checked, toggle.disabled, row.hidden], [true, false, false]);
  const status = card.section.querySelector('[role="status"]');
  assert.deepEqual([status.getAttribute('aria-live'), status.className, status.textContent], ['polite', 'sr-only', '']);
});

test('turning checks off calls main once, turns the download switch off and says so once', async () => {
  const card = await updatesCard({ autoDownload: true }, main);
  assert.equal(card.said(), '', 'nothing is said at start-up');
  await card.flip(card.autoToggle());
  assert.deepEqual(card.calls, [['setAutoCheckUpdates', false]]);
  assert.equal(card.autoToggle().checked, false);
  assert.deepEqual(card.downloadView(), [false, true, CHECKS_OFF_SENTENCE]);
  assert.equal(card.said(), 'Automatic downloads are also off.');
  assert.equal(card.problem(), '');
  assert.equal(card.document.activeElement, card.autoToggle());
  assert.equal(card.byId('update-settings-badge').textContent, 'Manual checks');
  const region = card.section.querySelector('[role="status"]');
  const node = region.childNodes[0];
  card.page.renderUpdateUi();
  assert.equal(region.childNodes[0], node, 'a render does not say it again');
  await card.flip(card.autoToggle());
  assert.equal(card.said(), '');
  assert.deepEqual(card.downloadView(), [false, false, 'When off, you choose when to download.']);
});

test('nothing is announced when the automatic download was already off, or for checks already off at start-up', async () => {
  const off = await updatesCard({ autoDownload: false }, main);
  await off.flip(off.autoToggle());
  assert.equal(off.said(), '');
  const started = await updatesCard({ autoCheck: false }, main);
  assert.deepEqual([started.said(), started.autoToggle().checked], ['', false]);
  assert.deepEqual(started.downloadView(), [false, true, CHECKS_OFF_SENTENCE]);
});

test('a failed save puts both switches back and shows the sentence of the page', async () => {
  const fail = () => { throw new Error("Error invoking remote method 'set-auto-check-updates': Error: EPERM: operation not permitted"); };
  for (const which of ['autoToggle', 'downloadToggle']) {
    const card = await updatesCard({ autoDownload: true }, fail);
    const toggle = which === 'autoToggle' ? card.autoToggle() : card.downloadToggle;
    await card.flip(toggle);
    assert.equal(card.calls.length, 1, which);
    assert.deepEqual([card.autoToggle().checked, card.downloadToggle.checked, card.downloadToggle.disabled], [true, true, false], which);
    assert.equal(card.problem(), NOT_SAVED_SENTENCE, which);
    assert.equal(card.said(), '', which);
    assert.equal(card.document.activeElement, toggle, which);
    assert.equal(toggle.disabled, false, which);
    const alert = card.byId('update-settings-error');
    const written = alert.childNodes[0];
    card.page.renderUpdateUi();
    assert.equal(card.problem(), NOT_SAVED_SENTENCE, `${which}: it stays until something changes`);
    assert.equal(alert.childNodes[0], written, `${which}: a render does not write the alert again`);
    await card.flip(toggle);
    assert.equal(card.problem(), NOT_SAVED_SENTENCE, which);
    assert.notEqual(alert.childNodes[0], written, `${which}: a second failure is written, so it is read again`);
  }
});

test('a saved change or a new status takes the sentence away', async () => {
  let failing = true;
  const card = await updatesCard({}, (call) => { if (failing) throw new Error('no'); return main(call); });
  await card.flip(card.autoToggle());
  assert.equal(card.problem(), NOT_SAVED_SENTENCE);
  failing = false;
  await card.flip(card.autoToggle());
  assert.equal(card.problem(), '');
  failing = true;
  await card.flip(card.autoToggle());
  await card.page.handleUpdateAction('check');
  assert.equal(card.problem(), '');
});

test('a refused download switch shows the sentence of the page and not the text from main', async () => {
  // Main turned checks off and the page has not heard of it yet.
  const card = await updatesCard({}, ({ state }) => ({ ok: false, code: 'UPDATE_AUTO_CHECK_OFF', autoDownload: false, message: 'from main', state }));
  await card.flip(card.downloadToggle);
  assert.equal(card.problem(), CHECKS_OFF_SENTENCE);
  assert.equal(card.downloadToggle.checked, false);
});

test('a switch is not changed twice while it is being saved', async () => {
  let release;
  const card = await updatesCard({ autoDownload: true }, (call) => new Promise((resolve) => { release = () => resolve(main(call)); }));
  const toggle = card.autoToggle();
  await card.flip(toggle);
  await card.flip(toggle);
  await card.flip(card.downloadToggle);
  assert.deepEqual(card.calls, [['setAutoCheckUpdates', false]]);
  assert.equal(toggle.disabled, false, 'a disabled switch would lose the focus');
  release();
  await settle();
  assert.deepEqual([toggle.checked, card.downloadToggle.checked], [false, false]);
});

test('Check for updates still works while automatic checks are off, and the badge then shows the check', async () => {
  const card = await updatesCard({ autoCheck: false }, main);
  const button = card.byId('update-settings-primary-btn');
  assert.deepEqual([button.disabled, button.dataset.action], [false, 'check']);
  await card.page.handleUpdateAction(button.dataset.action);
  assert.deepEqual(card.calls, [['checkForUpdates']]);
  assert.equal(card.byId('update-settings-badge').textContent, 'Checking…');
});

test('a Store build shows neither switch', async () => {
  const card = await updatesCard({ mode: 'store-managed', storeChannel: 'microsoft-store', autoCheck: false });
  assert.deepEqual(card.rows().map((row) => row.hidden), [true, true]);
  assert.equal(card.said(), '');
});

/** The page with an update that is ready, and main that answers an action with `reply`. */
async function readyUpdate(reply, state = {}) {
  const ready = { ...RELEASE, status: 'ready-to-install', seq: 1, ...state };
  const answer = async (options) => reply(options, ready);
  const loaded = loadRendererPage({
    electronAPI: { getUpdateState: async () => ready, installUpdateNow: answer, downloadUpdate: answer, openUpdateReleasePage: answer, checkForUpdates: answer },
  });
  loaded.set({ recordingState: 'idle' });
  loaded.page.initUpdateUi();
  await settle();
  loaded.page.openUpdatePopover({ focus: false });
  const { byId } = loaded;
  return {
    ...loaded,
    ready,
    problems: () => [
      byId('update-popover-error').hidden ? '' : byId('update-popover-error-text').textContent,
      byId('update-settings-error').hidden ? '' : byId('update-settings-error').textContent,
    ],
    press: async (id) => { byId(id).click(); await settle(); },
  };
}

test('a refused or failed update action says why in the popover and in Settings', async () => {
  const both = (sentence) => [sentence, sentence];
  for (const code of ['UPDATE_BLOCKED_IMPORT_SAVE', 'UPDATE_BLOCKED_SUMMARY_FINALIZING', 'UPDATE_NOT_READY']) {
    const refused = await readyUpdate((_options, state) => ({ ok: false, code, message: `Why: ${code}`, state }));
    assert.deepEqual(refused.problems(), both(''));
    await refused.press('update-popover-primary-btn');
    assert.deepEqual(refused.problems(), both(`Why: ${code}`), code);
  }
  // Main sends the failed install back as ready, with the error beside it.
  const failed = await readyUpdate((_options, state) => ({
    ok: false, code: 'INSTALL_FAILED', message: 'The installer did not start.', state: { ...state, seq: 2, error: { message: 'raw' } },
  }));
  await failed.press('update-settings-primary-btn');
  assert.deepEqual(failed.problems(), both('The installer did not start.'));

  const thrown = await readyUpdate(() => { throw new Error("Error invoking remote method 'x': raw"); });
  await thrown.press('update-popover-primary-btn');
  assert.deepEqual(thrown.problems(), both('The update could not be installed. Try again.'));

  const download = await readyUpdate((_options, state) => ({ ok: false, message: 'In-app updater is not available.', state }), { status: 'available' });
  await download.press('update-popover-primary-btn');
  assert.deepEqual(download.problems(), both('In-app updater is not available.'));
  let browser = false;
  const page = await readyUpdate(() => { if (!browser) throw new Error('no browser'); }, { status: 'available' });
  await page.press('update-settings-github-btn');
  assert.deepEqual(page.problems(), both('The page on GitHub could not be opened. Try again.'));
  browser = true;
  await page.press('update-settings-github-btn');
  assert.deepEqual(page.problems(), both(''));
  const late = await readyUpdate((_options, state) => ({
    ok: false, message: 'From the answer.', state: { ...state, status: 'error', seq: 2, error: { step: 'download', message: 'No network.' } },
  }), { status: 'available' });
  await late.press('update-popover-primary-btn');
  assert.deepEqual(late.problems(), both('No network.'), 'a failed status tells its own reason');
});

test('the reason of a refused update goes with the next try, a new status or the popover', async () => {
  let refuse = true;
  const card = await readyUpdate((_options, state) => (refuse ? { ok: false, message: 'Wait.', state } : { ok: true, state }));
  await card.press('update-popover-primary-btn');
  const written = card.byId('update-popover-error-text').childNodes[0];
  await card.press('update-popover-primary-btn');
  assert.deepEqual(card.problems(), ['Wait.', 'Wait.']);
  assert.notEqual(card.byId('update-popover-error-text').childNodes[0], written, 'a second refusal is written, so it is read again');
  refuse = false;
  await card.press('update-popover-primary-btn');
  assert.deepEqual(card.problems(), ['', '']);
  refuse = true;
  await card.press('update-popover-primary-btn');
  card.page.applyIncomingUpdateState({ ...card.ready, seq: 5, status: 'installing' });
  assert.deepEqual(card.problems(), ['', '']);
  card.page.applyIncomingUpdateState({ ...card.ready, seq: 6 });
  await card.press('update-popover-primary-btn');
  await card.press('update-popover-close');
  assert.deepEqual(card.problems(), ['', '']);
  await card.press('update-popover-primary-btn');
  card.page.applyIncomingUpdateState({ ...card.ready, seq: 7, status: 'error', error: { message: 'No network.' } });
  assert.deepEqual(card.problems(), ['No network.', 'No network.']);
});

test('Restart anyway that is refused or fails takes the question away and says why', async () => {
  for (const [answer, sentence] of [
    [(state) => ({ ok: false, code: 'UPDATE_BLOCKED_IMPORT_SAVE', message: 'Wait for the import.', state }), 'Wait for the import.'],
    [() => { throw new Error('raw'); }, 'The update could not be installed. Try again.'],
  ]) {
    const card = await readyUpdate(({ confirmAiInterrupt }, state) => (confirmAiInterrupt
      ? answer(state) : { ok: false, code: 'UPDATE_CONFIRM_AI_INTERRUPT', message: 'Work is still running.', state }));
    await card.press('update-popover-primary-btn');
    assert.equal(card.byId('update-popover-ai-confirm').hidden, false);
    assert.deepEqual(card.problems(), ['', ''], 'a question is no problem');
    await card.press('update-ai-confirm-restart');
    assert.equal(card.byId('update-popover-ai-confirm').hidden, true);
    assert.deepEqual(card.problems(), [sentence, sentence]);
    assert.equal(card.document.activeElement.id, 'update-popover-primary-btn');
  }
});

test('the newest failure is the one shown, in the popover and in Settings', async () => {
  // A switch that could not be saved, then a refused restart, then the switch again.
  const card = await readyUpdate((_options, state) => ({ ok: false, code: 'UPDATE_BLOCKED_IMPORT_SAVE', message: 'Wait for the import.', state }));
  card.page.electronAPI.setAutoDownloadUpdates = async () => { throw new Error('EPERM'); };
  const flip = async () => { card.byId('auto-download-updates-toggle').fire('change'); await settle(); };
  await flip();
  assert.deepEqual(card.problems(), ['', NOT_SAVED_SENTENCE]);
  await card.press('update-settings-primary-btn');
  assert.deepEqual(card.problems(), ['Wait for the import.', 'Wait for the import.']);
  await flip();
  assert.deepEqual(card.problems(), ['', NOT_SAVED_SENTENCE]);

  // A failed download, then a page that does not open, then another failed download.
  const error = { step: 'download', message: 'No network.' };
  const failed = await readyUpdate(() => { throw new Error('no browser'); }, { status: 'error', error });
  assert.deepEqual(failed.problems(), ['No network.', 'No network.']);
  await failed.press('update-popover-secondary-btn');
  const github = 'The page on GitHub could not be opened. Try again.';
  assert.deepEqual(failed.problems(), [github, github]);
  failed.page.applyIncomingUpdateState({ ...failed.ready, seq: 2 });
  assert.deepEqual(failed.problems(), [github, github], 'the same error again is not a newer one');
  failed.page.applyIncomingUpdateState({ ...failed.ready, seq: 3, error: { step: 'download', message: 'The disk is full.' } });
  assert.deepEqual(failed.problems(), ['The disk is full.', 'The disk is full.']);

  // Retry that is refused while the old error still stands.
  const refused = await readyUpdate((_options, state) => ({ ok: false, message: 'In-app updater is not available.', state }), { status: 'error', error });
  await refused.press('update-popover-primary-btn');
  assert.deepEqual(refused.problems(), ['In-app updater is not available.', 'In-app updater is not available.']);
});
