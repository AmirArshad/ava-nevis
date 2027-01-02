'use strict';

/**
 * Every screen and state of the pictures. `name` is <area>-<state>. `world` goes to world.js, `settings` into the
 * stored settings, `push` are messages of main, `open` runs in the page, `after` runs once that has come to rest, and
 * `expect` must be in sight on the picture.
 */

const { createAnswers } = require('../fixtures/electron/renderer-smoke-ipc');
const { MEETINGS, NEVER, NOW, addonStatus } = require('./world');

const DATE = new Date(NOW).toISOString();
const FRESH = createAnswers('fresh');
const NOT_SET_UP = { 'get-transcription-engine-status': FRESH['get-transcription-engine-status'] };
const SUMMARY_MODEL = 'qwen3.5-9b-q4-k-m';
const NO_ADDONS = { 'get-ai-addon-status': () => addonStatus(false) };
/** With a mouse a row shows its actions on focus or hover; only on a touch screen it has a "⋯" with a menu. */
const focusRow = (row) => `(await until(() => document.querySelector('${row} .recording-row-open'))).focus();`;
const openRowMenu = (row) => `(await until(() => document.querySelector('${row} .recording-row-more'))).click();`;

const tab = (name) => `activateTab('${name}');`;
const record = (state, more = {}) => ({ name: `record-${state}`, ...more });
const library = (state, open, expect, more = {}) => ({ name: `library-${state}`, open: `${tab('history')} ${open}`, expect, ...more });

const openRecording = (id, view = 'transcript') => `await openMeetingAtTimestamp('${id}', null, '${view}'); await until(() => shown('#meeting-title'));`;
const transcriptOf = (id, view) => `${openRecording(id, view)} await until(() => el('#meeting-transcript').textContent.trim().length > 20, 'the transcript');`;
const summaryOf = (id) => `${openRecording(id, 'summary')} await until(() => document.querySelector('#meeting-summary h2'), 'the summary');`;
const typeInto = (selector, text) => `{ const input = el('${selector}'); input.value = ${JSON.stringify(text)}; input.dispatchEvent(new Event('input', { bubbles: true })); }`;

// ---- Record ----

const running = (more = {}) => ({ world: { recording: more } });
/** Made-up sound in the two traces, as there is none to hear. */
const TRACES = `await until(() => audioVisualizer?._tracks?.mic, 'the traces'); const now = performance.now();
  for (const [id, phase] of [['mic', 0], ['desktop', 2]]) { const trace = audioVisualizer._tracks[id];
    trace.history.forEach((_, i) => { trace.history[i] = 0.15 + 0.6 * Math.abs(Math.sin(i / 3 + phase) * Math.cos(i / 11)); }); trace.coveredUntil = now + 600000; trace.target = 0.5; }
  audioVisualizer._measureIncludedTracks(); audioVisualizer._drawIncludedTracks(now);`;

const RECORD = [
  record('ready', { expect: '#record-btn' }),
  record('engine-missing', { world: { answers: NOT_SET_UP }, expect: '#parakeet-setup-banner' }),
  record('no-microphone', { world: { answers: { 'get-audio-devices': () => ({ inputs: [], loopbacks: [], defaults: {} }) } }, expect: '#record-btn' }),
  record('failed', { ...running(), open: TRACES, after: { push: [['recording-failed', { sessionId: 1, message: 'The microphone stopped answering.' }]] }, expect: '#record-btn' }),
  record('source-menu', { open: "click('#record-mode-toggle');", expect: '#record-mode-menu' }),
  record('tag-menu', { open: "click('#recording-tag-btn');", expect: '#recording-tag-popover' }),
  record('row-actions', { open: focusRow('.activity-list .recording-row:nth-of-type(4)'), expect: '.recording-row-actions' }),
  record('row-menu', { touch: true, open: openRowMenu('.activity-list .recording-row:nth-of-type(4)'), expect: '#recording-row-menu' }),
  record('log-open', { open: "click('#dev-console-toggle'); el('#dev-console').scrollIntoView(false);", expect: '#progress-log' }),
  record('recording-open', { open: "click('.activity-row[data-meeting-id=\"meeting-01\"] .activity-row-open, .activity-row-open'); await until(() => shown('#meeting-title'));", expect: '#meeting-title' }),
  record('speaker-prompt', { world: { answers: NO_ADDONS }, expect: '#diarization-setup-prompt' }),

  { name: 'recording-running', ...running(), open: TRACES, expect: '#discard-recording-btn' },
  { name: 'recording-muted', ...running({ mutedSources: { mic: true, desktop: false } }), open: TRACES, expect: '#mic-mute-btn[aria-pressed="true"]' },
  { name: 'recording-all-muted', ...running({ mutedSources: { mic: true, desktop: true } }), open: TRACES, expect: '#desktop-mute-btn[aria-pressed="true"]' },
  { name: 'recording-warning', ...running(), open: TRACES, after: { push: [['recording-warning', { sessionId: 1, level: 'warning', alert: true, code: 'DESKTOP_AUDIO_FAILED', message: 'Desktop audio stopped.' }]] }, expect: '#discard-recording-btn' },
  { name: 'recording-stopping', world: { recording: {}, answers: { 'stop-recording': () => NEVER } }, open: TRACES, after: { open: "click('#record-btn'); await until(() => el('#record-btn').disabled);" }, expect: '#record-btn' },
  { name: 'recording-discard-question', ...running(), open: `${TRACES} click('#discard-recording-btn');`, expect: '.question-dialog' },
];

// ---- Library and what opens over it ----

const UNSAVED = { captureName: 'recording_2026-03-17T18-02-00.capture', startedAtIso: '2026-03-17T18:02:00.000Z', approxBytes: 48_000_000 };
const importFile = (more = {}) => ({ world: { answers: { 'select-import-audio': () => ({ success: true, name: 'Allotment meeting.m4a' }), ...more } } });
const OPEN_IMPORT = "click('#import-audio-button'); await until(() => shown('#import-audio-modal'));";
const SUBMIT_IMPORT = `${OPEN_IMPORT} await until(() => !el('#import-audio-submit').disabled); click('#import-audio-submit');`;

const LIBRARY = [
  library('full', '', '.meeting-item'),
  library('empty', '', '#meeting-list', { world: { empty: true } }),
  library('search-hits', `${typeInto('#meeting-search', 'compost')} await until(() => document.querySelector('.meeting-item-snippet'));`, '.meeting-item-snippet'),
  library('search-no-hits', `${typeInto('#meeting-search', 'submarine')} await until(() => !document.querySelector('.meeting-item'));`, '#meeting-list'),
  library('error', 'await loadMeetingHistory();', '#meeting-list', { world: { answers: { 'list-meetings': () => { throw new Error('The list could not be read.'); } } } }),
  library('tag-filter', "(await byText('#history-tag-filter-bar button', 'Interview')).click();", '#history-tag-filter-bar'),
  library('bulk-selection', "for (const box of [...document.querySelectorAll('.meeting-item .meeting-checkbox')].slice(0, 3)) box.click();", '#selection-toolbar'),
  library('transcript', transcriptOf('meeting-01'), '#meeting-transcript'),
  library('summary', summaryOf('meeting-01'), '#meeting-summary'),
  library('summary-none', openRecording('meeting-14', 'summary'), '#generate-summary-btn'),
  library('persian', transcriptOf('meeting-02'), '#meeting-transcript'),
  library('persian-summary', summaryOf('meeting-02'), '#meeting-summary'),
  library('japanese', transcriptOf('meeting-06'), '#meeting-transcript'),
  library('german-summary', summaryOf('meeting-07'), '#meeting-summary'),
  library('long-title', transcriptOf('meeting-09'), '#meeting-title'),
  library('failed', openRecording('meeting-03'), '#retry-transcription-btn'),
  library('waiting', openRecording('meeting-04'), '#meeting-title'),
  library('running', openRecording('meeting-05'), '#meeting-title'),
  library('missing-transcript', openRecording('meeting-28'), '#meeting-title'),
  library('empty-transcript', openRecording('meeting-12'), '#meeting-title'),
  library('recording-menu', `${transcriptOf('meeting-01')} click('#recording-menu-btn');`, '#recording-menu'),
  library('row-actions', focusRow('.meeting-item'), '.recording-row-actions'),
  library('row-menu', openRowMenu('.meeting-item'), '#recording-row-menu', { touch: true }),
  library('tag-menu', `${transcriptOf('meeting-01')} click('#meeting-tag-btn');`, '#meeting-tag-popover'),
  library('transcript-facts', `${transcriptOf('meeting-01')} (await byText('#meeting-facts button', 'Transcript')).click();`, '#meeting-facts'),
  library('summary-facts', `${summaryOf('meeting-01')} (await byText('#meeting-facts button', 'Summary')).click();`, '#meeting-facts'),
  library('rename', `${transcriptOf('meeting-01')} click('#meeting-title-edit');`, '#meeting-title-input'),
  library('delete-question', `${transcriptOf('meeting-01')} click('#recording-menu-btn'); click('#delete-meeting');`, '.question-dialog'),

  { name: 'speakers-panel', open: `${tab('history')} ${transcriptOf('meeting-01')} await until(() => shown('#history-speaker-toggle')); click('#history-speaker-toggle');`, expect: '#history-speaker-bar' },
  { name: 'speakers-unnamed', open: `${tab('history')} ${transcriptOf('meeting-14')} await until(() => shown('#history-speaker-toggle')); click('#history-speaker-toggle');`, expect: '#history-speaker-bar' },
  { name: 'summary-prepare', open: `${tab('history')} ${transcriptOf('meeting-14', 'summary')} await until(() => !el('#generate-summary-btn').disabled); click('#generate-summary-btn'); await until(() => shown('#summary-language-modal'));`, expect: '#summary-language-modal' },
  { name: 'export-transcript', open: `${tab('history')} ${transcriptOf('meeting-01')} click('#save-meeting-transcript-btn'); await until(() => shown('#transcript-export-modal'));`, expect: '#transcript-export-modal' },

  { name: 'import-chosen', ...importFile(), open: `${tab('history')} ${OPEN_IMPORT}`, expect: '#import-audio-submit' },
  { name: 'import-running', ...importFile({ 'start-import-audio': () => NEVER }), open: `${tab('history')} ${SUBMIT_IMPORT}`, after: { push: [['import-audio-progress', { phase: 'converting', percent: 40, message: 'Preparing audio…' }]] }, expect: '#import-audio-modal' },
  { name: 'import-done', ...importFile({ 'start-import-audio': () => ({ success: true, meeting: MEETINGS[0] }) }), open: `${tab('history')} ${SUBMIT_IMPORT} await until(() => shown('#import-audio-open'));`, expect: '#import-audio-open' },
  { name: 'import-failed', ...importFile({ 'start-import-audio': () => ({ success: false, code: 'IMPORT_FAILED', message: 'The file has no sound that can be read.' }) }), open: `${tab('history')} ${SUBMIT_IMPORT} await until(() => shown('#import-audio-retry'));`, expect: '#import-audio-modal' },

  { name: 'retranscribe-window', open: `${tab('history')} ${transcriptOf('meeting-01')} openRetranscribeWindow({ id: 'meeting-01' }); await until(() => document.querySelector('.modal-overlay:not(.hidden) select'));`, expect: '.modal-overlay:not(.hidden)' },
  { name: 'retranscribe-failed-recording', open: `${tab('history')} ${openRecording('meeting-03')} openRetranscribeWindow({ id: 'meeting-03' }); await until(() => document.querySelector('.modal-overlay:not(.hidden) select'));`, expect: '.modal-overlay:not(.hidden)' },
  {
    name: 'retranscribe-question',
    world: { answers: { 'retry-transcription': () => ({ success: false, code: 'REPLACEMENT_NOT_CONFIRMED', replacement: { speakerNameCount: 2, textEdited: true, textMayBeEdited: false, textReadable: true, textMissing: false, stamp: 'stamp' } }) } },
    open: `${tab('history')} ${openRecording('meeting-01')} openRetranscribeWindow({ id: 'meeting-01' });
      await until(() => shown('#retranscribe-start') && el('#retranscribe-start').getAttribute('aria-disabled') !== 'true' && !el('#retranscribe-start').disabled, 'the start button');
      await new Promise((resolve) => setTimeout(resolve, 200)); click('#retranscribe-start'); await until(() => document.querySelector('.question-dialog'));`,
    expect: '.question-dialog',
  },

  { name: 'deleted-full', open: `${tab('history')} openRecentlyDeleted(); await until(() => document.querySelector('.recently-deleted button'));`, expect: '.recently-deleted' },
  { name: 'deleted-empty', world: { deleted: [] }, open: `${tab('history')} openRecentlyDeleted(); await until(() => shown('.recently-deleted'));`, expect: '.recently-deleted' },
  { name: 'deleted-one-question', open: `${tab('history')} openRecentlyDeleted(); (await byText('.recently-deleted button', 'Delete now')).click();`, expect: '.question-dialog' },
  { name: 'deleted-all-question', open: `${tab('history')} openRecentlyDeleted(); (await byText('.recently-deleted button', 'Delete all')).click();`, expect: '.question-dialog' },

  {
    name: 'recovery-question',
    world: { answers: { 'get-recording-recovery-state': () => ({ status: 'available', promptEligible: true, failed: [], candidates: [UNSAVED], totals: { count: 1, approxBytes: UNSAVED.approxBytes }, activeCandidateIndex: null }) } },
    open: "await until(() => shown('#recording-recovery-modal'));",
    expect: '#recording-recovery-modal',
  },
  { name: 'question-no-transcription-model', world: { answers: NOT_SET_UP }, open: "click('#record-btn'); await until(() => shown('#parakeet-pre-record-modal'));", expect: '#parakeet-pre-record-modal' },
];

// ---- Chat ----

const OPEN_CHAT = `${tab('chat')} await until(() => document.querySelector('.chat-thread-select-btn')); click('.chat-thread-select-btn'); await until(() => document.querySelector('.chat-citation-pill'), 'the answer');`;
const ASK = `${typeInto('#chat-input', 'When do we meet again?')} await until(() => !el('#chat-send-btn').disabled); click('#chat-send-btn');`;

const CHAT = [
  { name: 'chat-empty', world: { threads: [] }, open: tab('chat'), expect: '#chat-empty-state' },
  { name: 'chat-not-set-up', world: { threads: [], answers: { 'get-history-qa-eligibility': FRESH['get-history-qa-eligibility'], ...NO_ADDONS } }, open: tab('chat'), expect: '#chat-onboarding-card' },
  { name: 'chat-answer', open: OPEN_CHAT, expect: '.chat-citation-pill' },
  { name: 'chat-persian', open: `${tab('chat')} (await byText('.chat-thread-item-title', 'برنامه')).click(); await until(() => document.querySelector('.chat-citation-pill'));`, expect: '.chat-citation-pill' },
  { name: 'chat-running', world: { answers: { 'ask-history': () => NEVER } }, open: `${OPEN_CHAT} ${ASK}`, after: { push: [['history-qa-progress', { phase: 'searching', threadId: 'thread-1', message: 'Searching your transcripts…' }]], open: "await until(() => shown('#chat-progress-banner'));" }, expect: '#chat-progress-banner' },
  { name: 'chat-error', world: { answers: { 'ask-history': () => { throw new Error('The model ran out of memory.'); } } }, open: `${OPEN_CHAT} ${ASK} await until(() => shown('#app-toast .app-toast-card.is-error'));`, expect: '#app-toast .is-error' },
  { name: 'chat-scope-window', open: `${OPEN_CHAT} click('#chat-scope-btn');`, expect: '#chat-scope-popover' },
  { name: 'chat-scope-recordings', open: `${OPEN_CHAT} click('#chat-scope-btn'); click('#chat-scope-selected-btn');`, expect: '#chat-scope-meetings-list' },
  { name: 'chat-sidebar', open: `${tab('chat')} if (shown('#chat-sidebar-open-btn')) click('#chat-sidebar-open-btn'); else await until(() => shown('.chat-thread-select-btn'));`, expect: '.chat-thread-select-btn' },
];

// ---- Settings ----

const openArea = (id) => `${tab('settings')} await initSettingsTab.promise; showSettingsArea(el('#${id}'));`;
const settingsPage = (state, id, more = '', expect = `#${id}`, extra = {}) => ({ name: `settings-${state}`, open: `${openArea(id)} ${more}`, expect, ...extra });

const SETTINGS_SCREENS = [
  ...['general', 'transcription', 'recording-export', 'gpu', 'ai-addons', 'storage-data', 'keyboard-shortcuts', 'updates', 'about']
    .map((name) => settingsPage(name, `${name}-settings`)),
  settingsPage('transcription-all-models', 'transcription-settings', "el('#languages-all').open = true; el('#languages-all').scrollIntoView();", '#languages-all-list'),
  settingsPage('transcription-add-language', 'transcription-settings', "click('#languages-add'); await until(() => shown('.language-add'));", '.language-add'),
  settingsPage('ai-addons-summaries', 'ai-addons-settings', "el('#summary-addon-card').scrollIntoView();", '#summary-addon-card'),
  settingsPage('ai-addons-remove-model-question', 'ai-addons-settings', "el('#summary-addon-card').scrollIntoView(); (await byText('#summary-model-library button', 'Remove')).click();", '#summary-replacement-title', { world: { answers: { 'get-ai-addon-status': () => {
    const status = createAnswers('used')['get-ai-addon-status']();
    for (const model of status.summaryLibrary.models) Object.assign(model, { installed: true, setupComplete: true, status: 'ready', modelWeightsValid: true, reclaimableBytes: 5_000_000_000 });
    return status;
  } } } }),
  settingsPage('ai-addons-not-set-up', 'ai-addons-settings', '', '#ai-addons-settings', { world: { answers: NO_ADDONS } }),
  settingsPage('export-zip', 'storage-data-settings', "click('#storage-export-zip-btn'); await until(() => shown('#data-export-zip-modal'));", '#data-export-zip-modal'),
  { name: 'model-update-window', open: 'openModelUpdateWindow();', expect: '.model-update-window' },
];

// ---- Downloads ----

const ADDON_DOWNLOAD = { feature: 'summary', operation: 'setup', phase: 'downloading', modelId: SUMMARY_MODEL, percent: 42, downloadedBytes: 2_400_000_000, totalBytes: 5_700_000_000, message: 'Downloading' };
const ENGINE_DOWNLOAD = { engine: 'parakeet', operationId: 'op-1', operation: 'install', phase: 'downloading', downloadedBytes: 410_000_000, totalBytes: 670_000_000, speedBytesPerSec: 8_000_000, etaSeconds: 33 };
const DOWNLOAD_PUSH = [['ai-addon-progress', ADDON_DOWNLOAD], ['transcription-engine-setup-progress', ENGINE_DOWNLOAD]];
const OPEN_DOWNLOADS = "click('#downloads-indicator-trigger');";

const DOWNLOADS = [
  { name: 'downloads-none', open: 'openDownloadsPopover();', expect: '#downloads-indicator-popover' },
  { name: 'downloads-indicator', push: DOWNLOAD_PUSH, expect: '#downloads-indicator-trigger' },
  { name: 'downloads-running', push: DOWNLOAD_PUSH, open: OPEN_DOWNLOADS, expect: '#downloads-indicator-popover' },
  { name: 'downloads-failed', open: "upsertGlobalDownloadEntry({ id: 'summary', source: 'summary', label: 'Qwen3.5 9B', status: 'error', message: 'The download stopped. Check the connection and try again.', settingsTarget: 'ai-addons' }); click('#downloads-indicator-trigger');", expect: '#downloads-indicator-popover' },
];

// ---- First set-up ----

const NEW_USER = { onboardingCompleted: false, recordingLanguages: undefined };
const GPU_ANSWERS = { 'check-gpu': () => ({ hasGPU: true, gpuName: 'NVIDIA GeForce RTX 4070', driverVersion: '580.95.05' }) };
const setupAt = (step) => `await until(() => shown('#onboarding-wizard-modal'), 'the set-up'); await until(() => document.querySelector('#onboarding-language-list input:checked'));
  openOnboardingWizard({ openStep: '${step}' }); await until(() => shown('#onboarding-step-${step}'));`;
const setup = (state, step, more = '', extra = {}) => ({
  name: `setup-${state}`, world: { fresh: true, answers: { ...GPU_ANSWERS, ...NO_ADDONS, ...extra.answers } }, settings: NEW_USER,
  open: `${setupAt(step)} ${more}`, expect: `#onboarding-step-${step}`, ...(extra.after ? { after: extra.after } : {}),
});
const DOWNLOAD_CLICK = "await until(() => shown('#onboarding-download-btn') && !el('#onboarding-download-btn').disabled); click('#onboarding-download-btn');";

const SETUP = [
  setup('1-languages', 'languages'),
  setup('2-downloads', 'downloads'),
  setup('2-downloads-running', 'downloads', DOWNLOAD_CLICK, { answers: { 'setup-transcription-engine': () => NEVER }, after: { push: [['transcription-engine-setup-progress', ENGINE_DOWNLOAD]] } }),
  setup('2-downloads-failed', 'downloads', `${DOWNLOAD_CLICK} await until(() => shown('#onboarding-download-failed') || document.querySelector('#onboarding-download-list .is-error'));`, { answers: { 'setup-transcription-engine': () => ({ ok: false, success: false, code: 'DOWNLOAD_FAILED', error: 'The download stopped.', message: 'The download stopped.' }) } }),
  setup('3-settings', 'settings'),
  setup('4-addons', 'addons'),
  setup('5-finish', 'finish'),
  { name: 'setup-resume-card', world: { fresh: true }, settings: { onboardingCompleted: true, onboardingOpenStep: 'languages' }, open: "await until(() => shown('#onboarding-wizard-modal')); click('#onboarding-wizard-skip-btn'); await until(() => shown('#setup-resume-card'));", expect: '#setup-resume-card' },
];

// ---- Updates ----

const UPDATE = {
  seq: 5, mode: 'in-app', storeChannel: 'direct', allowsSelfUpdate: true, currentVersion: '0.5.7', availableVersion: '0.6.0', releaseDate: DATE,
  releaseNotes: '- A new window that starts faster\n- Fixes for **long recordings**', releaseUrl: null, downloadUrl: null, installerName: null, manualPackageKind: null,
  manualInstallCommand: null, progress: null, autoDownload: false, installOnNextQuit: false, lastCheckedAt: DATE, manualCheck: false, error: null,
};
const update = (state, fields, more = {}) => ({
  name: `update-${state}`, push: [['update-state-changed', { ...UPDATE, ...fields }]], open: 'openUpdatePopover();', expect: '#update-popover', ...more,
});

const UPDATES = [
  update('available', { status: 'available' }),
  update('downloading', { status: 'downloading', progress: { percent: 63, transferred: 120_000_000, total: 190_000_000, bytesPerSecond: 6_000_000 } }),
  update('ready', { status: 'ready-to-install' }),
  update('ready-while-recording', { status: 'ready-to-install' }, { world: { recording: {} } }),
  update('manual', { status: 'manual-required', mode: 'manual-package', manualPackageKind: 'pacman', manualInstallCommand: 'yay -S avanevis-bin', allowsSelfUpdate: false }),
  update('error', { status: 'error', manualCheck: true, error: { code: 'UPDATE_ERROR', operation: 'download', message: 'The update could not be downloaded.' } }),
  { name: 'update-button', push: [['update-state-changed', { ...UPDATE, status: 'available' }]], expect: '#rail-update-btn' },
];

// ---- Problem report and messages ----

const REPORT = `${tab('history')} ${summaryOf('meeting-01')} click('.report-link'); await until(() => document.querySelector('.question-dialog'));`;
const toast = (kind, message) => ({ name: `toast-${kind}`, open: `showAppToast(${JSON.stringify(message)}, '${kind}', 600000, ${kind === 'error' ? "{ details: 'EACCES: permission denied' }" : '{}'});`, expect: `#app-toast .is-shown` });

const MESSAGES = [
  { name: 'report-question', open: REPORT, expect: '.question-dialog' },
  { name: 'report-no-email-app', world: { answers: { 'open-problem-report': () => ({ opened: false }) } }, open: `${REPORT} click('.question-dialog [data-answer="open"]'); await until(() => document.querySelector('.report-address'));`, expect: '.report-address' },
  toast('success', 'The transcript was saved.'),
  toast('error', 'The recording could not be saved. Try again.'),
  toast('warning', 'Less than 30 minutes of space are left.'),
  toast('info', 'Answer stopped.'),
];

const MAIN_FOUR = ['record-ready', 'library-transcript', 'chat-answer', 'settings-general'];
const ALL = [...RECORD, ...LIBRARY, ...CHAT, ...SETTINGS_SCREENS, ...DOWNLOADS, ...SETUP, ...UPDATES, ...MESSAGES];
const MAIN = ALL.filter(({ name }) => MAIN_FOUR.includes(name));
const SCREENS = [...ALL, ...MAIN.map((screen) => ({ ...screen, contrast: true })), ...MAIN.map((screen) => ({ ...screen, isSizeCheck: true }))];

module.exports = { SCREENS };
